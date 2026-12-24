import type { ObserveMode } from "../preferences.ts";
import {
  type Draft,
  type Envelope,
  type EnvelopeKind,
  newId,
} from "./protocol.ts";

export interface RouteContext {
  orchestrator: string;
  members: ReadonlySet<string>;
  threads: ReadonlyMap<string, { participants: ReadonlySet<string> }>;
  observe: ObserveMode;
}

export type Routed =
  | { ok: false; error: string }
  | {
      ok: true;
      /** `env.to` holds the resolved recipients. */
      env: Envelope;
      /** Set when the orchestrator is not a recipient and must see a copy. */
      observe?: { wake: boolean };
    };

const WORKER_KINDS: readonly EnvelopeKind[] = [
  "ask",
  "reply",
  "change_request",
  "report",
];

/**
 * Decides who receives a message. Workers may question each other, but change
 * requests and reports go to the orchestrator alone, and only it can instruct.
 */
export function route(draft: Draft, sender: string, ctx: RouteContext): Routed {
  const fromWorker = sender !== ctx.orchestrator;
  const known = (name: string) =>
    name === ctx.orchestrator || ctx.members.has(name);
  const fail = (error: string): Routed => ({ ok: false, error });

  if (fromWorker && !WORKER_KINDS.includes(draft.kind)) {
    return fail(`only the orchestrator can ${draft.kind}`);
  }

  const thread =
    draft.thread === undefined ? undefined : ctx.threads.get(draft.thread);
  if (draft.thread !== undefined && !thread)
    return fail(`unknown thread ${draft.thread}`);

  const recipients = new Set<string>();
  if (draft.kind === "change_request" || draft.kind === "report") {
    if (draft.kind === "change_request") {
      const target =
        draft.target === "orchestrator" ? ctx.orchestrator : draft.target;
      if (!target || !known(target))
        return fail(`unknown fleet member ${draft.target ?? ""}`);
      if (target === sender)
        return fail("this is your own repository; change it yourself");
      draft = { ...draft, target };
    }
    recipients.add(ctx.orchestrator);
  } else if (draft.to?.length) {
    for (const name of draft.to) {
      if (name === "all" && !fromWorker)
        for (const member of ctx.members) recipients.add(member);
      else if (name === "orchestrator") recipients.add(ctx.orchestrator);
      else if (known(name)) recipients.add(name);
      else return fail(`unknown fleet member ${name}`);
    }
  } else {
    if (!thread) return fail("a recipient or a thread is required");
    if (fromWorker && !thread.participants.has(sender)) {
      return fail(`you are not part of thread ${draft.thread}`);
    }
    // Members can leave the fleet while a thread is open.
    for (const name of thread.participants)
      if (known(name)) recipients.add(name);
  }
  recipients.delete(sender);
  if (recipients.size === 0) return fail("there is no one to deliver this to");

  const env: Envelope = {
    ...draft,
    id: newId("m-"),
    thread: draft.thread ?? newId("t-"),
    from: sender,
    to: [...recipients],
    ts: Date.now(),
  };
  if (!fromWorker && thread && !thread.participants.has(sender))
    env.intervention = true;
  return fromWorker && !recipients.has(ctx.orchestrator)
    ? { ok: true, env, observe: { wake: ctx.observe === "wake" } }
    : { ok: true, env };
}
