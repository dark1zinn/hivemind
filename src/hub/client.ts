import * as net from "node:net";
import {
  type Draft,
  encode,
  type HelloFrame,
  type HubFrame,
  LineDecoder,
  type ModelAck,
  newId,
  type WorkerFrame,
  type WorkerStatus,
} from "./protocol.ts";

const RECONNECT_MS = 2_000;
const SEND_TIMEOUT_MS = 10_000;

export interface Timers {
  setTimeout(callback: () => void, ms: number): Timer;
  clearTimer(timer: Timer): void;
}

export interface SendReceipt {
  id: string;
  thread: string;
  queued: boolean;
}

export interface HubClientOptions {
  socketPath: string;
  /** Built anew for every connection attempt. */
  hello(): HelloFrame;
  /** Every frame except the answers to `send`. */
  onFrame(frame: Exclude<HubFrame, { t: "ack" | "error" }>): void;
  onDisconnect(): void;
  onError(error: unknown): void;
  timers: Timers;
}

interface Pending {
  resolve(receipt: SendReceipt): void;
  reject(error: Error): void;
  timer: Timer;
}

/** A worker's connection to the hub. Reconnects until closed. */
export class HubClient {
  readonly #options: HubClientOptions;
  readonly #pending = new Map<string, Pending>();
  #socket: net.Socket | undefined;
  #retry: Timer | undefined;
  #online = false;
  #closed = false;

  constructor(options: HubClientOptions) {
    this.#options = options;
  }

  /** The hub accepted this worker and the connection is up. */
  get online(): boolean {
    return this.#online;
  }

  connect(): void {
    const { socketPath, hello, onError } = this.#options;
    const socket = net.connect(socketPath);
    const decoder = new LineDecoder();
    this.#socket = socket;
    socket.on("connect", () => socket.write(encode(hello())));
    socket.on("data", (chunk) => {
      try {
        for (const frame of decoder.push(chunk) as HubFrame[])
          this.#handle(frame);
      } catch (err) {
        onError(err);
        socket.destroy();
      }
    });
    // "close" always follows and schedules the retry.
    socket.on("error", () => {});
    socket.on("close", () => this.#disconnected());
  }

  close(): void {
    this.#closed = true;
    if (this.#retry) this.#options.timers.clearTimer(this.#retry);
    this.#socket?.destroy();
  }

  async send(env: Draft): Promise<SendReceipt> {
    if (!this.#online)
      throw new Error("orchestrator offline — not sent; retry later");
    const { timers } = this.#options;
    const ref = newId("s-");
    // Encoding comes first: it throws on an oversized message, which must not leave a pending entry.
    const line = encode({ t: "send", ref, env });
    const { promise, resolve, reject } = Promise.withResolvers<SendReceipt>();
    const timer = timers.setTimeout(() => {
      this.#pending.delete(ref);
      reject(
        new Error("the orchestrator did not acknowledge the message in time"),
      );
    }, SEND_TIMEOUT_MS);
    this.#pending.set(ref, { resolve, reject, timer });
    this.#socket?.write(line);
    return promise;
  }

  status(status: WorkerStatus): void {
    this.#write({ t: "status", status });
  }

  activity(text: string, delegation?: string): void {
    this.#write({ t: "activity", text, delegation });
  }

  modelAck(ack: Omit<ModelAck, "t">): void {
    this.#write({ t: "model_ack", ...ack });
  }

  #write(frame: WorkerFrame): void {
    if (this.#online) this.#socket?.write(encode(frame));
  }

  #handle(frame: HubFrame): void {
    if (frame.t === "ack" || frame.t === "error") {
      const pending =
        frame.ref === undefined ? undefined : this.#pending.get(frame.ref);
      if (!pending || frame.ref === undefined) return;
      this.#pending.delete(frame.ref);
      this.#options.timers.clearTimer(pending.timer);
      if (frame.t === "error") pending.reject(new Error(frame.message));
      else
        pending.resolve({
          id: frame.id,
          thread: frame.thread,
          queued: frame.queued,
        });
      return;
    }
    if (frame.t === "welcome") this.#online = true;
    this.#options.onFrame(frame);
  }

  #disconnected(): void {
    const { timers, onDisconnect } = this.#options;
    const wasOnline = this.#online;
    this.#online = false;
    for (const { reject, timer } of this.#pending.values()) {
      timers.clearTimer(timer);
      reject(new Error("orchestrator offline — delivery not confirmed"));
    }
    this.#pending.clear();
    if (this.#closed) return;
    if (wasOnline) onDisconnect();
    this.#retry = timers.setTimeout(() => this.connect(), RECONNECT_MS);
  }
}
