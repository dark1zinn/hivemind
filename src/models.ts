import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ModelAck, ModelRequest } from "./hub/protocol.ts";

type ThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
] as const;

export type ModelOutcome = Pick<ModelAck, "ok" | "model" | "note" | "error">;

/** Model and thinking level to go back to after a delegation with its own model. */
export interface SavedModel {
  model: ExtensionContext["model"];
  thinking: ThinkingLevel | undefined;
}

function thinkingLevel(value: unknown): ThinkingLevel | undefined {
  return THINKING_LEVELS.find((level) => level === value) as
    ThinkingLevel | undefined;
}

// The host serves these two modules itself. They are imported on use, so that an omp build
// without one loses model switching instead of failing to load the plugin and its write guard.
const hostSettings = () => import("@oh-my-pi/pi-coding-agent/config/registry");
const hostPresets = () =>
  import("@oh-my-pi/pi-coding-agent/config/model-presets");

/** Splits `provider/id:high` into its model spec and thinking level. */
function splitThinking(spec: string): { spec: string; thinking?: string } {
  const cut = spec.lastIndexOf(":");
  const suffix = spec.slice(cut + 1);
  return cut > 0 && (suffix === "auto" || thinkingLevel(suffix))
    ? { spec: spec.slice(0, cut), thinking: suffix }
    : { spec };
}

export function modelLabel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): string | undefined {
  if (!ctx.model) return undefined;
  const label = `${ctx.model.provider}/${ctx.model.id}`;
  const thinking = pi.getThinkingLevel();
  return thinking ? `${label} · ${thinking}` : label;
}

/** The repository's configured default model, which a preset or `/model` may have replaced. */
async function repoDefault(
  pi: ExtensionAPI,
): Promise<{ spec: string; thinking?: string }> {
  const { lookup } = await hostSettings();
  const read = (id: string) => lookup(id)?.get(pi.pi.settings);
  const roles = read("modelRoles") as Record<string, unknown> | undefined;
  const role =
    typeof roles?.default === "string"
      ? splitThinking(roles.default)
      : undefined;
  const level = read("defaultThinkingLevel");
  return {
    spec: "@default",
    thinking: role?.thinking ?? (typeof level === "string" ? level : undefined),
  };
}

async function presetModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
): Promise<{ spec: string; thinking?: string }> {
  const { getModelPreset } = await hostPresets().catch((err: unknown) => {
    throw new Error("model presets unavailable in this omp build", {
      cause: err,
    });
  });
  const found = getModelPreset(pi.pi.settings, name);
  if (found.kind === "missing")
    throw new Error(`preset ${name} not found in ${ctx.cwd}`);
  if (found.kind === "invalid") throw new Error(found.reason);
  const spec = found.preset.modelRoles.default;
  if (!spec) throw new Error(`preset ${name} has no default model`);
  const { defaultThinkingLevel } = found.preset;
  return { thinking: defaultThinkingLevel, ...splitThinking(spec) };
}

/** Names of the presets this session's settings define. */
export async function presetNames(pi: ExtensionAPI): Promise<string[]> {
  const { getModelPresetNames } = await hostPresets();
  return getModelPresetNames(pi.pi.settings);
}

/** Switches this session's model and thinking level. Nothing is written to settings. */
export async function applyModelRequest(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  request: ModelRequest,
): Promise<ModelOutcome> {
  try {
    let wanted: { spec?: string; thinking?: string } = {};
    if (request.reset) wanted = await repoDefault(pi);
    else if (request.preset)
      wanted = await presetModel(pi, ctx, request.preset);
    else if (request.model) wanted = splitThinking(request.model);

    if (wanted.spec) {
      const model = ctx.models.resolve(wanted.spec);
      if (!model) throw new Error(`unknown model ${wanted.spec}`);
      if (!(await pi.setModel(model))) {
        throw new Error(`no API key for ${model.provider}/${model.id}`);
      }
    }
    const asked = request.thinking ?? wanted.thinking;
    const level = thinkingLevel(asked);
    if (level) pi.setThinkingLevel(level);
    const outcome: ModelOutcome = { ok: true, model: modelLabel(pi, ctx) };
    if (asked && !level) {
      outcome.note = `thinking "${asked}" kept as ${pi.getThinkingLevel() ?? "default"}`;
    }
    return outcome;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function saveModel(pi: ExtensionAPI, ctx: ExtensionContext): SavedModel {
  return { model: ctx.model, thinking: pi.getThinkingLevel() };
}

export async function restoreModel(
  pi: ExtensionAPI,
  saved: SavedModel,
): Promise<void> {
  if (saved.model) await pi.setModel(saved.model);
  if (saved.thinking) pi.setThinkingLevel(saved.thinking);
}
