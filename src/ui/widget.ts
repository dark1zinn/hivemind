import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { LaunchKind } from "../hub/protocol.ts";
import type { ListView, ObserveMode } from "../preferences.ts";
import { firstLine, isAwake, type WorkerState } from "../status.ts";

const MAX_LINES = 10;

export type RowTheme = Pick<ExtensionContext["ui"]["theme"], "fg">;

export interface WorkerView {
  name: string;
  path: string;
  launch: LaunchKind;
  state: WorkerState;
  /** One of its dialogs waits for the user. */
  needsAnswer: boolean;
  model?: string;
  activity?: string;
  delegation?: string;
  task?: string;
}

export interface FleetView {
  fleet: string;
  observe: ObserveMode;
  workers: readonly WorkerView[];
}

export const STATE_LOOK = {
  running: { mark: "●", style: "success" },
  idle: { mark: "○", style: "accent" },
  starting: { mark: "◌", style: "warning" },
  stopping: { mark: "◌", style: "warning" },
  sleeping: { mark: "☾", style: "dim" },
  "not started": { mark: "·", style: "dim" },
  missing: { mark: "✕", style: "error" },
} as const satisfies Record<WorkerState, { mark: string; style: string }>;

function stateMark(theme: RowTheme, worker: WorkerView): string {
  if (worker.needsAnswer) return theme.fg("warning", "?");
  const { mark, style } = STATE_LOOK[worker.state];
  return theme.fg(style, mark);
}

export function awakeCount(workers: readonly WorkerView[]): string {
  const awake = workers.filter((w) => isAwake(w.state)).length;
  return `${awake}/${workers.length} awake`;
}

function row(theme: RowTheme, worker: WorkerView, width: number): string {
  const { name, launch, state, needsAnswer, model, activity, delegation } =
    worker;
  const doing = needsAnswer
    ? theme.fg("warning", "needs your answer")
    : [activity && firstLine(activity, 50), delegation]
        .filter(Boolean)
        .join(" ");
  const info = [isAwake(state) && launch === "terminal" && "term", state, model]
    .filter(Boolean)
    .join(" ");
  const label = isAwake(state) ? name : theme.fg("dim", name);
  const pad = " ".repeat(width - name.length);
  return `  ${stateMark(theme, worker)} ${label}${pad} ${theme.fg("muted", info)}${doing ? ` ▸ ${doing}` : ""}`;
}

function fullLines(theme: RowTheme, view: FleetView): string[] {
  const { fleet, observe, workers } = view;
  const summary = ` · ${fleet} · ${awakeCount(workers)} · observe: ${observe}`;
  const room = MAX_LINES - 1;
  const shown = workers.length > room ? workers.slice(0, room - 1) : workers;
  const width = Math.max(0, ...shown.map((w) => w.name.length));
  const hidden = workers.length - shown.length;
  return [
    `${theme.fg("accent", "⬡ hivemind")}${theme.fg("muted", summary)}`,
    ...shown.map((worker) => row(theme, worker, width)),
    ...(hidden > 0 ? [theme.fg("dim", `  +${hidden} more`)] : []),
  ];
}

/** One line: who is awake, and how many are not. */
function compactLine(theme: RowTheme, { workers }: FleetView): string {
  const resting = workers.filter(
    (w) => w.state === "sleeping" || w.state === "not started",
  ).length;
  const active = workers
    .filter((w) => w.state !== "sleeping" && w.state !== "not started")
    .map((worker) => `${stateMark(theme, worker)} ${worker.name}`);
  const parts = [
    ...(active.length > 0 ? [active.join("  ")] : []),
    ...(resting > 0 ? [theme.fg("dim", `${resting} sleeping`)] : []),
  ];
  return `${theme.fg("accent", "⬡")} ${parts.join(theme.fg("dim", " · "))}`;
}

/** The worker list above the input; empty when there is nothing to show. */
export function widgetLines(
  theme: RowTheme,
  list: ListView,
  view: FleetView,
): string[] {
  if (list === "hidden" || view.workers.length === 0) return [];
  return list === "compact"
    ? [compactLine(theme, view)]
    : fullLines(theme, view);
}
