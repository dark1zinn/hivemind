import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  DEFAULT_LINK_DIR,
  defaultConfig,
  type FleetConfig,
  GIT_MODES,
  type GitMode,
  loadConfig,
  normalizeLinkDir,
  saveConfig,
} from "./config.ts";
import { hiveEnv } from "./env.ts";
import { splitShell } from "./guard/shell.ts";
import type { ModelRequest } from "./hub/protocol.ts";
import {
  addMember,
  ensureGitIgnores,
  moveLinkDir,
  removeMember,
} from "./links.ts";
import { presetNames, THINKING_LEVELS } from "./models.ts";
import { openHub } from "./open-hub.ts";
import type { OrchestratorRuntime } from "./orchestrator/runtime.ts";
import { switchModels } from "./orchestrator/tools.ts";
import {
  DEFAULT_PREFERENCES,
  type FleetPreferences,
  LAUNCH_MODES,
  LIST_VIEWS,
  OBSERVE_MODES,
  savePreference,
} from "./preferences.ts";
import { becomeOrchestrator } from "./session.ts";
import { state } from "./state.ts";

const KEEP = "keep";
/** Drops the fleet's own choice, so that the plugin settings decide again. */
const DEFAULT = "default";

const GIT_CHOICES: { mode: GitMode; label: string; description: string }[] = [
  {
    mode: "exclude",
    label: "Local only (.git/info/exclude)",
    description: "Nothing tracked changes",
  },
  {
    mode: "gitignore",
    label: "Ignore in .gitignore",
    description: "Shared ignore rule",
  },
  {
    mode: "track",
    label: "Track in git",
    description:
      "Commit .omp/hivemind.json and the relative symlinks so collaborators get the fleet",
  },
];

const SUBCOMMANDS: Record<string, string> = {
  add: "Link a repository: add <path> [name]",
  remove: "Unlink a repository",
  hub: "Open the workers hub (Alt+H)",
  up: "Start workers: up [--fresh] [--preset <name>] [names…]",
  down: "Stop workers; they continue their session next time",
  status: "Show every worker",
  focus: "Go to a worker's terminal window",
  model:
    "Switch a worker's model: model <name|all> [<spec>|preset:<name>|default] [thinking]",
  dir: "Move the symlink directory",
  list: "Worker list above the input: full, compact or hidden",
  observe:
    "How worker conversations reach this fleet's orchestrator: wake, silent or default",
  launch: "Where this fleet's workers run: inline, terminal or default",
  git: "Git handling of config and symlinks: exclude, gitignore or track",
};

interface Invocation {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  args: string[];
}

function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
): T {
  const match = allowed.find((option) => option === value);
  if (!match)
    throw new Error(`hivemind: expected one of ${allowed.join(", ")}`);
  return match;
}

/** The running orchestrator; starts it when the fleet exists but nobody serves it. */
async function requireRuntime({
  pi,
  ctx,
}: Invocation): Promise<OrchestratorRuntime> {
  if (state.orchestrator) return state.orchestrator;
  const root = fs.realpathSync(ctx.cwd);
  const cfg = loadConfig(root);
  if (!cfg)
    throw new Error(
      "hivemind: no fleet here yet; link a repository with /fleet add <path>",
    );
  if (!(await becomeOrchestrator(pi, ctx, root, cfg)) || !state.orchestrator) {
    throw new Error(
      "hivemind: manage this fleet from the session that orchestrates it",
    );
  }
  return state.orchestrator;
}

/** Asks the questions of a fleet's first `add`. */
async function initialConfig({ ctx }: Invocation): Promise<FleetConfig> {
  const cfg = defaultConfig();
  if (!ctx.hasUI) return cfg;
  const dir = await ctx.ui.input(
    `Symlink directory inside this repo (empty: ${DEFAULT_LINK_DIR})`,
    DEFAULT_LINK_DIR,
  );
  if (dir?.trim()) cfg.linkDir = normalizeLinkDir(dir);
  const choice = await ctx.ui.select(
    "Git handling for the fleet config and symlinks",
    GIT_CHOICES.map(({ label, description }) => ({ label, description })),
  );
  cfg.git = GIT_CHOICES.find(({ label }) => label === choice)?.mode ?? cfg.git;
  return cfg;
}

async function add(call: Invocation): Promise<void> {
  const { pi, ctx } = call;
  const [given, name] = call.args;
  const path =
    given ?? (await ctx.ui.input("Repository to link", "../api"))?.trim();
  if (!path) return;
  const root = fs.realpathSync(ctx.cwd);
  const existing = loadConfig(root);
  const runtime = existing ? await requireRuntime(call) : undefined;
  const cfg = addMember(
    root,
    runtime?.cfg ?? (await initialConfig(call)),
    path,
    name,
  );
  const { git } = ensureGitIgnores(root, cfg);
  if (runtime) {
    runtime.updateConfig(cfg);
  } else {
    saveConfig(root, cfg);
    await becomeOrchestrator(pi, ctx, root, cfg);
  }
  const member = cfg.members.at(-1);
  if (!member) return;
  const note = git
    ? ` (git: ${cfg.git})`
    : " (not a git repo: git handling skipped)";
  ctx.ui.notify(
    `Linked ${member.name} → ${member.path} at ${cfg.linkDir}/${member.name}${note}`,
  );
}

/** The named member, or the one the user picks. */
async function pickMember(
  call: Invocation,
  rt: OrchestratorRuntime,
): Promise<string | undefined> {
  const [name] = call.args;
  if (name) return rt.requireMember(name).name;
  return call.ctx.ui.select(
    "Fleet member",
    rt.members.map((m) => m.name),
  );
}

async function remove(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const name = await pickMember(call, rt);
  if (!name) return;
  const question =
    "Stops its worker and removes the symlink. The repository itself is not touched.";
  if (
    call.ctx.hasUI &&
    !(await call.ctx.ui.confirm(`Remove ${name} from the fleet?`, question))
  ) {
    return;
  }
  await rt.stopWorker(name);
  rt.updateConfig(removeMember(rt.root, rt.cfg, name));
  rt.forgetSession(name);
  call.ctx.ui.notify(`Removed ${name}`);
}

async function up(call: Invocation): Promise<void> {
  const { pi, ctx } = call;
  const rt = await requireRuntime(call);
  const names: string[] = [];
  let fresh = false;
  let preset: string | undefined;
  const args = [...call.args];
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    if (arg === "--fresh") fresh = true;
    else if (arg === "--preset") preset = args.shift() ?? "";
    else names.push(rt.requireMember(arg).name);
  }
  if (preset !== undefined) {
    const known = await presetNames(pi);
    if (!known.includes(preset)) {
      throw new Error(
        `hivemind: unknown preset "${preset}"; presets: ${known.join(", ") || "none"}`,
      );
    }
    if (!fresh) {
      ctx.ui.notify(
        "A resumed session keeps its saved model; add --fresh to start on the preset.",
      );
    }
  }
  const wanted = names.length > 0 ? names : rt.members.map((m) => m.name);
  const targets = wanted.filter((name) => !rt.hub.memberInfo(name).online);
  if (targets.length === 0) {
    ctx.ui.notify("Every worker is already running.");
    return;
  }
  for (const name of targets) {
    if (fresh) rt.forgetSession(name);
    // Not awaited: a worker may take a while, and the user can keep working. The widget shows progress.
    rt.launch(name, { preset }).catch((err: Error) =>
      ctx.ui.notify(err.message, "error"),
    );
  }
  ctx.ui.notify(`Starting ${targets.join(", ")} (${rt.preferences.launch})`);
}

async function down(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const names =
    call.args.length > 0 ? call.args : rt.members.map((m) => m.name);
  const targets = names.map((name) => rt.requireMember(name).name);
  await Promise.all(targets.map((name) => rt.stopWorker(name)));
  call.ctx.ui.notify(`Stopped ${targets.join(", ")}`);
}

async function status(call: Invocation): Promise<void> {
  if (state.worker) {
    call.ctx.ui.notify(await state.worker.describeFleet());
    return;
  }
  const rt = await requireRuntime(call);
  call.ctx.ui.notify(
    rt.statusLines().join("\n") || "The fleet has no members yet.",
  );
}

async function focus(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const name = await pickMember(call, rt);
  if (name) await rt.focusTerminal(name);
}

async function hub(call: Invocation): Promise<void> {
  await requireRuntime(call);
  await openHub(call.ctx);
}

async function pickModel({ pi, ctx }: Invocation): Promise<string | undefined> {
  const kind = await ctx.ui.select("Model", [
    "Repo default",
    "Pick model…",
    "Preset…",
  ]);
  if (kind === "Repo default") return "default";
  if (kind === "Pick model…") {
    const models = ctx.models.list().map((m) => `${m.provider}/${m.id}`);
    return ctx.ui.select("Model", models);
  }
  if (kind !== "Preset…") return undefined;
  const preset = await ctx.ui.select("Preset", await presetNames(pi));
  return preset && `preset:${preset}`;
}

async function model(call: Invocation): Promise<void> {
  const { ctx } = call;
  const rt = await requireRuntime(call);
  let [name, spec, thinking] = call.args;
  name ??= await ctx.ui.select("Fleet member", [
    "all",
    ...rt.members.map((m) => m.name),
  ]);
  if (!name) return;
  if (!spec) {
    spec = await pickModel(call);
    if (!spec) return;
    thinking = await ctx.ui.select("Thinking level", [
      KEEP,
      ...THINKING_LEVELS,
    ]);
  }
  const request: ModelRequest = { scope: "session" };
  if (spec === "default") request.reset = true;
  else if (spec.startsWith("preset:"))
    request.preset = spec.slice("preset:".length);
  else request.model = spec;
  if (thinking && thinking !== KEEP)
    request.thinking = oneOf(thinking, THINKING_LEVELS);
  ctx.ui.notify((await switchModels(rt, name, request)).join("\n"));
}

/** Saves a changed setting and moves the git lines along with it. */
function reconfigure(rt: OrchestratorRuntime, cfg: FleetConfig): void {
  ensureGitIgnores(rt.root, cfg, rt.cfg);
  rt.updateConfig(cfg);
}

async function dir(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const target =
    call.args[0] ??
    (await call.ctx.ui.input("Symlink directory", rt.cfg.linkDir));
  if (!target?.trim()) return;
  reconfigure(rt, moveLinkDir(rt.root, rt.cfg, target));
  call.ctx.ui.notify(`Symlinks are in ${rt.cfg.linkDir}/`);
}

/** The setting's new value: the argument, or the user's pick. */
async function pickSetting<T extends string>(
  { ctx, args }: Invocation,
  title: string,
  values: readonly T[],
): Promise<T | undefined> {
  const value = args[0] ?? (await ctx.ui.select(title, [...values]));
  return value === undefined ? undefined : oneOf(value, values);
}

/** Lets this fleet differ from the plugin settings, or follow them again. */
function override<Key extends keyof FleetPreferences>(
  rt: OrchestratorRuntime,
  key: Key,
  value: FleetPreferences[Key] | typeof DEFAULT,
): void {
  const { [key]: _, ...overrides } = rt.cfg.overrides;
  rt.updateConfig({
    ...rt.cfg,
    overrides: value === DEFAULT ? overrides : { ...overrides, [key]: value },
  });
}

async function observe(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const values = [...OBSERVE_MODES, DEFAULT] as const;
  const value = await pickSetting(call, "Worker conversations", values);
  if (!value) return;
  override(rt, "observe", value);
  call.ctx.ui.notify(
    `Worker conversations in this fleet: ${rt.preferences.observe}`,
  );
}

async function launch(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const values = [...LAUNCH_MODES, DEFAULT] as const;
  const value = await pickSetting(call, "Where workers run", values);
  if (!value) return;
  override(rt, "launch", value);
  call.ctx.ui.notify(
    `Launch mode of this fleet: ${rt.preferences.launch}. Applies the next time a worker starts.`,
  );
}

async function list(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const value = await pickSetting(
    call,
    "Worker list above the input",
    LIST_VIEWS,
  );
  if (!value) return;
  await savePreference(rt.root, "workerList", value);
  await rt.reloadPreferences();
}

async function git(call: Invocation): Promise<void> {
  const rt = await requireRuntime(call);
  const value = await pickSetting(call, "Git handling", GIT_MODES);
  if (!value) return;
  reconfigure(rt, { ...rt.cfg, git: value });
  call.ctx.ui.notify(
    value === "track"
      ? `Commit .omp/hivemind.json and ${rt.cfg.linkDir}/ to share the fleet; .omp/hivemind.state.json stays local.`
      : `Git handling: ${value}`,
  );
}

const HANDLERS: Record<string, (call: Invocation) => Promise<void>> = {
  add,
  remove,
  hub,
  up,
  down,
  status,
  focus,
  model,
  dir,
  list,
  observe,
  launch,
  git,
};

/** `/fleet` without arguments. */
async function menu(call: Invocation): Promise<void> {
  const { ctx } = call;
  const cfg = state.orchestrator?.cfg ?? loadConfig(fs.realpathSync(ctx.cwd));
  if (!ctx.hasUI) return status(call);
  const entries: [label: string, handler: string][] = [
    ["Add repository…", "add"],
  ];
  if (cfg) {
    const {
      launch: mode,
      observe: watching,
      workerList,
    } = state.orchestrator?.preferences ?? {
      ...DEFAULT_PREFERENCES,
      ...cfg.overrides,
    };
    entries.push(
      ["Workers hub (Alt+H)", "hub"],
      ["Start all workers", "up"],
      ["Stop all workers", "down"],
      ["Go to a worker's terminal…", "focus"],
      ["Change worker model…", "model"],
      ["Remove repository…", "remove"],
      [`Worker list: ${workerList}`, "list"],
      [`Launch mode: ${mode}`, "launch"],
      [`Observation: ${watching}`, "observe"],
      [`Git handling: ${cfg.git}`, "git"],
      ["Symlink directory…", "dir"],
      ["Status", "status"],
    );
  }
  const picked = await ctx.ui.select(
    "Fleet",
    entries.map(([label]) => label),
  );
  const handler = entries.find(([label]) => label === picked)?.[1];
  if (handler) await HANDLERS[handler]?.(call);
}

function complete(prefix: string) {
  const [first = "", ...rest] = prefix.trimStart().split(/\s+/);
  if (rest.length === 0) {
    return Object.entries(SUBCOMMANDS)
      .filter(([name]) => name.startsWith(first))
      .map(([name, description]) => ({
        value: name,
        label: name,
        description,
      }));
  }
  const members = state.orchestrator?.cfg.members.map((m) => m.name) ?? [];
  const values: Record<string, readonly string[]> = {
    remove: members,
    up: members,
    down: members,
    focus: members,
    model: ["all", ...members],
    list: LIST_VIEWS,
    observe: [...OBSERVE_MODES, DEFAULT],
    launch: [...LAUNCH_MODES, DEFAULT],
    git: GIT_MODES,
  };
  const partial = rest[0] ?? "";
  if (rest.length > 1) return null;
  return (values[first] ?? [])
    .filter((value) => value.startsWith(partial))
    .map((value) => ({ value: `${first} ${value}`, label: value }));
}

export function registerFleetCommand(pi: ExtensionAPI): void {
  pi.registerCommand("fleet", {
    description: "Orchestrate omp sessions across linked repositories",
    getArgumentCompletions: complete,
    handler: async (input, commandCtx) => {
      // The runtime outlives this handler, so it gets the session's context.
      const ctx = state.session ?? commandCtx;
      const [name, ...args] = splitShell(input).segments.flatMap(
        (segment) => segment.words,
      );
      const call: Invocation = { pi, ctx, args };
      try {
        if (hiveEnv && name !== "status") {
          throw new Error(
            `This session is hivemind worker "${hiveEnv.name}"; manage the fleet from ${hiveEnv.root}.`,
          );
        }
        if (name === undefined) await menu(call);
        else if (Object.hasOwn(HANDLERS, name)) await HANDLERS[name]?.(call);
        else {
          throw new Error(
            `hivemind: unknown subcommand ${name}; use ${Object.keys(HANDLERS).join(", ")}`,
          );
        }
      } catch (err) {
        ctx.ui.notify((err as Error).message, "error");
      }
    },
  });
}
