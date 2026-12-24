const MAX_MESSAGES = 400;
const DETAIL_LENGTH = 120;

/** One block of a worker's conversation as the workers hub shows it. */
export interface TranscriptItem {
  kind: "user" | "agent" | "tool" | "note";
  text: string;
  /** Tool calls: the id their result refers to. */
  call?: string;
  /** Tool calls: unset while the call runs. */
  outcome?: "ok" | "failed";
}

/** The fields this module reads from omp's session messages; files hold more roles than these. */
interface SessionMessage {
  role: string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  isError?: boolean;
  errorMessage?: string;
  customType?: string;
  display?: boolean;
  details?: unknown;
}

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

function blocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

function textOf(content: unknown): string {
  return blocks(content)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
}

function oneLine(value: unknown): string {
  const line = String(value).trim().split("\n", 1)[0] ?? "";
  return line.length > DETAIL_LENGTH
    ? `${line.slice(0, DETAIL_LENGTH - 1)}…`
    : line;
}

/** What a tool call is about: the stated intent, else its most telling argument. */
function callLabel({ name = "tool", arguments: args = {} }: Block): string {
  const detail =
    args.i ?? args.intent ?? args.command ?? args.path ?? args.summary;
  return detail === undefined ? name : `${name}: ${oneLine(detail)}`;
}

/** Hivemind's own messages carry a card, which reads better than the markup made for the model. */
function noteText({ customType, content, details }: SessionMessage): string {
  const card = details as
    { from?: string; kind?: string; body?: string } | undefined;
  if (customType?.startsWith("hivemind:") && card?.body)
    return `${card.from} · ${card.kind}\n${card.body}`;
  return textOf(content);
}

function keyOf(message: SessionMessage): string {
  const { role, timestamp, toolCallId, customType, content } = message;
  // The saved copy of a custom message gets a timestamp of its own.
  if (role === "custom") return `custom ${customType} ${textOf(content)}`;
  return `${role} ${timestamp} ${toolCallId ?? ""}`;
}

/** The items a message starts; tool results only complete an earlier one. */
function itemsOf(message: SessionMessage): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const push = (kind: TranscriptItem["kind"], text: string) => {
    if (text) items.push({ kind, text });
  };
  switch (message.role) {
    case "user":
      push("user", textOf(message.content));
      break;
    case "assistant":
      for (const block of blocks(message.content)) {
        if (block.type === "text") push("agent", (block.text ?? "").trim());
        if (block.type === "toolCall")
          items.push({ kind: "tool", text: callLabel(block), call: block.id });
      }
      if (message.errorMessage)
        push("note", `Error: ${oneLine(message.errorMessage)}`);
      break;
    case "custom":
      if (message.display !== false) push("note", noteText(message));
      break;
    case "compactionSummary":
      push("note", "Earlier history was compacted.");
      break;
    default:
      break;
  }
  return items;
}

/**
 * A worker's conversation, put together from its session file and from the
 * messages that arrive while it runs. The two overlap, and either may be first.
 * An item that did not change stays the same object, so a view can keep what it drew for it.
 */
export class Transcript {
  #entries = new Map<string, TranscriptItem[]>();
  onChange: (() => void) | undefined;

  get items(): TranscriptItem[] {
    return [...this.#entries.values()].flat();
  }

  add(message: unknown): void {
    this.#take(message as SessionMessage);
    this.#changed();
  }

  /** Puts the saved history in front of what has arrived since. */
  load(saved: readonly unknown[]): void {
    const live = this.#entries;
    this.#entries = new Map();
    for (const message of saved as SessionMessage[]) {
      const known = live.get(keyOf(message));
      if (known) this.#entries.set(keyOf(message), known);
      else this.#take(message);
    }
    for (const [key, items] of live)
      if (!this.#entries.has(key)) this.#entries.set(key, items);
    this.#changed();
  }

  clear(): void {
    this.#entries.clear();
    this.#changed();
  }

  #take(message: SessionMessage): void {
    if (message.role === "toolResult") {
      this.#complete(message);
      return;
    }
    const items = itemsOf(message);
    const key = keyOf(message);
    if (items.length > 0 && !this.#entries.has(key))
      this.#entries.set(key, items);
  }

  #complete({ toolCallId, isError, content }: SessionMessage): void {
    // Results follow their call closely, so the search starts at the end.
    for (const items of [...this.#entries.values()].reverse()) {
      const at = items.findIndex((item) => item.call === toolCallId);
      const call = items[at];
      if (!call) continue;
      if (call.outcome) return;
      items[at] = isError
        ? {
            ...call,
            text: `${call.text} — ${oneLine(textOf(content))}`,
            outcome: "failed",
          }
        : { ...call, outcome: "ok" };
      return;
    }
  }

  #changed(): void {
    for (const key of this.#entries.keys()) {
      if (this.#entries.size <= MAX_MESSAGES) break;
      this.#entries.delete(key);
    }
    this.onChange?.();
  }
}
