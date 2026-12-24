import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { state } from "./state.ts";

/** Opens the workers hub, or closes it when it is open. */
export async function openHub(ctx: ExtensionContext): Promise<void> {
  const rt = state.orchestrator;
  if (!rt) {
    ctx.ui.notify(
      "hivemind: this session has no workers; link a repository with /fleet add <path>",
    );
    return;
  }
  if (ctx.mode !== "tui") {
    ctx.ui.notify("hivemind: the workers hub needs the interactive terminal");
    return;
  }
  // Loaded on use: an omp build without these UI modules only loses the hub.
  const { toggleWorkersHub } = await import("./ui/workers-hub.tsx");
  await toggleWorkersHub(ctx, rt);
}
