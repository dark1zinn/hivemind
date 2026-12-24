import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ModelRequest } from "../hub/protocol.ts";
import { THINKING_LEVELS } from "../models.ts";
import { state } from "../state.ts";
import { firstLine } from "../status.ts";
import { registerHiveTool, SHARED_TOOLS } from "../tools.ts";
import type { OrchestratorRuntime } from "./runtime.ts";

export const ORCHESTRATOR_TOOLS = [
  ...SHARED_TOOLS,
  "hive_delegate",
  "hive_wake",
  "hive_sleep",
  "hive_send",
  "hive_rules",
  "hive_model",
  "hive_threads",
];

const PRESET_NOTE =
  "Presets apply the preset's default model and thinking level only.";

function orchestrator(): OrchestratorRuntime {
  if (!state.orchestrator)
    throw new Error("only the fleet orchestrator can use this tool");
  return state.orchestrator;
}

/** Fleet members a `to` argument stands for. */
function recipients(rt: OrchestratorRuntime, to: string): string[] {
  return to === "all"
    ? rt.members.map((m) => m.name)
    : [rt.requireMember(to).name];
}

export function registerOrchestratorTools(pi: ExtensionAPI): void {
  const z = pi.zod;
  const model = z
    .string()
    .describe("`provider/id`, optionally with `:thinking`")
    .optional();
  const preset = z
    .string()
    .describe("Name of a saved omp model preset")
    .optional();
  const thinking = z.enum(THINKING_LEVELS).optional();

  registerHiveTool(
    pi,
    z.object({
      to: z.string().describe("Fleet member that owns the repository"),
      task: z
        .string()
        .describe(
          "Self-contained brief: goal, files, constraints, acceptance. The worker does not see your conversation.",
        ),
      model,
      preset,
      thinking,
    }),
    {
      name: "hive_delegate",
      label: "Hive delegate",
      description: `Give a worker a task in its own repository. Starts the worker if needed and returns at once; the worker's report is delivered as the job's result. A model or preset applies to this task only. ${PRESET_NOTE}`,
      approval: "exec",
      run: async (params) => {
        const { to, task } = params;
        if (params.model && params.preset)
          throw new Error("use either model or preset");
        const wantsModel = params.model ?? params.preset ?? params.thinking;
        const request: ModelRequest | undefined = wantsModel
          ? {
              model: params.model,
              preset: params.preset,
              thinking: params.thinking,
              scope: "task",
            }
          : undefined;
        const { id, jobId } = orchestrator().delegate(to, task, request);
        const job = jobId ? ` (job ${jobId})` : "";
        return `Delegated ${id} to ${to}${job}. The report is delivered when ${to} calls hive_report — keep working; use wait on the job only when blocked.`;
      },
    },
  );

  const workers = z.array(z.string()).min(1).describe("Fleet member names");

  registerHiveTool(pi, z.object({ workers }), {
    name: "hive_wake",
    label: "Hive wake",
    description:
      "Start sleeping workers ahead of time; each continues its session. Rarely needed: delegating to or messaging a worker starts it by itself.",
    approval: "exec",
    run: async ({ workers: names }) => {
      const rt = orchestrator();
      return perWorker(rt, names, async (name) => {
        await rt.launch(name);
        return "awake";
      });
    },
  });

  registerHiveTool(
    pi,
    z.object({
      workers,
      force: z
        .boolean()
        .describe("Also stop workers that are in the middle of something")
        .optional(),
    }),
    {
      name: "hive_sleep",
      label: "Hive sleep",
      description:
        "Stop workers that have nothing left to do. A sleeping worker uses no resources and keeps its session, so it continues where it was the next time it is needed.",
      approval: "exec",
      run: async ({ workers: names, force = false }) => {
        const rt = orchestrator();
        return perWorker(rt, names, async (name) => {
          await rt.sleep(name, force);
          return "sleeping";
        });
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      to: z.string().describe("Fleet member, or `all`").optional(),
      thread: z.string().describe("Conversation to step into").optional(),
      body: z.string(),
    }),
    {
      name: "hive_send",
      label: "Hive send",
      description:
        "Send an instruction or information to workers, or step into a conversation between workers by its thread id.",
      approval: "exec",
      run: async ({ to, thread, body }) => {
        if (!to && !thread) throw new Error("either to or thread is required");
        const { env, queued } = orchestrator().send({
          kind: "tell",
          to: to ? [to] : undefined,
          thread,
          body,
        });
        const later = !queued
          ? ""
          : to === "all"
            ? " Sleeping workers receive it when they next start."
            : " Sleeping recipients are starting and receive it then.";
        return `Sent to ${env.to.join(", ")} (thread ${env.thread}).${later}`;
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      to: z
        .string()
        .describe("Fleet member, or `all` for the fleet-wide rules"),
      add: z.array(z.string()).optional(),
      remove: z
        .array(z.number().int().min(1))
        .describe("Positions in the list, from 1")
        .optional(),
      clear: z.boolean().optional(),
    }),
    {
      name: "hive_rules",
      label: "Hive rules",
      description:
        "Change the standing rules a worker, or the whole fleet, always follows. Without add, remove or clear it lists them.",
      approval: "exec",
      run: async ({ to, add = [], remove = [], clear }) => {
        const rt = orchestrator();
        const { cfg } = rt;
        if (to !== "all") rt.requireMember(to);
        const current =
          to === "all"
            ? cfg.rules
            : cfg.members.find((m) => m.name === to)?.rules;
        const kept = clear
          ? []
          : (current ?? []).filter((_, i) => !remove.includes(i + 1));
        const rules = [...kept, ...add];
        if (clear || add.length > 0 || remove.length > 0) {
          const members = cfg.members.map((m) =>
            m.name === to ? { ...m, rules } : m,
          );
          rt.updateConfig(
            to === "all" ? { ...cfg, rules } : { ...cfg, members },
          );
          rt.hub.pushRules();
        }
        const list =
          rules.map((rule, i) => `${i + 1}. ${rule}`).join("\n") || "none";
        return `Rules for ${to === "all" ? "the fleet" : to}:\n${list}`;
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      to: z.string().describe("Fleet member, or `all`"),
      model,
      preset,
      thinking,
      reset: z
        .boolean()
        .describe("Back to the repository's default model")
        .optional(),
    }),
    {
      name: "hive_model",
      label: "Hive model",
      description: `Switch the model or thinking level of running workers until they restart, or reset them to their repository's default. ${PRESET_NOTE}`,
      approval: "exec",
      run: async ({ to, ...request }) => {
        if (
          [request.model, request.preset, request.reset].filter(Boolean)
            .length > 1
        ) {
          throw new Error("use only one of model, preset and reset");
        }
        if (!Object.values(request).some(Boolean)) {
          throw new Error(
            "one of model, preset, thinking and reset is required",
          );
        }
        const rt = orchestrator();
        return (
          await switchModels(rt, to, { ...request, scope: "session" })
        ).join("\n");
      },
    },
  );

  registerHiveTool(
    pi,
    z.object({
      thread: z.string().optional(),
      limit: z.number().int().min(1).describe("Default 20").optional(),
    }),
    {
      name: "hive_threads",
      label: "Hive threads",
      description:
        "Read a fleet conversation in full, or list the recent ones.",
      approval: "read",
      run: async ({ thread, limit = 20 }) => {
        const { hub } = orchestrator();
        if (thread) {
          const envs = hub.thread(thread);
          if (!envs) throw new Error(`unknown thread ${thread}`);
          const lines = envs
            .slice(-limit)
            .map(({ ts, from, to, kind, body }) => {
              const time = new Date(ts).toTimeString().slice(0, 8);
              return `[${time}] ${from} → ${to.join(", ")} (${kind}): ${body}`;
            });
          return lines.join("\n");
        }
        const lines = hub
          .threadSummaries(limit)
          .map(({ thread: id, participants, count, first }) => {
            return `${id} ${participants.join(", ")} (${count} messages): ${firstLine(first.body)}`;
          });
        return lines.join("\n") || "No conversations yet.";
      },
    },
  );
}

/** Runs `act` for every named worker; one result line each. Fails when it worked for none. */
async function perWorker(
  rt: OrchestratorRuntime,
  names: readonly string[],
  act: (name: string) => Promise<string>,
): Promise<string> {
  const targets = [...new Set(names.flatMap((name) => recipients(rt, name)))];
  const results = await Promise.allSettled(targets.map(act));
  const lines = results.map((result, i) =>
    result.status === "fulfilled"
      ? `${targets[i]}: ${result.value}`
      : `${targets[i]}: ${(result.reason as Error).message}`,
  );
  if (results.every((result) => result.status === "rejected"))
    throw new Error(lines.join("\n"));
  return lines.join("\n");
}

/** Switches the models of one or all workers; one result line each. */
export function switchModels(
  rt: OrchestratorRuntime,
  to: string,
  request: ModelRequest,
): Promise<string[]> {
  return Promise.all(
    recipients(rt, to).map(async (name) => {
      const {
        ok,
        model = "unknown model",
        note,
        error,
      } = await rt.setModel(name, request);
      if (!ok) return `${name}: failed — ${error}`;
      return `${name}: ${model}${note ? ` (${note})` : ""}`;
    }),
  );
}
