import type {
  RosterEntry,
  ThreadSummary,
  WorkerStatus,
} from "./hub/protocol.ts";
import type { LaunchMode, ObserveMode } from "./preferences.ts";

const PREVIEW = 100;
const MAX_THREADS = 10;

export interface GitState {
  branch: string;
  ahead: number;
  behind: number;
  dirty: number;
}

export interface DelegationState {
  id: string;
  task: string;
  startedAt: number;
  queued: boolean;
  lastActivity?: string;
}

export interface MemberState {
  name: string;
  path: string;
  exists: boolean;
  online: boolean;
  /** A start or stop under way. */
  changing?: "starting" | "stopping";
  /** The session it has, or resumes when it starts. */
  sessionId?: string;
  status?: WorkerStatus;
  git?: GitState;
  delegations: DelegationState[];
}

export interface FleetState {
  fleet: string;
  launch: LaunchMode;
  observe: ObserveMode;
  now: number;
  members: MemberState[];
  threads: ThreadSummary[];
}

/** First line of a text, cut for a one-line preview. */
export function firstLine(text: string, max = PREVIEW): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Parses `git status --porcelain=v1 --branch`. */
export function parseGitStatus(stdout: string): GitState | undefined {
  const [head = "", ...entries] = stdout.split("\n").filter(Boolean);
  if (!head.startsWith("## ")) return undefined;
  const info = head.slice(3);
  const count = (label: string) =>
    Number(new RegExp(`\\[.*${label} (\\d+)`).exec(info)?.[1] ?? 0);
  const branch = info.startsWith("HEAD (no branch)")
    ? "HEAD"
    : (info
        .replace(/^No commits yet on /, "")
        .replace(/ \[[^\]]*\]$/, "")
        .split("...", 1)[0] ?? "");
  return {
    branch,
    ahead: count("ahead"),
    behind: count("behind"),
    dirty: entries.length,
  };
}

function age(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

export type WorkerState =
  | "missing"
  | "starting"
  | "stopping"
  | "running"
  | "idle"
  | "sleeping"
  | "not started";

/** `sleeping` workers are stopped and continue their session; `not started` ones have none yet. */
export function memberState({
  exists,
  online,
  changing,
  sessionId,
  status,
}: MemberState): WorkerState {
  if (!exists) return "missing";
  if (changing) return changing;
  if (online) return status?.state ?? "idle";
  return sessionId ? "sleeping" : "not started";
}

/** Whether its omp process is up. */
export function isAwake(state: WorkerState): boolean {
  return state === "running" || state === "idle" || state === "stopping";
}

function memberLines(member: MemberState, now: number): string[] {
  const { name, path, status, git, sessionId, delegations } = member;
  const parts = [`${name} [${memberState(member)}]`];
  if (status?.model) parts.push(status.model);
  if (git) {
    parts.push(
      `git ${git.branch} ${git.dirty} dirty ↑${git.ahead} ↓${git.behind}`,
    );
  }
  parts.push(path);
  if (sessionId) parts.push(`session ${sessionId}`);
  return [
    `- ${parts.join(" · ")}`,
    ...delegations.map(({ id, task, startedAt, queued, lastActivity }) => {
      if (queued) return `  queued ${id}: ${firstLine(task)}`;
      const last = lastActivity ? ` · last: ${lastActivity}` : "";
      return `  active ${id} (${age(now - startedAt)}): ${firstLine(task)}${last}`;
    }),
  ];
}

/** The snapshot every user prompt to the orchestrator carries. */
export function fleetStatus({
  fleet,
  launch,
  observe,
  now,
  members,
  threads,
}: FleetState): string {
  const open = threads
    .slice(0, MAX_THREADS)
    .map(({ thread, participants, count, lastTs, first }) => {
      const target = first.target ? ` → ${first.target}` : "";
      return `- ${thread} ${participants.join(",")} (${count} msgs, ${age(now - lastTs)} ago): ${first.from} ${first.kind}${target}: ${firstLine(first.body)}`;
    });
  const pending = threads
    .filter((t) => t.pendingChangeRequest)
    .map((t) => t.thread);
  return [
    `<hivemind-status fleet="${fleet}" launch="${launch}" observe="${observe}">`,
    ...members.flatMap((member) => memberLines(member, now)),
    open.length > 0 ? "Open threads:" : "Open threads: none",
    ...open,
    `Pending change requests: ${pending.join(", ") || "none"}`,
    "</hivemind-status>",
  ].join("\n");
}

/** What a worker knows about the fleet. */
export function rosterText(roster: readonly RosterEntry[]): string {
  return roster
    .map(({ name, role, path, online, status }) => {
      const state = online ? (status?.state ?? "online") : "sleeping";
      const model = status?.model ? ` · ${status.model}` : "";
      return `- ${name} (${role}) [${state}]${model} · ${path}`;
    })
    .join("\n");
}
