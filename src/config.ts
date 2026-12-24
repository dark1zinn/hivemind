import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Policy, realpathNearest } from "./paths.ts";
import {
  DEFAULT_PREFERENCES,
  type FleetPreferences,
  LAUNCH_MODES,
  OBSERVE_MODES,
  PLACEMENTS,
} from "./preferences.ts";

export const GIT_MODES = ["exclude", "gitignore", "track"] as const;

export type GitMode = (typeof GIT_MODES)[number];

export interface MemberConfig {
  name: string;
  /** Relative to the orchestrator root, with `/` separators. */
  path: string;
  rules: string[];
}

/** `.omp/hivemind.json`: portable, so it can be committed. */
export interface FleetConfig {
  version: 1;
  /** Relative to the orchestrator root. */
  linkDir: string;
  git: GitMode;
  rules: string[];
  members: MemberConfig[];
  /** What this fleet decides itself; the user's plugin settings decide the rest. */
  overrides: Partial<FleetPreferences>;
}

/** `.omp/hivemind.state.json`: machine-local and disposable. */
interface FleetState {
  version: 1;
  sessions: Record<string, string>;
}

/** A configured member resolved on this machine. */
export interface Member {
  name: string;
  rel: string;
  path: string;
  exists: boolean;
  rules: string[];
}

export const DEFAULT_LINK_DIR = ".omp/hivemind";
export const LINK_DIR_OWNER = "the fleet link directory";
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function defaultConfig(): FleetConfig {
  return {
    version: 1,
    linkDir: DEFAULT_LINK_DIR,
    git: "exclude",
    rules: [],
    members: [],
    overrides: {},
  };
}

export function configPath(root: string): string {
  return path.join(root, ".omp", "hivemind.json");
}

export function statePath(root: string): string {
  return path.join(root, ".omp", "hivemind.state.json");
}

/** Validates a relative directory that stays strictly inside the root; returns it normalized. */
export function normalizeLinkDir(input: string): string {
  const dir = path.posix.normalize(input.trim()).replace(/\/+$/, "");
  if (
    !dir ||
    dir === "." ||
    dir === ".." ||
    dir.startsWith("../") ||
    path.isAbsolute(dir)
  ) {
    throw new Error(
      `hivemind: the link directory must be a path inside the repository: ${input}`,
    );
  }
  return dir;
}

type Fields = Readonly<Record<string, unknown>>;

function fields(raw: unknown, problem: string): Fields {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(problem);
  return raw as Fields;
}

function text(src: Fields, key: string): string | undefined {
  const value = src[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value)
    throw new Error(`"${key}" must be a non-empty string`);
  return value;
}

function choice<T extends string>(
  src: Fields,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = src[key];
  if (value === undefined) return undefined;
  const match = allowed.find((option) => option === value);
  if (!match) throw new Error(`"${key}" must be one of ${allowed.join(", ")}`);
  return match;
}

function parseOverrides(src: Fields): Partial<FleetPreferences> {
  return {
    launch: choice(src, "launch", LAUNCH_MODES),
    placement: choice(src, "placement", PLACEMENTS),
    observe: choice(src, "observe", OBSERVE_MODES),
    ompCommand: text(src, "ompCommand"),
  };
}

/** Drops what is unset, and with `defaults` also what equals them. */
function chosen(
  values: Partial<FleetPreferences>,
  defaults?: FleetPreferences,
): Partial<FleetPreferences> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) =>
        value !== undefined &&
        value !== defaults?.[key as keyof FleetPreferences],
    ),
  );
}

function parseConfig(raw: unknown): FleetConfig {
  const src = fields(raw, "expected an object");
  if (src.version !== 1)
    throw new Error(`unsupported version ${JSON.stringify(src.version)}`);
  const strings = (value: unknown, label: string): string[] => {
    if (value === undefined) return [];
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string")
    ) {
      throw new Error(`"${label}" must be a list of strings`);
    }
    return value;
  };

  const entries = src.members ?? [];
  if (!Array.isArray(entries)) throw new Error('"members" must be a list');
  const seen = new Set<string>();
  const members = entries.map((entry: unknown, index): MemberConfig => {
    const at = `members[${index}]`;
    if (typeof entry !== "object" || entry === null)
      throw new Error(`${at} must be an object`);
    const { name, path: rel, rules } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !NAME.test(name))
      throw new Error(`${at} has an invalid name`);
    if (seen.has(name)) throw new Error(`duplicate member name ${name}`);
    seen.add(name);
    if (typeof rel !== "string" || !rel)
      throw new Error(`${at}.path must be a non-empty string`);
    if (path.isAbsolute(rel))
      throw new Error(`${at}.path must be relative to the repository root`);
    return { name, path: rel, rules: strings(rules, `${at}.rules`) };
  });

  const defaults = defaultConfig();
  return {
    version: 1,
    linkDir: normalizeLinkDir(text(src, "linkDir") ?? defaults.linkDir),
    git: choice(src, "git", GIT_MODES) ?? defaults.git,
    rules: strings(src.rules, "rules"),
    members,
    overrides: {
      // 0.1 kept these at the top level and always wrote all of them, so a default there says nothing.
      ...chosen(parseOverrides(src), DEFAULT_PREFERENCES),
      ...chosen(
        parseOverrides(
          fields(src.overrides ?? {}, '"overrides" must be an object'),
        ),
      ),
    },
  };
}

function readIfPresent(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** `undefined` when the repository has no fleet; throws on a file it cannot trust. */
export function loadConfig(root: string): FleetConfig | undefined {
  const text = readIfPresent(configPath(root));
  if (text === undefined) return undefined;
  try {
    return parseConfig(JSON.parse(text));
  } catch (err) {
    throw new Error(
      `hivemind: invalid .omp/hivemind.json: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
}

export function saveConfig(root: string, cfg: FleetConfig): void {
  writeJson(configPath(root), cfg);
}

function loadState(root: string): FleetState {
  const sessions: Record<string, string> = {};
  try {
    const raw = JSON.parse(readIfPresent(statePath(root)) ?? "{}") as {
      sessions?: unknown;
    };
    for (const [name, id] of Object.entries(raw.sessions ?? {})) {
      if (typeof id === "string") sessions[name] = id;
    }
  } catch {
    // Disposable: unreadable state only means workers start new sessions.
  }
  return { version: 1, sessions };
}

/** Session a member's worker resumes; `undefined` before its first launch. */
export function savedSession(root: string, name: string): string | undefined {
  return loadState(root).sessions[name];
}

/** Stable session id of a member's worker, minted on first use. */
export function sessionIdFor(root: string, name: string): string {
  const state = loadState(root);
  const known = state.sessions[name];
  if (known) return known;
  const id = crypto.randomUUID();
  state.sessions[name] = id;
  writeJson(statePath(root), state);
  return id;
}

export function dropSession(root: string, name: string): void {
  const state = loadState(root);
  if (!(name in state.sessions)) return;
  delete state.sessions[name];
  writeJson(statePath(root), state);
}

export function resolveMembers(root: string, cfg: FleetConfig): Member[] {
  return cfg.members.map(({ name, path: rel, rules }) => {
    const real = realpathNearest(path.resolve(root, rel));
    const exists =
      fs.statSync(real, { throwIfNoEntry: false })?.isDirectory() ?? false;
    return { name, rel, path: real, exists, rules };
  });
}

export function fleetId(rootReal: string): string {
  return createHash("sha256").update(rootReal).digest("hex").slice(0, 16);
}

export function socketPath(id: string): string {
  return path.join(
    process.env.XDG_RUNTIME_DIR || os.tmpdir(),
    "hivemind",
    `${id}.sock`,
  );
}

export function sanitizeName(input: string): string {
  const name = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  if (!NAME.test(name))
    throw new Error(`hivemind: cannot derive a member name from "${input}"`);
  return name;
}

export function orchestratorName(root: string): string {
  return sanitizeName(path.basename(root));
}

export function isReservedName(root: string, name: string): boolean {
  return (
    name === "all" || name === "orchestrator" || name === orchestratorName(root)
  );
}

export function policyForOrchestrator(root: string, cfg: FleetConfig): Policy {
  return {
    role: "orchestrator",
    own: { root, name: orchestratorName(root) },
    protected: [
      ...resolveMembers(root, cfg).map((m) => ({
        root: m.path,
        owner: m.name,
      })),
      {
        root: realpathNearest(path.resolve(root, cfg.linkDir)),
        owner: LINK_DIR_OWNER,
      },
    ],
    linkDirRel: cfg.linkDir,
    fleetPids: new Set(),
  };
}

/** `undefined` when the fleet no longer has a member called `env.name`. */
export function policyForWorker(
  env: { root: string; name: string },
  cfg: FleetConfig,
): Policy | undefined {
  const members = resolveMembers(env.root, cfg);
  const self = members.find((m) => m.name === env.name);
  if (!self) return undefined;
  return {
    role: "worker",
    own: { root: self.path, name: self.name },
    protected: [
      { root: env.root, owner: orchestratorName(env.root) },
      ...members
        .filter((m) => m !== self)
        .map((m) => ({ root: m.path, owner: m.name })),
    ],
    fleetPids: new Set(),
  };
}
