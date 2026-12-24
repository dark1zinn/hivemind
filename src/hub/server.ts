import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { type FleetConfig, resolveMembers } from "../config.ts";
import type { ObserveMode } from "../preferences.ts";
import {
  type DelegateFrame,
  type Draft,
  encode,
  type Envelope,
  type HelloFrame,
  type HubFrame,
  type LaunchKind,
  LineDecoder,
  type ModelAck,
  type ModelRequest,
  newId,
  PROTOCOL_VERSION,
  type RosterEntry,
  type ThreadSummary,
  type WorkerFrame,
  type WorkerStatus,
} from "./protocol.ts";
import { route, type Routed } from "./route.ts";

const MAX_QUEUED = 100;
const MAX_THREADS = 500;
const MAX_THREAD_MESSAGES = 50;
const MODEL_TIMEOUT_MS = 10_000;

/** What the hub asks of the orchestrator session that hosts it. */
export interface HubHost {
  /** `observe` copies are messages between workers; `wake` says whether they start a turn. */
  deliver(env: Envelope, mode: "message" | "observe", wake: boolean): void;
  onReport(env: Envelope): void;
  onActivity(name: string, delegation: string | undefined, text: string): void;
  onRosterChanged(): void;
  onOffline(name: string): void;
  /** A message addressed to this member waits because its worker is not running. */
  onQueued(name: string): void;
  onLog(env: Envelope): void;
  onError(error: unknown): void;
}

export interface HubOptions {
  socketPath: string;
  fleet: string;
  orchestrator: { name: string; root: string; pid: number };
  getConfig(): FleetConfig;
  getObserve(): ObserveMode;
  host: HubHost;
}

export interface MemberInfo {
  online: boolean;
  pid?: number;
  tmuxPane?: string;
  launch?: LaunchKind;
  sessionId?: string;
  status?: WorkerStatus;
}

interface Peer {
  socket: net.Socket;
  hello: HelloFrame;
  status: WorkerStatus;
}

interface Thread {
  participants: Set<string>;
  envs: Envelope[];
}

interface Waiter {
  name: string;
  resolve(): void;
}

function listen(socketPath: string): Promise<net.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
  const server = net.createServer();
  server.once("error", reject);
  server.listen(socketPath, () => {
    server.off("error", reject);
    resolve(server);
  });
  return promise;
}

function isAlive(socketPath: string): Promise<boolean> {
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const probe = net.connect(socketPath);
  probe.once("connect", () => {
    probe.destroy();
    resolve(true);
  });
  probe.once("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "ECONNREFUSED" || err.code === "ENOENT") resolve(false);
    else reject(err);
  });
  return promise;
}

/** The orchestrator's end of the fleet: every message between members passes through here. */
export class Hub {
  readonly #options: HubOptions;
  readonly #peers = new Map<string, Peer>();
  readonly #sockets = new Set<net.Socket>();
  readonly #queues = new Map<string, HubFrame[]>();
  readonly #threads = new Map<string, Thread>();
  readonly #models = new Map<string, (ack: ModelAck) => void>();
  readonly #waiters = new Set<Waiter>();
  #server: net.Server | undefined;

  constructor(options: HubOptions) {
    this.#options = options;
  }

  /** `"taken"` when another live orchestrator already serves this fleet. */
  async start(): Promise<"listening" | "taken"> {
    const { socketPath } = this.#options;
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    let server: net.Server;
    try {
      server = await listen(socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      if (await isAlive(socketPath)) return "taken";
      fs.rmSync(socketPath, { force: true });
      server = await listen(socketPath);
    }
    server.on("connection", (socket) => this.#accept(socket));
    server.on("error", (err) => this.#options.host.onError(err));
    this.#server = server;
    return "listening";
  }

  close(): void {
    if (!this.#server) return;
    this.#server.close();
    this.#server = undefined;
    for (const socket of this.#sockets) socket.destroy();
    fs.rmSync(this.#options.socketPath, { force: true });
  }

  /** Reloads threads logged by an earlier run of the orchestrator session. */
  restore(envs: readonly Envelope[]): void {
    for (const env of envs) this.#record(env);
  }

  sendFromOrchestrator(draft: Draft): { env: Envelope; queued: boolean } {
    const result = this.#dispatch(draft, this.#options.orchestrator.name);
    if (!result.ok) throw new Error(result.error);
    return result;
  }

  delegate(name: string, frame: Omit<DelegateFrame, "t">): void {
    this.#post(name, { t: "delegate", ...frame });
  }

  cancel(name: string, delegation: string): void {
    const queue = this.#queues.get(name) ?? [];
    const waiting = queue.findIndex(
      (f) => f.t === "delegate" && f.delegation === delegation,
    );
    if (waiting >= 0) queue.splice(waiting, 1);
    else this.#send(name, { t: "cancel", delegation });
  }

  shutdownWorker(name: string): void {
    this.#send(name, { t: "shutdown" });
  }

  setModel(name: string, request: ModelRequest): Promise<ModelAck> {
    const requestId = newId("r-");
    const failed = (error: string): ModelAck => ({
      t: "model_ack",
      requestId,
      ok: false,
      error,
    });
    if (!this.#send(name, { t: "set_model", requestId, request })) {
      return Promise.resolve(failed("offline"));
    }
    const { promise, resolve } = Promise.withResolvers<ModelAck>();
    const settle = (ack: ModelAck) => {
      clearTimeout(timer);
      this.#models.delete(requestId);
      resolve(ack);
    };
    const timer = setTimeout(() => settle(failed("timeout")), MODEL_TIMEOUT_MS);
    this.#models.set(requestId, settle);
    return promise;
  }

  waitOnline(name: string, ms: number, signal?: AbortSignal): Promise<void> {
    if (this.#peers.has(name)) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.#waiters.delete(waiter);
      settle();
    };
    const onAbort = () => finish(() => reject(new Error("cancelled")));
    const timer = setTimeout(
      () => finish(() => reject(new Error("timeout"))),
      ms,
    );
    const waiter: Waiter = { name, resolve: () => finish(resolve) };
    this.#waiters.add(waiter);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return promise;
  }

  memberInfo(name: string): MemberInfo {
    const peer = this.#peers.get(name);
    if (!peer) return { online: false };
    const { pid, tmuxPane, launch, sessionId } = peer.hello;
    const { status } = peer;
    return { online: true, pid, tmuxPane, launch, sessionId, status };
  }

  roster(): RosterEntry[] {
    const { name, root, pid } = this.#options.orchestrator;
    return [
      { name, path: root, role: "orchestrator", online: true, pid },
      ...resolveMembers(root, this.#options.getConfig()).map(
        (member): RosterEntry => {
          const {
            online,
            pid: workerPid,
            status,
          } = this.memberInfo(member.name);
          const { name: memberName, path: memberPath } = member;
          return {
            name: memberName,
            path: memberPath,
            role: "worker",
            online,
            pid: workerPid,
            status,
          };
        },
      ),
    ];
  }

  broadcastRoster(): void {
    const members = this.roster();
    for (const name of this.#peers.keys())
      this.#send(name, { t: "roster", members });
  }

  /** Sends each online worker its current standing rules. */
  pushRules(): void {
    for (const name of this.#peers.keys()) {
      this.#send(name, { t: "rules", rules: this.#rulesFor(name) });
    }
  }

  thread(id: string): readonly Envelope[] | undefined {
    return this.#threads.get(id)?.envs;
  }

  /** Most recent first. Reports are results, not conversations, and are left out. */
  threadSummaries(limit = 20): ThreadSummary[] {
    const summaries: ThreadSummary[] = [];
    for (const [thread, { participants, envs }] of this.#threads) {
      const first = envs[0];
      const last = envs.at(-1);
      if (!first || !last || (first.kind === "report" && envs.length === 1))
        continue;
      const answered = envs.some(
        (env) => env.from === this.#options.orchestrator.name,
      );
      summaries.push({
        thread,
        participants: [...participants],
        count: envs.length,
        lastTs: last.ts,
        first: {
          from: first.from,
          kind: first.kind,
          target: first.target,
          body: first.body,
        },
        pendingChangeRequest: first.kind === "change_request" && !answered,
      });
    }
    return summaries.sort((a, b) => b.lastTs - a.lastTs).slice(0, limit);
  }

  #rulesFor(name: string): string[] {
    const cfg = this.#options.getConfig();
    return [
      ...cfg.rules,
      ...(cfg.members.find((m) => m.name === name)?.rules ?? []),
    ];
  }

  #accept(socket: net.Socket): void {
    const { host } = this.#options;
    const decoder = new LineDecoder();
    let peer: Peer | undefined;
    this.#sockets.add(socket);
    socket.on("data", (chunk) => {
      try {
        for (const frame of decoder.push(chunk) as WorkerFrame[]) {
          if (peer) this.#handle(peer, frame);
          else peer = this.#hello(socket, frame);
          if (!peer) return;
        }
      } catch (err) {
        host.onError(err);
        socket.destroy();
      }
    });
    // "close" always follows and does the cleanup.
    socket.on("error", () => {});
    socket.on("close", () => {
      this.#sockets.delete(socket);
      if (!peer || this.#peers.get(peer.hello.name) !== peer) return;
      this.#peers.delete(peer.hello.name);
      if (!this.#server) return;
      host.onOffline(peer.hello.name);
      host.onRosterChanged();
      this.broadcastRoster();
    });
  }

  #hello(socket: net.Socket, frame: WorkerFrame): Peer | undefined {
    const { fleet, orchestrator, getConfig, host } = this.#options;
    const reject = (reason: string) => {
      socket.end(encode({ t: "reject", reason }));
      return undefined;
    };
    if (frame.t !== "hello" || frame.v !== PROTOCOL_VERSION) {
      return reject("incompatible hivemind version");
    }
    const { name } = frame;
    if (frame.fleet !== fleet) return reject("wrong fleet");
    if (!getConfig().members.some((m) => m.name === name))
      return reject(`unknown member ${name}`);
    if (this.#peers.has(name))
      return reject(`duplicate connection for ${name}`);

    const peer: Peer = { socket, hello: frame, status: frame.status };
    this.#peers.set(name, peer);
    this.#send(name, {
      t: "welcome",
      v: PROTOCOL_VERSION,
      orchestrator,
      members: this.roster(),
      rules: this.#rulesFor(name),
    });
    for (const queued of this.#queues.get(name) ?? []) this.#send(name, queued);
    this.#queues.delete(name);
    for (const waiter of this.#waiters)
      if (waiter.name === name) waiter.resolve();
    host.onRosterChanged();
    this.broadcastRoster();
    return peer;
  }

  #handle(peer: Peer, frame: WorkerFrame): void {
    const { host } = this.#options;
    const { name } = peer.hello;
    switch (frame.t) {
      case "status": {
        const changed = frame.status.state !== peer.status.state;
        peer.status = frame.status;
        host.onRosterChanged();
        if (changed) this.broadcastRoster();
        break;
      }
      case "activity":
        host.onActivity(name, frame.delegation, frame.text);
        break;
      case "model_ack":
        this.#models.get(frame.requestId)?.(frame);
        break;
      case "send": {
        const { ref } = frame;
        const result = this.#dispatch(frame.env, name);
        this.#send(
          name,
          result.ok
            ? {
                t: "ack",
                ref,
                id: result.env.id,
                thread: result.env.thread,
                queued: result.queued,
              }
            : { t: "error", ref, message: result.error },
        );
        break;
      }
      default:
        break;
    }
  }

  #dispatch(
    draft: Draft,
    sender: string,
  ): (Routed & { ok: false }) | (Routed & { ok: true; queued: boolean }) {
    const { orchestrator, getConfig, getObserve, host } = this.#options;
    const routed = route(draft, sender, {
      orchestrator: orchestrator.name,
      members: new Set(getConfig().members.map((m) => m.name)),
      threads: this.#threads,
      observe: getObserve(),
    });
    if (!routed.ok) return routed;
    const { env, observe } = routed;
    const workers = env.to.filter((name) => name !== orchestrator.name);
    const offline = workers.filter((name) => !this.#peers.has(name));
    // Checked up front, so a message never reaches only some of its recipients.
    const full = offline.find(
      (name) => (this.#queues.get(name)?.length ?? 0) >= MAX_QUEUED,
    );
    if (full) return { ok: false, error: `${full}'s offline queue is full` };
    try {
      for (const name of workers) this.#post(name, { t: "deliver", env });
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    this.#record(env);
    host.onLog(env);
    if (env.kind === "report") host.onReport(env);
    else if (workers.length < env.to.length) host.deliver(env, "message", true);
    else if (observe) host.deliver(env, "observe", observe.wake);
    // News for everyone can wait until a worker has a reason to run.
    if (!draft.to?.includes("all"))
      for (const name of offline) host.onQueued(name);
    return { ...routed, queued: offline.length > 0 };
  }

  #record(env: Envelope): void {
    let thread = this.#threads.get(env.thread);
    if (!thread) {
      thread = { participants: new Set(), envs: [] };
      this.#threads.set(env.thread, thread);
      const oldest = this.#threads.keys().next().value;
      if (this.#threads.size > MAX_THREADS && oldest !== undefined)
        this.#threads.delete(oldest);
    }
    thread.participants.add(env.from);
    for (const name of env.to) thread.participants.add(name);
    thread.envs.push(env);
    // The first message says what the thread is about, so trimming keeps it.
    if (thread.envs.length > MAX_THREAD_MESSAGES) thread.envs.splice(1, 1);
  }

  /** Sends now, or once the worker connects. */
  #post(name: string, frame: HubFrame): void {
    if (this.#send(name, frame)) return;
    encode(frame);
    const queue = this.#queues.get(name) ?? [];
    queue.push(frame);
    this.#queues.set(name, queue);
  }

  #send(name: string, frame: HubFrame): boolean {
    const peer = this.#peers.get(name);
    if (!peer || peer.socket.destroyed) return false;
    peer.socket.write(encode(frame));
    return true;
  }
}
