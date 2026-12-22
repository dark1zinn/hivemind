import { LineDecoder } from "../hub/protocol.ts";

/** Twice the frame limit of RPC protocol v1, which this host stays on. */
const MAX_LINE_BYTES = 2 * 1_048_576;
const STDERR_TAIL = 8_192;
const READY_TIMEOUT_MS = 60_000;
const DRAIN_MS = 500;

/** Dialogs and notices an RPC session asks its host to show (`omp://rpc.md`). */
export type UiRequest = { type: "extension_ui_request"; id: string } & (
  | {
      method: "select";
      title: string;
      options: string[];
      optionDetails?: { description?: string }[];
      initialIndex?: number;
      selectionMarker?: "radio" | "checkbox";
      checkedIndices?: number[];
      markableCount?: number;
      approval?: boolean;
      timeout?: number;
    }
  | { method: "confirm"; title: string; message: string; timeout?: number }
  | {
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      secret?: boolean;
    }
  | { method: "editor"; title: string; prefill?: string }
  | { method: "form"; html: string; timeout?: number }
  | { method: "ask" }
  | { method: "cancel"; targetId: string }
  | {
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  | {
      method:
        "setStatus" | "setWidget" | "setTitle" | "set_editor_text" | "open_url";
    }
);

export type UiAnswer =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true }
  | { data: Record<string, unknown> };

export type RpcEvent = Record<string, unknown> & { type: string };

export interface RpcWorkerOptions {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  onEvent(event: RpcEvent): void;
  onUiRequest(request: UiRequest): void;
}

export interface RpcExit {
  code: number | null;
  stderr: string;
}

interface Pending {
  type: string;
  settle(error: Error | undefined, data?: unknown): void;
}

/** One `omp --mode rpc` child process: commands in, events and dialogs out. */
export class RpcWorkerProcess {
  readonly #options: RpcWorkerOptions;
  readonly #pending = new Map<string, Pending>();
  readonly #ready = Promise.withResolvers<void>();
  readonly #exit = Promise.withResolvers<RpcExit>();
  #proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  #stderr = "";
  #commands = 0;
  #closed = false;

  constructor(options: RpcWorkerOptions) {
    this.#options = options;
    this.#ready.promise.catch(() => {});
  }

  get pid(): number | undefined {
    return this.#proc?.pid;
  }

  /** Resolves once the process is gone, however it ended. */
  get exited(): Promise<RpcExit> {
    return this.#exit.promise;
  }

  /** Spawns the process and resolves when it accepts commands. */
  async start(): Promise<void> {
    const { argv, cwd, env } = this.#options;
    try {
      this.#proc = Bun.spawn(argv, {
        cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      this.#finish(null);
      throw err;
    }
    void this.#watch(this.#proc);
    const timer = setTimeout(() => {
      this.#ready.reject(
        new Error(`no ready frame within ${READY_TIMEOUT_MS / 1000}s`),
      );
      this.#proc?.kill("SIGKILL");
    }, READY_TIMEOUT_MS);
    try {
      await this.#ready.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  command<T = unknown>(
    cmd: { type: string } & Record<string, unknown>,
    ms = 30_000,
  ): Promise<T> {
    if (!this.#proc || this.#closed)
      return Promise.reject(new Error("worker exited"));
    const id = `h-${++this.#commands}`;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => settle(new Error("timeout")), ms);
    const settle: Pending["settle"] = (error, data) => {
      clearTimeout(timer);
      this.#pending.delete(id);
      if (error) reject(error);
      else resolve(data as T);
    };
    this.#pending.set(id, { type: cmd.type, settle });
    this.#write({ ...cmd, id });
    return promise;
  }

  respondUi(id: string, answer: UiAnswer): void {
    this.#write({ type: "extension_ui_response", id, ...answer });
  }

  /** Asks the session to end, then kills it once the grace periods run out. */
  async stop(graceMs = 1_500, killMs = 1_000): Promise<void> {
    const proc = this.#proc;
    if (!proc || this.#closed) return;
    this.#write({ type: "abort", id: "h-stop" });
    void proc.stdin.end();
    for (const [signal, ms] of [
      ["SIGTERM", graceMs],
      ["SIGKILL", killMs],
    ] as const) {
      const timer = setTimeout(() => proc.kill(signal), ms);
      const gone = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(ms + 1),
      ]);
      clearTimeout(timer);
      if (gone) break;
    }
    await this.exited;
  }

  #write(frame: object): void {
    if (!this.#proc || this.#closed) return;
    void this.#proc.stdin.write(`${JSON.stringify(frame)}\n`);
    void this.#proc.stdin.flush();
  }

  async #watch(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const drained = Promise.allSettled([
      this.#readStdout(proc.stdout),
      this.#readStderr(proc.stderr),
    ]);
    const code = await proc.exited;
    // A grandchild can hold the pipes open, so the final output only gets a moment.
    await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
    this.#finish(proc.signalCode ? null : code);
  }

  #finish(code: number | null): void {
    this.#closed = true;
    const stderr = this.#stderr.trim();
    this.#ready.reject(
      new Error(
        `${this.#options.argv[0]} exited with code ${code} before ready: ${stderr}`,
      ),
    );
    for (const { settle } of this.#pending.values())
      settle(new Error("worker exited"));
    this.#exit.resolve({ code, stderr });
  }

  async #readStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new LineDecoder(MAX_LINE_BYTES);
    try {
      for await (const chunk of stream) {
        for (const frame of decoder.push(chunk))
          this.#dispatch(frame as RpcEvent);
      }
    } catch (err) {
      // The protocol stream is unusable; the session behind it cannot be driven any more.
      this.#stderr += `\n${(err as Error).message}`;
      this.#proc?.kill();
    }
  }

  async #readStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const text = new TextDecoder();
    for await (const chunk of stream) {
      this.#stderr = (
        this.#stderr + text.decode(chunk, { stream: true })
      ).slice(-STDERR_TAIL);
    }
  }

  #dispatch(frame: RpcEvent): void {
    if (frame.type === "ready") {
      this.#ready.resolve();
    } else if (frame.type === "response") {
      const pending = this.#pending.get(String(frame.id));
      if (!pending) return;
      if (frame.success) pending.settle(undefined, frame.data);
      else
        pending.settle(
          new Error(String(frame.error ?? `${pending.type} failed`)),
        );
    } else if (frame.type === "extension_ui_request") {
      this.#options.onUiRequest(frame as unknown as UiRequest);
    } else {
      this.#options.onEvent(frame);
    }
  }
}
