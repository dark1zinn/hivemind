import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ObserveMode } from "../config.ts";
import type { LaunchKind } from "../hub/protocol.ts";
import { firstLine } from "../status.ts";

const MAX_LINES = 10;

export interface WidgetMember {
  name: string;
  launch: LaunchKind;
  /** `running`, `idle`, `starting`, `offline` or `missing`. */
  state: string;
  model?: string;
  activity?: string;
  delegation?: string;
}

const MARKS: Record<string, [color: string, mark: string]> = {
  running: ["success", "●"],
  idle: ["accent", "○"],
  starting: ["warning", "◌"],
};

export function widgetLines(
  theme: Pick<ExtensionContext["ui"]["theme"], "fg">,
  fleet: string,
  observe: ObserveMode,
  members: readonly WidgetMember[],
): string[] {
  const online = members.filter(
    (m) => m.state === "running" || m.state === "idle",
  ).length;
  const width = Math.max(0, ...members.map((m) => m.name.length));
  const summary = ` · ${fleet} · ${online}/${members.length} online · observe: ${observe}`;
  const lines = [
    `${theme.fg("accent", "⬡ hivemind")}${theme.fg("muted", summary)}`,
  ];

  const room = MAX_LINES - 1;
  const shown = members.length > room ? members.slice(0, room - 1) : members;
  for (const { name, launch, state, model, activity, delegation } of shown) {
    const [color, mark] = MARKS[state] ?? ["error", "✕"];
    const doing = [activity && firstLine(activity, 50), delegation]
      .filter(Boolean)
      .join(" ");
    const info = [launch === "inline" ? "inline" : "term", state, model]
      .filter(Boolean)
      .join(" ");
    lines.push(
      `  ${theme.fg(color, mark)} ${name.padEnd(width)} ${theme.fg("muted", info)}${doing ? ` ▸ ${doing}` : ""}`,
    );
  }
  if (shown.length < members.length) {
    lines.push(theme.fg("dim", `  +${members.length - shown.length} more`));
  }
  return lines;
}
