import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Envelope } from "../hub/protocol.ts";

const COLLAPSED_ROWS = 3;

/** `details` of every hivemind transcript message: what its card shows instead of the model's XML. */
export interface Card {
  from: string;
  to: string;
  kind: string;
  /** Thread or delegation id. */
  ref: string;
  body: string;
}

export const MESSAGE_TYPES = {
  message: "hivemind:message",
  observed: "hivemind:observed",
  delegation: "hivemind:delegation",
  result: "hivemind:result",
  rules: "hivemind:rules",
} as const;

export function envelopeCard({
  from,
  to,
  kind,
  target,
  thread,
  body,
}: Envelope): Card {
  const label = target ? `${kind} for ${target}` : kind;
  return { from, to: to.join(", "), kind: label, ref: thread, body };
}

function kindColor(kind: string): string {
  if (kind.startsWith("change_request")) return "warning";
  return kind.startsWith("report") ? "success" : "muted";
}

export function registerRenderers(pi: ExtensionAPI): void {
  for (const customType of Object.values(MESSAGE_TYPES)) {
    pi.registerMessageRenderer<Card>(
      customType,
      ({ details }, { expanded }, theme) => {
        if (!details) return undefined;
        const { from, to, kind, ref, body } = details;
        const dim = (text: string) => theme.fg("dim", text);
        return {
          render(width) {
            const header = [
              `${from} → ${to}`,
              theme.fg(kindColor(kind), kind),
              dim(ref),
            ].join(dim(" · "));
            const rows = Bun.wrapAnsi(
              Bun.stripANSI(body).trim(),
              Math.max(1, width - 2),
              {
                hard: true,
              },
            ).split("\n");
            const shown = expanded ? rows : rows.slice(0, COLLAPSED_ROWS);
            const hidden = rows.length - shown.length;
            return [
              `${theme.fg("accent", "⬡")} ${header}`,
              ...shown.map((row) => `  ${row}`),
              ...(hidden > 0 ? [dim(`  … +${hidden} lines`)] : []),
            ];
          },
        };
      },
    );
  }
}
