import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type FleetConfig,
  loadConfig,
  policyForOrchestrator,
  policyForWorker,
} from "./config.ts";
import { hiveEnv } from "./env.ts";
import { OrchestratorRuntime } from "./orchestrator/runtime.ts";
import { ORCHESTRATOR_TOOLS } from "./orchestrator/tools.ts";
import { state } from "./state.ts";
import { WorkerRuntime } from "./worker/runtime.ts";
import { WORKER_TOOLS } from "./worker/tools.ts";

let sessionId: string | undefined;

async function activate(
  pi: ExtensionAPI,
  tools: readonly string[],
): Promise<void> {
  await pi.setActiveTools([...new Set([...pi.getActiveTools(), ...tools])]);
}

/**
 * Makes this session the orchestrator of the fleet in `root`. False when
 * another live session already is; this one then only keeps the write policy.
 */
export async function becomeOrchestrator(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  root: string,
  cfg: FleetConfig,
): Promise<boolean> {
  state.policy = policyForOrchestrator(root, cfg);
  const runtime = new OrchestratorRuntime(pi, ctx, root, cfg);
  if (!(await runtime.start())) {
    ctx.ui.notify(
      "hivemind: another omp session already orchestrates this fleet; this session stays passive (writes to worker repos remain blocked).",
      "warning",
    );
    return false;
  }
  state.orchestrator = runtime;
  await activate(pi, ORCHESTRATOR_TOOLS);
  return true;
}

async function startRole(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<void> {
  const root = fs.realpathSync(ctx.cwd);
  const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
  if (!hiveEnv) {
    const cfg = loadConfig(root);
    if (!cfg) return;
    if (interactive) await becomeOrchestrator(pi, ctx, root, cfg);
    else state.policy = policyForOrchestrator(root, cfg);
    return;
  }
  const cfg = loadConfig(hiveEnv.root);
  const policy = cfg && policyForWorker(hiveEnv, cfg);
  if (!policy) {
    throw new Error(
      `hivemind: worker ${hiveEnv.name} is not in ${hiveEnv.root}/.omp/hivemind.json`,
    );
  }
  state.policy = policy;
  if (!interactive) return;
  state.worker = new WorkerRuntime(pi, ctx, hiveEnv);
  state.worker.start();
  await activate(pi, WORKER_TOOLS);
}

/** Runs when a main session starts and whenever the user moves to another one. */
export async function bindSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<void> {
  state.session = ctx;
  const previous = sessionId;
  sessionId = ctx.sessionManager.getSessionId();
  try {
    if (state.orchestrator) {
      await state.orchestrator.attach(pi, ctx, previous !== sessionId);
      await activate(pi, ORCHESTRATOR_TOOLS);
    } else if (state.worker) {
      state.worker.attach(pi, ctx);
      await activate(pi, WORKER_TOOLS);
    } else {
      await startRole(pi, ctx);
    }
  } catch (err) {
    ctx.ui.notify((err as Error).message, "error");
  }
}
