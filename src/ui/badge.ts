import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Painter } from "@oh-my-pi/pi-tui/term/paint";
import { state } from "../state.ts";

const STATUS_KEY = "hivemind";
/** The bar under the composer, and the one in the top border of the composer shapes that have it there. */
const BAR_ROLES = ["omp.status", "omp.status.top"];
/** In a narrow terminal the badge goes before the segments of the left group. */
const PRIORITY = 4.5;

/** Shows a text in the status bar; empty hides it. */
export type Badge = (text: string) => void;

/**
 * omp's status bar has a fixed set of segments, and what plugins report goes on a line of its own
 * below it. So the badge is added while the bar is painted: first in its right group, which puts it
 * to the left of the subagents badge. The user's own segments stay as they are.
 */
async function installBadge(): Promise<Badge | undefined> {
  const { jsx, nativeRendering, signal } = await import("@oh-my-pi/pi-tui");
  const { defineRolePainter, painterFor } =
    await import("@oh-my-pi/pi-tui/term/paint");
  // A native terminal draws the bar itself.
  if (nativeRendering()) return undefined;

  const text = signal("");
  const segment = jsx("seg", {
    role: "omp.status.hivemind",
    side: "right",
    priority: PRIORITY,
    term: () => ({
      pieces: [{ t: `⬡ ${text()}`, s: "statusLineSubagents" }],
    }),
  } as never) as UiNode;

  const withBadge =
    (paint: Painter): Painter =>
    (bar, cx) => {
      if (!text()) return paint(bar, cx);
      const props = () => {
        const own = bar.props() as { term?: { segs?: readonly UiNode[] } };
        const segs = own.term?.segs ?? bar.children();
        return { ...own, term: { ...own.term, segs: [segment, ...segs] } };
      };
      // The painters read nothing else of the bar.
      const extended = {
        kind: bar.kind,
        children: () => bar.children(),
        props,
      };
      return paint(extended as unknown as UiNode, cx);
    };

  const bars = BAR_ROLES.map((role) => {
    const probe = { kind: "status", props: () => ({ role }) };
    return { role, paint: painterFor(probe as unknown as UiNode) };
  });
  for (const { role, paint } of bars)
    if (paint) defineRolePainter("status", role, withBadge(paint));
  return (value) => text.set(value);
}

/** Shows how many workers are awake; `count` is empty to hide it. */
export function showBadge(ctx: ExtensionContext, count: string): void {
  if (ctx.mode !== "tui") return;
  // Kept across plugin reloads: painting through two wrappers would show it twice.
  state.badge ??= installBadge().catch(() => undefined);
  void state.badge.then((badge) => {
    if (badge) badge(count);
    else ctx.ui.setStatus(STATUS_KEY, count ? `⬡ ${count}` : undefined);
  });
}
