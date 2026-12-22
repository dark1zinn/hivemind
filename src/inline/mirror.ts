import type {
  ExtensionAgentMessage,
  ExtensionAgentRunContext,
  ExtensionAgentStarted,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import type { Member } from "../config.ts";
import { type RpcEvent, type RpcExit, RpcWorkerProcess } from "./rpc-host.ts";
import { UiBridge } from "./ui-bridge.ts";

/** Variables that would make the worker believe it runs in the orchestrator's own pane. */
const MULTIPLEXER_VARS = [
  "TMUX",
  "TMUX_PANE",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "CMUX_WORKSPACE_ID",
  "CMUX_SURFACE_ID",
  "ORCA_PANE_KEY",
  "ORCA_WORKTREE_ID",
];

/** The host clears its pinned agent list right after a session change, until agents report again. */
const REANNOUNCE_MS = 1_000;

/** `session_shutdown` handlers get two seconds in total. */
const SHUTDOWN_GRACE_MS = 800;
const SHUTDOWN_KILL_MS = 500;

export interface InlineWorkerOptions {
  member: Member;
  argv: string[];
  /** Assignments that identify the worker to the hub. */
  env: Record<string, string>;
  /** The orchestrator's current context. */
  context(): ExtensionContext;
  /** The user is moving to another session, which cancels the mirrors but must not stop workers. */
  isSessionChanging(): boolean;
  onChange(): void;
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { text?: unknown }) => block.text ?? "").join("");
}

const note = (body: string): ExtensionAgentMessage => ({
  role: "user",
  content: [{ type: "text", text: body }],
  timestamp: Date.now(),
});

/** Transcript form of a session message; `undefined` for what the mirror does not show. */
function mirrored(message: unknown): ExtensionAgentMessage | undefined {
  const { role, customType, display, content } = message as Record<
    string,
    unknown
  >;
  if (role === "user" || role === "assistant" || role === "toolResult") {
    return message as ExtensionAgentMessage;
  }
  if (role === "custom" && display !== false)
    return note(`[${customType}] ${text(content)}`);
  return undefined;
}

/**
 * A headless omp process shown in the orchestrator as one of its subagents:
 * its transcript is copied into the Agent Hub, and what the user types there
 * goes to the worker.
 */
export class InlineWorker {
  readonly name: string;
  readonly #options: InlineWorkerOptions;
  readonly #proc: RpcWorkerProcess;
  readonly #ui: UiBridge;
  #agent: ExtensionAgentRunContext | undefined;
  #handle: ExtensionAgentStarted | undefined;
  #streaming = false;
  #stopping = false;
  #activity = "idle";

  constructor(options: InlineWorkerOptions) {
    const { member, argv, env, context } = options;
    this.name = member.name;
    this.#options = options;
    this.#ui = new UiBridge(member.name, context);
    const inherited = Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !MULTIPLEXER_VARS.includes(entry[0]),
    );
    this.#proc = new RpcWorkerProcess({
      argv,
      cwd: member.path,
      env: { ...Object.fromEntries(inherited), ...env },
      onEvent: (event) => this.#onEvent(event),
      onUiRequest: (request) => this.#ui.handle(request, this.#proc),
    });
    void this.#proc.exited.then(() => {
      this.#ui.dispose();
      options.onChange();
    });
  }

  /** Id of the mirror in the Agent Hub. */
  get agentId(): string | undefined {
    return this.#handle?.id;
  }

  /** Background job that keeps the mirror open; it runs as long as the worker. */
  get jobId(): string | undefined {
    return this.#handle?.jobId;
  }

  get exited(): Promise<RpcExit> {
    return this.#proc.exited;
  }

  async start(): Promise<void> {
    await this.#proc.start();
    await this.attach();
  }

  /** Shows the worker in the current session; called again after that session changed. */
  async attach(): Promise<void> {
    if (this.#stopping) return;
    const ctx = this.#options.context();
    if (!ctx.startAgent) {
      ctx.ui.notify(
        `hivemind: this omp build cannot show inline workers as subagents; ${this.name} runs headless. Use /fleet launch terminal for visible sessions.`,
        "warning",
      );
      return;
    }
    // Cleared first, so that closing the old mirror does not read as the user killing it.
    this.#agent = undefined;
    await this.#handle?.close();
    const { path } = this.#options.member;
    this.#handle = await ctx.startAgent(
      {
        name: this.name,
        agent: "hivemind-worker",
        description: `hive ${this.name} · ${path}`,
        task: `Hivemind worker for ${path}`,
        // The worker echoes operator messages into its own transcript.
        recordOperatorMessages: false,
        onMessage: async (message) => {
          if (message.broadcast) return;
          if (!message.operator)
            throw new Error("use hive_ask or hive_reply to reach a worker");
          await this.#prompt(message.text);
        },
      },
      (agent) => this.#mirror(agent),
    );
    this.#options.onChange();
  }

  async stop(reason: "down" | "shutdown"): Promise<void> {
    this.#stopping = true;
    if (reason === "shutdown") {
      await this.#proc.stop(SHUTDOWN_GRACE_MS, SHUTDOWN_KILL_MS);
      return;
    }
    await this.#proc.stop();
    this.#agent?.append(note("[hivemind] stopped (/fleet down)"));
    // Closing drops the run's result: the user stopped the worker, so the model need not wake up.
    await this.#handle?.close();
  }

  /** Lives as long as the worker, or until the user kills the mirror. */
  async #mirror(agent: ExtensionAgentRunContext): Promise<string> {
    this.#agent = agent;
    agent.setActivity(this.#activity);
    setTimeout(() => agent.setActivity(this.#activity), REANNOUNCE_MS).unref();
    agent.append(
      note(`[hivemind] attached to ${this.name} (pid ${this.#proc.pid})`),
    );

    const aborted = Promise.withResolvers<undefined>();
    agent.signal.addEventListener("abort", () => aborted.resolve(undefined), {
      once: true,
    });
    if (agent.signal.aborted) aborted.resolve(undefined);
    const exit = await Promise.race([this.#proc.exited, aborted.promise]);

    if (exit && !this.#stopping) {
      throw new Error(
        `${this.name} exited with code ${exit.code}.\n${exit.stderr}`.trim(),
      );
    }
    // `stop` still writes to the mirror before it closes it.
    if (exit) await aborted.promise;
    const killed =
      this.#agent === agent &&
      !this.#stopping &&
      !agent.isShutdown() &&
      !this.#options.isSessionChanging();
    if (killed) {
      this.#stopping = true;
      await this.#proc.stop();
    }
    return "";
  }

  async #prompt(message: string): Promise<void> {
    const plain = { type: "prompt", message };
    const steer = { ...plain, streamingBehavior: "steer" };
    try {
      await this.#proc.command(this.#streaming ? steer : plain);
    } catch {
      // A turn started or ended while the message was on its way.
      await this.#proc.command(this.#streaming ? steer : plain);
    }
  }

  #showActivity(text: string): void {
    this.#activity = text;
    this.#agent?.setActivity(text);
  }

  #onEvent(event: RpcEvent): void {
    const agent = this.#agent;
    switch (event.type) {
      case "agent_start":
        this.#streaming = true;
        break;
      case "agent_end":
        if (event.isTerminal === false) break;
        this.#streaming = false;
        this.#showActivity("idle");
        break;
      case "tool_execution_start": {
        const intent = event.intent ? `: ${event.intent}` : "";
        this.#showActivity(`${event.toolName}${intent}`.slice(0, 80));
        break;
      }
      case "notice":
        if (event.level === "error") {
          this.#showActivity(`error: ${String(event.message).slice(0, 70)}`);
        }
        break;
      case "message_end": {
        const message = mirrored(event.message);
        try {
          if (message) agent?.append(message);
        } catch {
          // The host refuses message shapes it does not know; the worker keeps the original.
        }
        break;
      }
      default:
        break;
    }
  }
}
