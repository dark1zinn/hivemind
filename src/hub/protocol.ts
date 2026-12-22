export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1_048_576;

export type EnvelopeKind =
  "ask" | "reply" | "tell" | "change_request" | "report";
export type ReportStatus = "done" | "blocked" | "failed" | "incomplete";

/** One message between fleet members, as the hub routes and logs it. */
export interface Envelope {
  id: string;
  thread: string;
  from: string;
  to: string[];
  kind: EnvelopeKind;
  body: string;
  /** Repository a change request is about. */
  target?: string;
  /** Delegation a report closes. */
  delegation?: string;
  status?: ReportStatus;
  /** The orchestrator stepped into a thread it was not part of. */
  intervention?: boolean;
  ts: number;
}

/** What a sender supplies; the hub fills in the rest. */
export type Draft = Omit<
  Envelope,
  "id" | "ts" | "from" | "thread" | "to" | "intervention"
> & {
  to?: string[];
  thread?: string;
};

export interface WorkerStatus {
  state: "idle" | "running";
  model?: string;
  activity?: string;
  delegation?: string;
  queued: number;
}

export interface ModelRequest {
  model?: string;
  preset?: string;
  thinking?: string;
  /** Back to the repository's default model. */
  reset?: boolean;
  scope: "task" | "session";
}

export interface RosterEntry {
  name: string;
  path: string;
  role: "orchestrator" | "worker";
  online: boolean;
  pid?: number;
  status?: WorkerStatus;
}

export interface ThreadSummary {
  thread: string;
  participants: string[];
  count: number;
  lastTs: number;
  first: Pick<Envelope, "from" | "kind" | "target" | "body">;
  pendingChangeRequest: boolean;
}

export type LaunchKind = "inline" | "terminal";

export interface HelloFrame {
  t: "hello";
  v: number;
  fleet: string;
  name: string;
  pid: number;
  cwd: string;
  sessionId?: string;
  tmuxPane?: string;
  launch: LaunchKind;
  status: WorkerStatus;
}

export interface ModelAck {
  t: "model_ack";
  requestId: string;
  ok: boolean;
  /** Resulting `provider/id · thinking` label. */
  model?: string;
  note?: string;
  error?: string;
}

export type WorkerFrame =
  | HelloFrame
  | { t: "status"; status: WorkerStatus }
  | { t: "send"; ref: string; env: Draft }
  | { t: "activity"; delegation?: string; text: string }
  | ModelAck;

export interface WelcomeFrame {
  t: "welcome";
  v: number;
  orchestrator: { name: string; root: string; pid: number };
  members: RosterEntry[];
  rules: string[];
}

export interface DelegateFrame {
  t: "delegate";
  delegation: string;
  from: string;
  task: string;
  model?: ModelRequest;
}

export type HubFrame =
  | WelcomeFrame
  | { t: "reject"; reason: string }
  | { t: "roster"; members: RosterEntry[] }
  | { t: "rules"; rules: string[] }
  | { t: "deliver"; env: Envelope }
  | DelegateFrame
  | { t: "cancel"; delegation: string }
  | { t: "set_model"; requestId: string; request: ModelRequest }
  | { t: "shutdown" }
  | { t: "ack"; ref: string; id: string; thread: string; queued: boolean }
  | { t: "error"; ref?: string; message: string };

export function newId(prefix: string): string {
  return prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 8);
}

/** Throws on a frame the receiving side would drop the connection for. */
export function encode(frame: WorkerFrame | HubFrame): string {
  const line = JSON.stringify(frame);
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
    throw new Error(
      "message too large (1 MiB limit); refer to files by path instead",
    );
  }
  return `${line}\n`;
}

const NEWLINE = 10;

/** Splits a byte stream into JSON lines. Lines that are not JSON are skipped. */
export class LineDecoder {
  readonly #maxBytes: number;
  #chunks: Uint8Array[] = [];
  #size = 0;

  constructor(maxBytes = MAX_FRAME_BYTES) {
    this.#maxBytes = maxBytes;
  }

  /** Throws `frame too large` past the limit; the stream is unusable afterwards. */
  push(chunk: Uint8Array | string): unknown[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const frames: unknown[] = [];
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(NEWLINE, start);
      const part = bytes.subarray(start, end < 0 ? undefined : end);
      if (this.#size + part.length > this.#maxBytes)
        throw new Error("frame too large");
      if (end < 0) {
        // Copied: the producer may reuse its buffer once this call returns.
        if (part.length > 0) this.#chunks.push(part.slice());
        this.#size += part.length;
        return frames;
      }
      const line = (
        this.#size > 0
          ? Buffer.concat([...this.#chunks, part])
          : Buffer.from(part)
      )
        .toString("utf8")
        .trim();
      this.#chunks = [];
      this.#size = 0;
      start = end + 1;
      if (!line) continue;
      try {
        frames.push(JSON.parse(line));
      } catch {
        // Stray output of the producing process.
      }
    }
  }
}
