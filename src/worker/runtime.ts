import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStopEvent,
  SessionStopEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { loadConfig, policyForWorker } from "../config.ts";
import type { HiveEnv } from "../env.ts";
import { HubClient } from "../hub/client.ts";
import {
  type DelegateFrame,
  type Draft,
  type Envelope,
  type HubFrame,
  type ModelRequest,
  PROTOCOL_VERSION,
  type ReportStatus,
  type RosterEntry,
  type WorkerStatus,
} from "../hub/protocol.ts";
import {
  applyModelRequest,
  modelLabel,
  restoreModel,
  saveModel,
  type SavedModel,
} from "../models.ts";
import { delegationBody, incomingBody, workerBrief } from "../prompts.ts";
import { type FleetMember, state } from "../state.ts";
import { rosterText } from "../status.ts";
import { envelopeCard, MESSAGE_TYPES } from "../ui/renderers.ts";

const STATUS_MS = 500;
const ACTIVITY_LENGTH = 80;

interface Active {
  id: string;
  /** Model to restore afterwards, when the delegation brought its own. */
  saved?: SavedModel;
  /** The session was already reminded once to report. */
  nudged: boolean;
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { text?: unknown }) => block.text ?? "").join("");
}

/** A worker's side of the fleet: works through delegations one at a time and reports each. */
export class WorkerRuntime implements FleetMember {
  readonly name: string;
  readonly #env: HiveEnv;
  readonly #client: HubClient;
  #pi: ExtensionAPI;
  #ctx: ExtensionContext;
  #roster: RosterEntry[] = [];
  #rules: string[] = [];
  #queue: DelegateFrame[] = [];
  #active: Active | undefined;
  #starting = false;
  #running = false;
  #activity: string | undefined;
  #statusTimer: Timer | undefined;
  #rejected: string | undefined;
  readonly #pendingAsks = new Set<string>();

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, env: HiveEnv) {
    this.#pi = pi;
    this.#ctx = ctx;
    this.#env = env;
    this.name = env.name;
    this.#client = new HubClient({
      socketPath: env.socket,
      hello: () => ({
        t: "hello",
        v: PROTOCOL_VERSION,
        fleet: env.fleet,
        name: env.name,
        pid: process.pid,
        cwd: this.#ctx.cwd,
        sessionId: this.#ctx.sessionManager.getSessionId(),
        tmuxPane: process.env.TMUX_PANE,
        launch: this.#ctx.mode === "rpc" ? "inline" : "terminal",
        status: this.#status(),
      }),
      onFrame: (frame) => this.#onFrame(frame),
      onDisconnect: () => this.#showConnection("offline"),
      onError: (err) =>
        this.#pi.logger.warn("hivemind client", { error: String(err) }),
      // Plain timers: the host clears its own ones when the user changes the session.
      timers: {
        setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
        clearTimer: (timer) => clearTimeout(timer),
      },
    });
  }

  get brief(): string {
    const root = state.policy?.own.root ?? this.#ctx.cwd;
    return workerBrief({ name: this.name, root }, this.#roster, this.#rules);
  }

  start(): void {
    this.#showConnection("connecting");
    if (!this.#pi.getSessionName())
      void this.#pi.setSessionName(`hive:${this.name}`);
    this.#client.connect();
  }

  attach(pi: ExtensionAPI, ctx: ExtensionContext): void {
    this.#pi = pi;
    this.#ctx = ctx;
    this.#showConnection(this.#client.online ? "online" : "offline");
  }

  close(): void {
    clearTimeout(this.#statusTimer);
    this.#client.close();
  }

  // Tools

  async ask(
    to: string,
    question: string,
  ): Promise<{ thread: string; queued: boolean }> {
    const receipt = await this.#client.send({
      kind: "ask",
      to: [to],
      body: question,
    });
    this.#pendingAsks.add(receipt.thread);
    return receipt;
  }

  reply(thread: string, body: string): Promise<{ queued: boolean }> {
    return this.#client.send({ kind: "reply", thread, body });
  }

  requestChange(target: string, body: string): Promise<{ thread: string }> {
    return this.#client.send({ kind: "change_request", target, body });
  }

  async report(
    id: string,
    status: ReportStatus,
    summary: string,
  ): Promise<void> {
    const active = this.#active;
    if (active?.id !== id) {
      throw new Error(
        `unknown delegation ${id}; open: ${active?.id ?? "none"}`,
      );
    }
    const draft: Draft = {
      kind: "report",
      delegation: id,
      status,
      body: summary,
    };
    await this.#client.send(draft);
    await this.#closeActive(active);
  }

  describeFleet(): Promise<string> {
    return Promise.resolve(rosterText(this.#roster));
  }

  // Session events

  onAgentStart(): void {
    this.#running = true;
    this.#pushStatus();
  }

  onAgentEnd(willContinue: boolean): void {
    if (willContinue) return;
    this.#running = false;
    this.#activity = undefined;
    this.#pushStatus();
    this.#schedulePump();
  }

  onToolStart(toolName: string, intent: string | undefined): void {
    this.#activity = `${toolName}${intent ? `: ${intent}` : ""}`.slice(
      0,
      ACTIVITY_LENGTH,
    );
    this.#client.activity(this.#activity, this.#active?.id);
    this.#pushStatus();
  }

  /** Keeps a delegation from ending without a report. */
  async onSessionStop(
    event: SessionStopEvent,
  ): Promise<SessionStopEventResult | undefined> {
    const active = this.#active;
    // An open question wakes the session again once it is answered.
    if (!active || this.#pendingAsks.size > 0) return undefined;
    if (!active.nudged) {
      active.nudged = true;
      return {
        continue: true,
        additionalContext: `Delegation ${active.id} is still open. Finish it and call hive_report(delegation="${active.id}", status, summary); use status "blocked" if you cannot proceed.`,
      };
    }
    const summary =
      messageText(event.last_assistant_message).trim() || "(no summary)";
    try {
      await this.report(active.id, "incomplete", summary);
    } catch (err) {
      this.#pi.logger.warn("hivemind report", { error: String(err) });
    }
    return undefined;
  }

  // Hub

  #onFrame(frame: Exclude<HubFrame, { t: "ack" | "error" }>): void {
    switch (frame.t) {
      case "welcome":
        this.#rejected = undefined;
        this.#rules = frame.rules;
        this.#setRoster(frame.members);
        this.#showConnection("online");
        // The status of the hello may predate a turn that started since.
        this.#pushStatus();
        break;
      case "roster":
        this.#setRoster(frame.members);
        break;
      case "rules":
        this.#onRules(frame.rules);
        break;
      case "deliver":
        this.#onMessage(frame.env);
        break;
      case "delegate":
        this.#queue.push(frame);
        this.#pushStatus();
        this.#schedulePump();
        break;
      case "cancel":
        void this.#cancel(frame.delegation);
        break;
      case "set_model":
        void this.#setModel(frame.requestId, frame.request);
        break;
      case "reject":
        // The connection is retried; each reason is worth telling once.
        if (this.#rejected !== frame.reason) {
          this.#ctx.ui.notify(
            `hivemind: the orchestrator refused ${frame.reason}`,
            "warning",
          );
        }
        this.#rejected = frame.reason;
        break;
      case "shutdown":
        this.#ctx.shutdown();
        break;
      default:
        break;
    }
  }

  #setRoster(members: RosterEntry[]): void {
    this.#roster = members;
    let cfg: ReturnType<typeof loadConfig>;
    try {
      cfg = loadConfig(this.#env.root);
    } catch {
      // Caught mid-edit by the user: the roots known so far stay protected.
    }
    const policy = cfg && policyForWorker(this.#env, cfg);
    if (policy) state.policy = policy;
    if (!state.policy) return;
    const others = members
      .filter((m) => m.name !== this.name)
      .map((m) => m.pid);
    state.policy.fleetPids = new Set(others.filter((pid) => pid !== undefined));
  }

  #onRules(rules: string[]): void {
    const changed = JSON.stringify(rules) !== JSON.stringify(this.#rules);
    this.#rules = rules;
    if (!changed) return;
    const body = rules.map((rule) => `- ${rule}`).join("\n") || "- none";
    const from = this.#orchestrator();
    // Shown to the user only: the model reads the rules from its brief.
    this.#pi.sendMessage({
      customType: MESSAGE_TYPES.rules,
      content: `Standing rules updated:\n${body}`,
      display: true,
      excludeFromContext: true,
      details: {
        from,
        to: this.name,
        kind: "rules",
        ref: "standing rules",
        body,
      },
      attribution: "agent",
    });
  }

  #onMessage(env: Envelope): void {
    this.#pendingAsks.delete(env.thread);
    this.#pi.sendMessage(
      {
        customType: MESSAGE_TYPES.message,
        content: incomingBody(env),
        display: true,
        details: envelopeCard(env),
        attribution: "agent",
      },
      { triggerTurn: true, deliverAs: "aside" },
    );
  }

  async #setModel(requestId: string, request: ModelRequest): Promise<void> {
    const outcome = await applyModelRequest(this.#pi, this.#ctx, request);
    // A session-wide switch during a delegation with its own model outlives that delegation.
    if (outcome.ok && this.#active?.saved)
      this.#active.saved = saveModel(this.#pi, this.#ctx);
    this.#client.modelAck({ requestId, ...outcome });
    this.#pushStatus();
  }

  // Delegations

  #schedulePump(): void {
    // Deferred: inside an event handler the session still counts as busy.
    setTimeout(() => {
      this.#pump().catch((err) =>
        this.#pi.logger.warn("hivemind delegation", { error: String(err) }),
      );
    }, 0);
  }

  /** Starts the next delegation when the session is free. */
  async #pump(): Promise<void> {
    if (this.#active || this.#starting || !this.#ctx.isIdle()) return;
    const next = this.#queue.shift();
    if (!next) return;
    this.#starting = true;
    const { delegation: id, from, task, model } = next;
    const active: Active = { id, nudged: false };
    this.#active = active;
    try {
      if (model) {
        active.saved = saveModel(this.#pi, this.#ctx);
        const outcome = await applyModelRequest(this.#pi, this.#ctx, model);
        if (!outcome.ok) {
          await this.report(
            id,
            "failed",
            `Could not switch the model: ${outcome.error}`,
          );
          return;
        }
      }
      // Cancelled while the model was switching.
      if (this.#active !== active) return;
      this.#pi.sendMessage(
        {
          customType: MESSAGE_TYPES.delegation,
          content: delegationBody(
            id,
            from,
            task,
            state.policy?.own.root ?? this.#ctx.cwd,
          ),
          display: true,
          details: {
            from,
            to: this.name,
            kind: "delegation",
            ref: id,
            body: task,
          },
          attribution: "agent",
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } finally {
      this.#starting = false;
      this.#pushStatus();
    }
  }

  async #cancel(id: string): Promise<void> {
    const waiting = this.#queue.findIndex((frame) => frame.delegation === id);
    if (waiting >= 0) {
      this.#queue.splice(waiting, 1);
      this.#pushStatus();
      return;
    }
    const active = this.#active;
    if (active?.id !== id) return;
    await this.#closeActive(active);
    this.#ctx.abort();
  }

  async #closeActive(active: Active): Promise<void> {
    if (this.#active === active) this.#active = undefined;
    if (active.saved) await restoreModel(this.#pi, active.saved);
    this.#pushStatus();
    this.#schedulePump();
  }

  // Status

  #orchestrator(): string {
    return (
      this.#roster.find((m) => m.role === "orchestrator")?.name ??
      "orchestrator"
    );
  }

  #showConnection(connection: "connecting" | "online" | "offline"): void {
    const suffix = connection === "online" ? "" : ` (${connection})`;
    this.#ctx.ui.setStatus(
      "hivemind",
      `⬡ ${this.name} → ${this.#orchestrator()}${suffix}`,
    );
  }

  #status(): WorkerStatus {
    return {
      state: this.#running ? "running" : "idle",
      model: modelLabel(this.#pi, this.#ctx),
      activity: this.#activity,
      delegation: this.#active?.id,
      queued: this.#queue.length,
    };
  }

  /** At most one status frame per interval; the frame carries the state at its end. */
  #pushStatus(): void {
    this.#statusTimer ??= setTimeout(() => {
      this.#statusTimer = undefined;
      this.#client.status(this.#status());
    }, STATUS_MS).unref();
  }
}
