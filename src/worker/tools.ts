import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { state } from "../state.ts";
import { registerHiveTool, SHARED_TOOLS } from "../tools.ts";
import type { WorkerRuntime } from "./runtime.ts";

export const WORKER_TOOLS = [
  ...SHARED_TOOLS,
  "hive_report",
  "hive_request_change",
];

function worker(): WorkerRuntime {
  if (!state.worker) throw new Error("only a fleet worker can use this tool");
  return state.worker;
}

export function registerWorkerTools(pi: ExtensionAPI): void {
  const z = pi.zod;

  registerHiveTool(
    pi,
    z.object({
      delegation: z
        .string()
        .describe("Id from the delegation, like `d-1a2b3c4d`"),
      status: z.enum(["done", "blocked", "failed"]),
      summary: z
        .string()
        .describe(
          "Changed files, how you verified them, and what is left open",
        ),
    }),
    {
      name: "hive_report",
      label: "Hive report",
      description:
        "Close a delegation and report its outcome to the orchestrator. Call it exactly once per delegation, when the work is done or cannot continue.",
      approval: "read",
      run: async ({ delegation, status, summary }) => {
        await worker().report(delegation, status, summary);
        return `Reported ${delegation} as ${status}.`;
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      target: z.string().describe("Fleet member that owns the repository"),
      change: z
        .string()
        .describe("What should change, with the exact contract you need"),
      reason: z.string().optional(),
    }),
    {
      name: "hive_request_change",
      label: "Hive request change",
      description:
        "Ask the orchestrator for a change in another repository. It decides whether and by whom it is made.",
      approval: "read",
      run: async ({ target, change, reason }) => {
        const body = reason ? `${change}\n\nReason: ${reason}` : change;
        const { thread } = await worker().requestChange(target, body);
        return `Sent to the orchestrator (thread ${thread}). Its decision arrives as a message.`;
      },
    },
  );
}
