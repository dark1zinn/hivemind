import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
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
  /** A finished message of the worker's session. */
  onMessage(message: unknown): void;
  /** The worker started or stopped waiting for the user. */
  onDialog(): void;
}

/** A headless omp process that works in the background of the orchestrator's session. */
export class InlineWorker {
  readonly #options: InlineWorkerOptions;
  readonly #proc: RpcWorkerProcess;
  readonly #ui: UiBridge;
  #streaming = false;

  constructor(options: InlineWorkerOptions) {
    const { member, argv, env, context } = options;
    this.#options = options;
    this.#ui = new UiBridge(member.name, context, options.onDialog);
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
    void this.#proc.exited.then(() => this.#ui.dispose());
  }

  get exited(): Promise<RpcExit> {
    return this.#proc.exited;
  }

  /** Whether one of its dialogs waits for the user. */
  get needsAnswer(): boolean {
    return this.#ui.waiting;
  }

  start(): Promise<void> {
    return this.#proc.start();
  }

  stop(reason: "down" | "shutdown"): Promise<void> {
    return reason === "shutdown"
      ? this.#proc.stop(SHUTDOWN_GRACE_MS, SHUTDOWN_KILL_MS)
      : this.#proc.stop();
  }

  /** Sends what the user typed; it steers a turn that is already running. */
  async prompt(message: string): Promise<void> {
    const plain = { type: "prompt", message };
    const steer = { ...plain, streamingBehavior: "steer" };
    try {
      await this.#proc.command(this.#streaming ? steer : plain);
    } catch {
      // A turn started or ended while the message was on its way.
      await this.#proc.command(this.#streaming ? steer : plain);
    }
  }

  #onEvent(event: RpcEvent): void {
    if (event.type === "agent_start") this.#streaming = true;
    else if (event.type === "agent_end" && event.isTerminal !== false)
      this.#streaming = false;
    else if (event.type === "message_end")
      this.#options.onMessage(event.message);
  }
}
