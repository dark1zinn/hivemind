import type {
  ExtensionAPI,
  ExtensionAsyncJobRunContext,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import {
  dropSession,
  type FleetConfig,
  fleetId,
  type Member,
  orchestratorName,
  policyForOrchestrator,
  resolveMembers,
  saveConfig,
  savedSession,
  sessionIdFor,
  socketPath,
} from "../config.ts";
import { workerEnv } from "../env.ts";
import {
  type Draft,
  type Envelope,
  type ModelAck,
  type ModelRequest,
  newId,
} from "../hub/protocol.ts";
import { Hub } from "../hub/server.ts";
import { InlineWorker } from "../inline/worker.ts";
import { ensureGitIgnores, ensureLinks } from "../links.ts";
import {
  DEFAULT_PREFERENCES,
  loadPreferences,
  type Preferences,
} from "../preferences.ts";
import {
  incomingBody,
  observedBody,
  orchestratorBrief,
  reportBody,
} from "../prompts.ts";
import { type FleetMember, state } from "../state.ts";
import {
  type DelegationState,
  firstLine,
  fleetStatus,
  isAwake,
  type MemberState,
  memberState,
  parseGitStatus,
} from "../status.ts";
import { Transcript } from "../transcript.ts";
import { type Card, envelopeCard, MESSAGE_TYPES } from "../ui/renderers.ts";
import { showBadge } from "../ui/badge.ts";
import { widgetLines, type WorkerView } from "../ui/widget.ts";
import { launchTerminal } from "./launch.ts";

const LOG_ENTRY = "hivemind:envelope";
const CONNECT_TIMEOUT_MS = 90_000;
const PROGRESS_MS = 2_000;
const PROGRESS_LINES = 20;
const RENDER_MS = 300;
const GIT_TIMEOUT_MS = 2_000;
/** How long a terminal worker may stay away before its delegations count as lost. */
const OFFLINE_GRACE_MS = 15_000;
const STOP_TIMEOUT_MS = 10_000;
/** After its report a worker still finishes its turn; only then is it really idle. */
const SETTLE_MS = 20_000;
const POLL_MS = 100;
/** omp does not announce changes made in `/settings`. */
const PREFERENCES_MS = 2_000;
/** A session change that has not happened by then was called off. */
const SESSION_CHANGE_MS = 10_000;

interface Delegation {
  worker: string;
  task: string;
  startedAt: number;
  progress: string[];
  settle: PromiseWithResolvers<string>;
}

export interface LaunchOptions {
  /** `omp --preset`: binds every role of the preset for a new session. */
  preset?: string;
}

/** The orchestrator's side of the fleet: hosts the hub, launches workers and tracks delegations. */
export class OrchestratorRuntime implements FleetMember {
  readonly root: string;
  readonly name: string;
  readonly fleet: string;
  readonly hub: Hub;
  #pi: ExtensionAPI;
  #ctx: ExtensionContext;
  #cfg: FleetConfig;
  #settings: Preferences = DEFAULT_PREFERENCES;
  #settingsTimer: Timer | undefined;
  #renderTimer: Timer | undefined;
  #stopped = false;
  #sessionChangeUntil = 0;
  readonly #delegations = new Map<string, Delegation>();
  readonly #launching = new Map<string, Promise<void>>();
  readonly #stopping = new Map<string, Promise<void>>();
  readonly #inline = new Map<string, InlineWorker>();
  readonly #transcripts = new Map<string, Transcript>();
  /** Called after every change the workers hub shows. */
  onChange: (() => void) | undefined;

  constructor(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    root: string,
    cfg: FleetConfig,
  ) {
    this.#pi = pi;
    this.#ctx = ctx;
    this.#cfg = cfg;
    this.root = root;
    this.name = orchestratorName(root);
    this.fleet = fleetId(root);
    this.hub = new Hub({
      socketPath: socketPath(this.fleet),
      fleet: this.fleet,
      orchestrator: { name: this.name, root, pid: process.pid },
      getConfig: () => this.#cfg,
      getObserve: () => this.preferences.observe,
      host: {
        deliver: (env, mode, wake) => this.#deliver(env, mode, wake),
        onReport: (env) => this.#onReport(env),
        onActivity: (name, id, line) => this.#onActivity(name, id, line),
        onRosterChanged: () => this.refresh(),
        onOffline: (name) => this.#onOffline(name),
        onQueued: (name) => this.wake(name),
        onLog: (env) => this.#pi.appendEntry(LOG_ENTRY, env),
        onError: (err) =>
          this.#pi.logger.warn("hivemind hub", { error: String(err) }),
      },
    });
  }

  get cfg(): FleetConfig {
    return this.#cfg;
  }

  /** The user's settings with this fleet's own choices on top. */
  get preferences(): Preferences {
    return { ...this.#settings, ...this.#cfg.overrides };
  }

  get members(): Member[] {
    return resolveMembers(this.root, this.#cfg);
  }

  get brief(): string {
    return orchestratorBrief(this.#cfg, this.root, this.name, this.members);
  }

  /** Whether this session became the fleet's orchestrator; another live one keeps the role. */
  async start(): Promise<boolean> {
    for (const warning of ensureLinks(this.root, this.#cfg)) {
      this.#ctx.ui.notify(`hivemind: ${warning}`, "warning");
    }
    if ((await this.hub.start()) === "taken") return false;
    // A fresh clone of a tracked fleet has no local exclude lines yet.
    ensureGitIgnores(this.root, this.#cfg);
    this.#restoreThreads();
    await this.reloadPreferences();
    if (this.#ctx.mode === "tui") {
      this.#settingsTimer = setInterval(
        () => void this.reloadPreferences(),
        PREFERENCES_MS,
      ).unref();
    }
    return true;
  }

  async reloadPreferences(): Promise<void> {
    this.#settings = await loadPreferences(this.root);
    this.refresh();
  }

  /** Rebinds to the session the user is in now. */
  attach(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    sessionChanged: boolean,
  ): void {
    this.#pi = pi;
    this.#ctx = ctx;
    this.#sessionChangeUntil = 0;
    if (sessionChanged) this.#restoreThreads();
    this.#rendered = "";
    this.refresh();
  }

  /** The host cancels the session's jobs next; the work behind them goes on. */
  expectSessionChange(): void {
    this.#sessionChangeUntil = Date.now() + SESSION_CHANGE_MS;
  }

  /** Must fit the two seconds a `session_shutdown` handler has. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#renderTimer);
    clearInterval(this.#settingsTimer);
    await Promise.all(
      [...this.#inline.values()].map((worker) => worker.stop("shutdown")),
    );
    this.hub.close();
  }

  /** Saves a new configuration and brings policy, widget and workers in line with it. */
  updateConfig(cfg: FleetConfig): void {
    saveConfig(this.root, cfg);
    this.#cfg = cfg;
    state.policy = policyForOrchestrator(this.root, cfg);
    this.refresh();
    this.hub.broadcastRoster();
  }

  requireMember(name: string): Member {
    const { members } = this;
    const member = members.find((m) => m.name === name);
    if (member) return member;
    const known = members.map((m) => m.name).join(", ") || "none";
    throw new Error(`unknown fleet member ${name}; members: ${known}`);
  }

  // Workers

  /** Starts a worker and resolves once it is connected. */
  launch(name: string, options: LaunchOptions = {}): Promise<void> {
    const running = this.#launching.get(name);
    if (running) return running;
    const stopping = this.#stopping.get(name);
    if (!stopping && this.hub.memberInfo(name).online) return Promise.resolve();
    const start = async () => {
      const member = this.requireMember(name);
      await stopping;
      await this.#launch(member, options);
    };
    const launch = start().finally(() => {
      this.#launching.delete(name);
      this.refresh();
    });
    this.#launching.set(name, launch);
    this.refresh();
    return launch;
  }

  /** Starts a worker in the background; the user hears about a failure. */
  wake(name: string): void {
    this.launch(name).catch((err: Error) =>
      this.#ctx.ui.notify(err.message, "error"),
    );
  }

  /** Stops a worker that has nothing to do; its next launch continues the session. */
  async sleep(name: string, force: boolean): Promise<void> {
    this.requireMember(name);
    const deadline = Date.now() + SETTLE_MS;
    while (!force) {
      const work = this.openWork(name);
      if (!work) break;
      // Without an open task it is only finishing its turn.
      if (work.task || Date.now() > deadline)
        throw new Error(
          `not stopped, it is ${work.label}; let it finish, or pass force to stop it anyway`,
        );
      await Bun.sleep(POLL_MS);
    }
    await this.stopWorker(name);
  }

  /** What stopping the worker now would interrupt. */
  openWork(name: string): { label: string; task: boolean } | undefined {
    if (this.#launching.has(name)) return { label: "starting", task: true };
    for (const [id, { worker }] of this.#delegations)
      if (worker === name) return { label: `working on ${id}`, task: true };
    const { status } = this.hub.memberInfo(name);
    if (status?.delegation)
      return { label: `working on ${status.delegation}`, task: true };
    return status?.state === "running"
      ? { label: "in the middle of a turn", task: false }
      : undefined;
  }

  async #launch(member: Member, { preset }: LaunchOptions): Promise<void> {
    const { name } = member;
    if (!member.exists)
      throw new Error(`hivemind: ${name}: ${member.path} does not exist`);
    const env = workerEnv({
      socket: socketPath(this.fleet),
      name,
      root: this.root,
      fleet: this.fleet,
    });
    const session = ["--session-id", sessionIdFor(this.root, name)];
    const flags = [...session, ...(preset ? ["--preset", preset] : [])];
    const { ompCommand, placement, launch } = this.preferences;
    const waiting = new AbortController();
    const connected = this.hub.waitOnline(
      name,
      CONNECT_TIMEOUT_MS,
      waiting.signal,
    );
    // Observed even when starting the process fails first.
    connected.catch(() => {});

    const running = this.#inline.get(name);
    try {
      if (running) {
        // Its process is alive and only lost the hub; it reconnects by itself.
        await connected;
      } else if (launch === "inline") {
        const argv = [ompCommand, "--mode", "rpc", ...flags];
        const worker = this.#newInlineWorker(member, argv, env);
        await worker.start();
        const died = worker.exited.then(({ code, stderr }) => {
          throw new Error(
            `hivemind: ${name} exited with code ${code}. ${stderr}`.trim(),
          );
        });
        await Promise.race([connected, died]);
      } else {
        await launchTerminal(this.#pi, this.#ctx, {
          member,
          placement,
          fleet: this.fleet,
          argv: [ompCommand, ...flags],
          env,
        });
        await connected;
      }
    } catch (err) {
      waiting.abort();
      if ((err as Error).message !== "timeout") throw err;
      await this.#inline.get(name)?.stop("down");
      throw new Error(
        `${name} did not connect within ${CONNECT_TIMEOUT_MS / 1000}s — check its session; is omp-hivemind installed as a user plugin (omp plugin list)?`,
        { cause: err },
      );
    }
  }

  #newInlineWorker(
    member: Member,
    argv: string[],
    env: Record<string, string>,
  ): InlineWorker {
    const worker = new InlineWorker({
      member,
      argv,
      env,
      context: () => this.#ctx,
      onMessage: (message) => this.transcript(member.name).add(message),
      onDialog: () => this.refresh(),
    });
    this.#inline.set(member.name, worker);
    void worker.exited.then(({ code }) => {
      if (this.#inline.get(member.name) === worker)
        this.#inline.delete(member.name);
      this.#failDelegations(
        member.name,
        `${member.name} exited (code ${code}) before reporting`,
      );
      const expected =
        this.#stopped ||
        this.#stopping.has(member.name) ||
        this.#launching.has(member.name);
      if (!expected) {
        this.#ctx.ui.notify(
          `hivemind: ${member.name} exited unexpectedly (code ${code}). It continues its session the next time it is needed.`,
          "warning",
        );
      }
      this.refresh();
    });
    return worker;
  }

  /** Stops a worker whatever it is doing. Its session stays, so it is asleep rather than gone. */
  stopWorker(name: string): Promise<void> {
    const running = this.#stopping.get(name);
    if (running) return running;
    const stop = this.#stop(name).finally(() => {
      this.#stopping.delete(name);
      this.refresh();
    });
    this.#stopping.set(name, stop);
    this.refresh();
    return stop;
  }

  async #stop(name: string): Promise<void> {
    const { online, tmuxPane, status } = this.hub.memberInfo(name);
    const inline = this.#inline.get(name);
    // Lets the worker switch back from a model that was meant for this task only.
    if (status?.delegation) this.hub.cancel(name, status.delegation);
    if (inline) await inline.stop("down");
    else if (online) this.hub.shutdownWorker(name);
    // The hub must have let go of it too, or its successor would be refused as a duplicate.
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (this.hub.memberInfo(name).online && Date.now() < deadline)
      await Bun.sleep(POLL_MS);
    if (this.hub.memberInfo(name).online && tmuxPane) {
      await this.#pi.exec("tmux", ["kill-pane", "-t", tmuxPane]);
    }
    this.#failDelegations(name, `${name} was stopped before reporting`);
  }

  /** Sends what the user typed in the workers hub, waking the worker if needed. */
  async prompt(name: string, message: string): Promise<void> {
    await this.launch(name);
    const inline = this.#inline.get(name);
    if (!inline)
      throw new Error(`${name} runs in its own terminal; type to it there`);
    await inline.prompt(message);
  }

  /** Switches to a worker's own terminal. */
  async focusTerminal(name: string): Promise<void> {
    const { tmuxPane } = this.hub.memberInfo(name);
    if (!tmuxPane)
      throw new Error(`${name} has no tmux window; open it in the workers hub`);
    await this.#pi.exec("tmux", ["select-window", "-t", tmuxPane]);
    await this.#pi.exec("tmux", ["select-pane", "-t", tmuxPane]);
  }

  /** Whether a worker works in a terminal of its own right now. */
  hasTerminal(name: string): boolean {
    return this.hub.memberInfo(name).launch === "terminal";
  }

  transcript(name: string): Transcript {
    let transcript = this.#transcripts.get(name);
    if (!transcript) {
      transcript = new Transcript();
      this.#transcripts.set(name, transcript);
    }
    return transcript;
  }

  /** Fills a worker's transcript from its session file, which also exists while it sleeps. */
  async loadTranscript(name: string): Promise<void> {
    const id = this.#sessionId(name);
    if (!id) return;
    const { findSessionFiles, loadSessionMessagesReadOnly } = this.#pi.pi;
    const [file] = await findSessionFiles(id);
    if (file)
      this.transcript(name).load(await loadSessionMessagesReadOnly(file));
  }

  #sessionId(name: string): string | undefined {
    return this.hub.memberInfo(name).sessionId ?? savedSession(this.root, name);
  }

  /** Forgets a worker's session, so its next launch starts a new one. */
  forgetSession(name: string): void {
    dropSession(this.root, name);
    this.transcript(name).clear();
  }

  // Messages

  send(draft: Draft): { env: Envelope; queued: boolean } {
    return this.hub.sendFromOrchestrator(draft);
  }

  ask(
    to: string,
    question: string,
  ): Promise<{ thread: string; queued: boolean }> {
    const { env, queued } = this.send({
      kind: "ask",
      to: [to],
      body: question,
    });
    return Promise.resolve({ thread: env.thread, queued });
  }

  reply(thread: string, body: string): Promise<{ queued: boolean }> {
    return Promise.resolve(this.send({ kind: "reply", thread, body }));
  }

  setModel(name: string, request: ModelRequest): Promise<ModelAck> {
    return this.hub.setModel(name, request);
  }

  /** Hands a task to a worker, starting it if needed. The report arrives as the job's result. */
  delegate(
    to: string,
    task: string,
    model?: ModelRequest,
  ): { id: string; jobId?: string } {
    const member = this.requireMember(to);
    if (!member.exists) throw new Error(`${to}: ${member.path} does not exist`);
    const id = newId("d-");
    const run = (job: ExtensionAsyncJobRunContext) =>
      this.#runDelegation(id, to, task, model, job);
    const label = `hive ${to}: ${firstLine(task, 80)}`;
    const jobId = this.#ctx.startAsyncJob?.(label, run, {
      intent: `Delegated to ${to}`,
    });
    if (jobId === undefined) this.#runDetached(id, to, run);
    this.#pi.appendEntry("hivemind:delegation", {
      id,
      to,
      task,
      model,
      jobId,
      ts: Date.now(),
    });
    return { id, jobId };
  }

  async #runDelegation(
    id: string,
    worker: string,
    task: string,
    model: ModelRequest | undefined,
    job: ExtensionAsyncJobRunContext,
  ): Promise<string> {
    const settle = Promise.withResolvers<string>();
    settle.promise.catch(() => {});
    const delegation: Delegation = {
      worker,
      task,
      startedAt: Date.now(),
      progress: [],
      settle,
    };
    this.#delegations.set(id, delegation);
    let sent = false;
    const onAbort = () => {
      // When only the orchestrator session ended, the worker finishes and its report arrives as a message.
      const keep = job.isShutdown() || Date.now() < this.#sessionChangeUntil;
      if (sent && !keep) this.hub.cancel(worker, id);
      settle.reject(new Error("cancelled"));
    };
    job.signal.addEventListener("abort", onAbort, { once: true });
    if (job.signal.aborted) onAbort();
    let reported = "";
    const timer = setInterval(() => {
      const progress = delegation.progress.join("\n");
      if (progress === reported) return;
      reported = progress;
      job.reportProgress(progress).catch(() => {});
    }, PROGRESS_MS);
    try {
      await Promise.race([this.launch(worker), settle.promise]);
      this.hub.delegate(worker, {
        delegation: id,
        from: this.name,
        task,
        model,
      });
      sent = true;
      return await settle.promise;
    } finally {
      clearInterval(timer);
      job.signal.removeEventListener("abort", onAbort);
      this.#delegations.delete(id);
      this.refresh();
    }
  }

  /** For hosts without background jobs: the outcome arrives as a message instead. */
  #runDetached(
    id: string,
    to: string,
    run: (job: ExtensionAsyncJobRunContext) => Promise<string>,
  ): void {
    const job: ExtensionAsyncJobRunContext = {
      jobId: id,
      signal: new AbortController().signal,
      isShutdown: () => this.#stopped,
      reportProgress: () => Promise.resolve(),
    };
    void run(job)
      .catch((err: Error) =>
        reportBody(to, id, "failed", err.message, this.#cfg.linkDir),
      )
      .then((content) => {
        const card = {
          from: to,
          to: this.name,
          kind: "report",
          ref: id,
          body: content,
        };
        this.#inject(MESSAGE_TYPES.result, content, card, true);
      });
  }

  #onReport(env: Envelope): void {
    const { from, delegation = "", status = "done", body } = env;
    const pending = this.#delegations.get(delegation);
    const report = reportBody(
      from,
      delegation,
      status,
      body,
      this.#cfg.linkDir,
    );
    // Without a pending job (the orchestrator restarted meanwhile) the report is a message.
    if (pending) pending.settle.resolve(report);
    else
      this.#inject(
        MESSAGE_TYPES.result,
        report,
        { ...envelopeCard(env), ref: delegation },
        true,
      );
  }

  #onActivity(worker: string, id: string | undefined, line: string): void {
    const delegation = id === undefined ? undefined : this.#delegations.get(id);
    if (delegation?.worker !== worker) return;
    delegation.progress.push(line);
    if (delegation.progress.length > PROGRESS_LINES)
      delegation.progress.shift();
  }

  #onOffline(name: string): void {
    // An inline worker's process tells when it is gone; a terminal worker may be reconnecting.
    if (this.#inline.has(name)) return;
    setTimeout(() => {
      if (
        this.#stopped ||
        this.hub.memberInfo(name).online ||
        this.#launching.has(name)
      )
        return;
      this.#failDelegations(name, `${name} went offline before reporting`);
    }, OFFLINE_GRACE_MS).unref();
  }

  #failDelegations(worker: string, reason: string): void {
    // One that still waits for its launch fails or succeeds with it.
    if (this.#launching.has(worker)) return;
    for (const delegation of this.#delegations.values()) {
      if (delegation.worker === worker)
        delegation.settle.reject(new Error(reason));
    }
  }

  #deliver(env: Envelope, mode: "message" | "observe", wake: boolean): void {
    const card = envelopeCard(env);
    if (mode === "message") {
      this.#inject(MESSAGE_TYPES.message, incomingBody(env), card, true);
    } else {
      this.#inject(MESSAGE_TYPES.observed, observedBody(env), card, wake);
    }
  }

  #inject(
    customType: string,
    content: string,
    details: Card,
    wake: boolean,
  ): void {
    this.#pi.sendMessage(
      { customType, content, display: true, details, attribution: "agent" },
      wake
        ? { triggerTurn: true, deliverAs: "aside" }
        : { deliverAs: "nextTurn" },
    );
  }

  #restoreThreads(): void {
    const envs: Envelope[] = [];
    for (const entry of this.#ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== LOG_ENTRY) continue;
      const env = entry.data as Envelope;
      if (!this.hub.thread(env.thread)?.some((known) => known.id === env.id))
        envs.push(env);
    }
    this.hub.restore(envs);
  }

  // Status

  describeFleet(): Promise<string> {
    return this.statusSnapshot();
  }

  /** Live state of every worker and conversation, for the model. */
  async statusSnapshot(): Promise<string> {
    const { launch, observe } = this.preferences;
    const members = await Promise.all(
      this.members.map(async (member): Promise<MemberState> => {
        const git = member.exists
          ? await this.#gitState(member.path)
          : undefined;
        return { ...this.#memberState(member), git };
      }),
    );
    const threads = this.hub.threadSummaries();
    return fleetStatus({
      fleet: this.name,
      launch,
      observe,
      now: Date.now(),
      members,
      threads,
    });
  }

  /** One plain line per member, for the user. */
  statusLines(): string[] {
    return this.members.map((member) => {
      const info = this.#memberState(member);
      const active = info.delegations.map((d) =>
        d.queued ? `${d.id} queued` : d.id,
      );
      return [
        member.name,
        memberState(info),
        info.status?.model,
        member.path,
        ...active,
      ]
        .filter(Boolean)
        .join(" · ");
    });
  }

  #memberState({ name, path, exists }: Member): MemberState {
    const { online, status } = this.hub.memberInfo(name);
    const delegations: DelegationState[] = [];
    for (const [id, { worker, task, startedAt, progress }] of this
      .#delegations) {
      if (worker !== name) continue;
      const queued = status?.delegation !== id;
      delegations.push({
        id,
        task,
        startedAt,
        queued,
        lastActivity: progress.at(-1),
      });
    }
    const changing = this.#launching.has(name)
      ? "starting"
      : this.#stopping.has(name)
        ? "stopping"
        : undefined;
    return {
      name,
      path,
      exists,
      online,
      changing,
      sessionId: this.#sessionId(name),
      status,
      delegations,
    };
  }

  /** Every worker as the list above the input and the workers hub show it. */
  workerViews(): WorkerView[] {
    return this.members.map((member) => {
      const info = this.#memberState(member);
      const active = info.delegations.find((d) => !d.queued);
      return {
        name: member.name,
        path: member.path,
        launch:
          this.hub.memberInfo(member.name).launch ?? this.preferences.launch,
        state: memberState(info),
        needsAnswer: this.#inline.get(member.name)?.needsAnswer ?? false,
        model: info.status?.model,
        activity:
          info.status?.state === "running" ? info.status.activity : undefined,
        delegation: info.status?.delegation,
        task: active && firstLine(active.task),
      };
    });
  }

  async #gitState(cwd: string) {
    try {
      const args = [
        "--no-optional-locks",
        "-C",
        cwd,
        "status",
        "--porcelain=v1",
        "--branch",
      ];
      const { code, stdout } = await this.#pi.exec("git", args, {
        timeout: GIT_TIMEOUT_MS,
      });
      return code === 0 ? parseGitStatus(stdout) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Updates the policy's view of the fleet at once, and the widget at most every 300 ms. */
  refresh(): void {
    if (this.#stopped) return;
    if (state.policy) {
      const pids = this.#cfg.members.map(
        (m) => this.hub.memberInfo(m.name).pid,
      );
      state.policy.fleetPids = new Set(pids.filter((pid) => pid !== undefined));
    }
    this.onChange?.();
    this.#renderTimer ??= setTimeout(() => {
      this.#renderTimer = undefined;
      try {
        this.#render();
      } catch (err) {
        this.#pi.logger.warn("hivemind widget", { error: String(err) });
      }
    }, RENDER_MS);
  }

  #rendered = "";

  #render(): void {
    const { ui } = this.#ctx;
    const { workerList, observe, statusBadge } = this.preferences;
    const workers = this.workerViews();
    const lines = widgetLines(ui.theme, workerList, {
      fleet: this.name,
      observe,
      workers,
    });
    // The settings are polled, so most calls have nothing new to draw.
    const rendered = lines.join("\n");
    if (rendered !== this.#rendered) {
      this.#rendered = rendered;
      ui.setWidget("hivemind", lines.length > 0 ? lines : undefined, {
        placement: "aboveEditor",
      });
    }
    const awake = workers.filter((w) => isAwake(w.state)).length;
    showBadge(this.#ctx, statusBadge ? `${awake}/${workers.length}` : "");
  }
}
