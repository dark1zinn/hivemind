import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { OrchestratorRuntime } from "./orchestrator/runtime.ts";
import type { Policy } from "./paths.ts";
import type { Badge } from "./ui/badge.ts";
import type { WorkerRuntime } from "./worker/runtime.ts";

/**
 * What this process is in a fleet. One per process: subagent sessions load the
 * extension again and must fall under the same write policy.
 */
export interface HiveState {
  policy?: Policy;
  /** Unset with a policy present: a session that only observes the write policy. */
  orchestrator?: OrchestratorRuntime;
  worker?: WorkerRuntime;
  /** Context of the main session, for work that outlives one event or command. */
  session?: ExtensionContext;
  /** Resolves to `undefined` where the status bar cannot take a badge. */
  badge?: Promise<Badge | undefined>;
  /** Closes the workers hub; set while it is open. */
  closeHub?: () => void;
}

const store = globalThis as { [key: symbol]: unknown };
const slot = Symbol.for("omp-hivemind.state");
store[slot] ??= {};

export const state = store[slot] as HiveState;

/** The fleet operations both roles offer to their model. */
export interface FleetMember {
  ask(
    to: string,
    question: string,
  ): Promise<{ thread: string; queued: boolean }>;
  reply(thread: string, body: string): Promise<{ queued: boolean }>;
  describeFleet(): Promise<string>;
}

export function fleetMember(): FleetMember {
  const member = state.orchestrator ?? state.worker;
  if (!member) throw new Error("this session is not part of a hivemind fleet");
  return member;
}
