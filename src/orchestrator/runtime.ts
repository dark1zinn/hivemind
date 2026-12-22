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
import { InlineWorker } from "../inline/mirror.ts";
import { ensureGitIgnores, ensureLinks } from "../links.ts";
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
  type MemberState,
  memberState,
  parseGitStatus,
} from "../status.ts";
import { type Card, envelopeCard, MESSAGE_TYPES } from "../ui/renderers.ts";
import { widgetLines } from "../ui/widget.ts";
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
  #renderTimer: Timer | undefined;
  #stopped = false;
  #sessionChangeUntil = 0;
  readonly #delegations = new Map<string, Delegation>();
  readonly #launching = new Map<string, Promise<void>>();
  readonly #inline = new Map<string, InlineWorker>();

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
      host: {
        deliver: (env, mode, wake) => this.#deliver(env, mode, wake),
        onReport: (env) => this.#onReport(env),
        onActivity: (name, id, line) => this.#onActivity(name, id, line),
        onRosterChanged: () => this.refresh(),
        onOffline: (name) => this.#onOffline(name),
        onLog: (env) => this.#pi.appendEntry(LOG_ENTRY, env),
        onError: (err) =>
          this.#pi.logger.warn("hivemind hub", { error: String(err) }),
      },
    });
  }

  get cfg(): FleetConfig {
    return this.#cfg;
  }

  get members(): Member[] {
    return resolveMembers(this.root, this.#cfg);
  }

  get brief(): string {
    return orchestratorBrief(
      this.#cfg,
      this.root,
      this.name,
      this.members,
      this.#agentIds(),
    );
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
    this.refresh();
    return true;
  }

  /** Rebinds to the session the user is in now. */
  async attach(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    sessionChanged: boolean,
  ): Promise<void> {
    this.#pi = pi;
    this.#ctx = ctx;
    this.#sessionChangeUntil = 0;
    if (sessionChanged) {
      this.#restoreThreads();
      await Promise.all(
        [...this.#inline.values()].map((worker) => worker.attach()),
      );
    }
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
    if (this.hub.memberInfo(name).online) return Promise.resolve();
    const running = this.#launching.get(name);
    if (running) return running;
    const launch = this.#launch(this.requireMember(name), options).finally(
      () => {
        this.#launching.delete(name);
        this.refresh();
      },
    );
    this.#launching.set(name, launch);
    this.refresh();
    return launch;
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
    const { ompCommand, placement } = this.#cfg;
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
      } else if (this.#cfg.launch === "inline") {
        const worker = this.#newInlineWorker(member, env, flags);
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
    env: Record<string, string>,
    flags: string[],
  ): InlineWorker {
    const worker = new InlineWorker({
      member,
      argv: [this.#cfg.ompCommand, "--mode", "rpc", ...flags],
      env,
      context: () => this.#ctx,
      isSessionChanging: () => Date.now() < this.#sessionChangeUntil,
      onChange: () => this.refresh(),
    });
    this.#inline.set(member.name, worker);
    void worker.exited.then(({ code }) => {
      if (this.#inline.get(member.name) === worker)
        this.#inline.delete(member.name);
      this.#failDelegations(
        member.name,
        `${member.name} exited (code ${code}) before reporting`,
      );
      this.refresh();
    });
    return worker;
  }

  async stopWorker(name: string): Promise<void> {
    const inline = this.#inline.get(name);
    if (inline) {
      await inline.stop("down");
      return;
    }
    const { online, tmuxPane } = this.hub.memberInfo(name);
    if (!online) return;
    this.hub.shutdownWorker(name);
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (this.hub.memberInfo(name).online && Date.now() < deadline)
      await Bun.sleep(100);
    if (this.hub.memberInfo(name).online && tmuxPane) {
      await this.#pi.exec("tmux", ["kill-pane", "-t", tmuxPane]);
    }
    this.#failDelegations(name, `${name} was stopped before reporting`);
  }

  /** Brings a worker into view, or says where to find it. */
  async focusWorker(name: string): Promise<string | undefined> {
    this.requireMember(name);
    const agentId = this.#inline.get(name)?.agentId;
    if (agentId) {
      return `${name} runs inline: open the Agent Hub and select agent ${agentId} to watch it and chat with it (transcript: history://${agentId}).`;
    }
    const { tmuxPane } = this.hub.memberInfo(name);
    if (!tmuxPane)
      return "focus is only supported for running inline and tmux workers";
    await this.#pi.exec("tmux", ["select-window", "-t", tmuxPane]);
    await this.#pi.exec("tmux", ["select-pane", "-t", tmuxPane]);
    return undefined;
  }

  /** Forgets a worker's session, so its next launch starts a new one. */
  forgetSession(name: string): void {
    dropSession(this.root, name);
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

  /** True when `wait` would block on nothing but workers' mirrors, which only end with the worker. */
  hasNothingToWaitFor(ctx: ExtensionContext): boolean {
    const running = ctx.getAsyncJobSnapshot()?.running ?? [];
    const mirrors = new Set([...this.#inline.values()].map((w) => w.jobId));
    return running.length > 0 && running.every(({ id }) => mirrors.has(id));
  }

  describeFleet(): Promise<string> {
    return this.statusSnapshot();
  }

  /** Live state of every worker and conversation, for the model. */
  async statusSnapshot(): Promise<string> {
    const { launch, observe } = this.#cfg;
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
    const starting = this.#launching.has(name);
    const agentId = this.#inline.get(name)?.agentId;
    return {
      name,
      path,
      exists,
      online,
      starting,
      agentId,
      status,
      delegations,
    };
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

  #agentIds(): Map<string, string> {
    const ids = new Map<string, string>();
    for (const [name, { agentId }] of this.#inline)
      if (agentId) ids.set(name, agentId);
    return ids;
  }

  /** Updates the policy's view of the fleet at once, and the widget at most every 300 ms. */
  refresh(): void {
    if (this.#stopped) return;
    if (state.policy) {
      const pids = this.#cfg.members.map(
        (m) => this.hub.memberInfo(m.name).pid,
      );
      state.policy.fleetPids = new Set(pids.filter((pid) => pid !== undefined));
      state.policy.fleetAgentIds = new Set(this.#agentIds().values());
    }
    this.#renderTimer ??= setTimeout(() => {
      this.#renderTimer = undefined;
      try {
        this.#render();
      } catch (err) {
        this.#pi.logger.warn("hivemind widget", { error: String(err) });
      }
    }, RENDER_MS);
  }

  #render(): void {
    const { ui } = this.#ctx;
    const members = this.members.map((member) => {
      const info = this.#memberState(member);
      const running = info.status?.state === "running";
      return {
        name: member.name,
        launch: this.hub.memberInfo(member.name).launch ?? this.#cfg.launch,
        state: memberState(info),
        model: info.status?.model,
        activity: running ? info.status?.activity : undefined,
        delegation: info.status?.delegation,
      };
    });
    const online = members.filter(
      (m) => m.state === "idle" || m.state === "running",
    ).length;
    ui.setWidget(
      "hivemind",
      widgetLines(ui.theme, this.name, this.#cfg.observe, members),
      {
        placement: "aboveEditor",
      },
    );
    ui.setStatus("hivemind", `⬡ ${this.name} ${online}/${members.length}`);
  }
}
