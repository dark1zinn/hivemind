import type { ExtensionAPI, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { fleetMember } from "./state.ts";

/** Offered to orchestrator and workers alike. */
export const SHARED_TOOLS = ["hive_roster", "hive_ask", "hive_reply"];

interface HiveTool<Params> extends Pick<
  ToolDefinition,
  "name" | "label" | "description"
> {
  approval: "read" | "exec";
  /** Returns what the model reads; throws to fail the call. */
  run(params: Params): Promise<string>;
}

/**
 * Registers a tool that stays off until the session has a role in a fleet.
 * `parameters` is a `pi.zod` schema, and an argument of its own because
 * TypeScript cannot infer `run` from a schema written inside the same literal.
 */
export function registerHiveTool<Schema extends { readonly _output: unknown }>(
  pi: ExtensionAPI,
  parameters: Schema,
  { run, ...tool }: HiveTool<Schema["_output"]>,
): void {
  pi.registerTool({
    ...tool,
    // The host takes `pi.zod` schemas, but its published `TSchema` does not list them.
    parameters: parameters as unknown as ToolDefinition["parameters"],
    loadMode: "essential",
    defaultInactive: true,
    execute: async (_id, params) => ({
      content: [{ type: "text", text: await run(params) }],
    }),
  });
}

export function registerSharedTools(pi: ExtensionAPI): void {
  const z = pi.zod;

  registerHiveTool(pi, z.object({}), {
    name: "hive_roster",
    label: "Hive roster",
    description:
      "Show the fleet: every member's repository, state, model and work in progress, plus open conversations.",
    approval: "read",
    run: () => fleetMember().describeFleet(),
  });

  registerHiveTool(
    pi,
    z.object({
      to: z.string().describe("Fleet member name, or `orchestrator`"),
      question: z
        .string()
        .describe("Self-contained: the other session does not see yours"),
    }),
    {
      name: "hive_ask",
      label: "Hive ask",
      description:
        "Ask another fleet member a question about its repository or current work. The answer arrives later as a message. Never use it to request changes.",
      approval: "read",
      run: async ({ to, question }) => {
        const { thread, queued } = await fleetMember().ask(to, question);
        const when = queued
          ? `${to} is offline and gets the question once it starts. `
          : "";
        return `Asked ${to} (thread ${thread}). ${when}The answer arrives as a message; continue meanwhile.`;
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      thread: z
        .string()
        .describe("Thread id from the message, like `t-1a2b3c4d`"),
      body: z.string(),
    }),
    {
      name: "hive_reply",
      label: "Hive reply",
      description:
        "Answer in a fleet conversation. Every other participant receives it.",
      approval: "read",
      run: async ({ thread, body }) => {
        await fleetMember().reply(thread, body);
        return `Replied in thread ${thread}.`;
      },
    },
  );
}
