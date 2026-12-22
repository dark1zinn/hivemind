import * as fs from "node:fs";
import * as path from "node:path";
import {
  type FleetConfig,
  type GitMode,
  isReservedName,
  normalizeLinkDir,
  resolveMembers,
  sanitizeName,
} from "./config.ts";
import { expandHome, toPosix } from "./paths.ts";

const CONFIG_LINE = ".omp/hivemind.json";
const STATE_LINE = ".omp/hivemind.state.json";

function isSymlink(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

function pointsTo(link: string, real: string): boolean {
  try {
    return (
      fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === real
    );
  } catch {
    return false;
  }
}

/** Creates a relative link, so the fleet survives moving or cloning the parent directory. */
function createLink(link: string, real: string): void {
  if (pointsTo(link, real)) return;
  if (fs.lstatSync(link, { throwIfNoEntry: false })) {
    throw new Error(`hivemind: ${link} already exists`);
  }
  const dir = path.dirname(link);
  fs.mkdirSync(dir, { recursive: true });
  // The link directory may itself be reached through a symlink; targets resolve from its realpath.
  fs.symlinkSync(
    toPosix(path.relative(fs.realpathSync(dir), real)),
    link,
    "dir",
  );
}

export function linkPath(root: string, cfg: FleetConfig, name: string): string {
  return path.join(root, cfg.linkDir, name);
}

export function addMember(
  root: string,
  cfg: FleetConfig,
  inputPath: string,
  inputName?: string,
): FleetConfig {
  const target = path.resolve(root, expandHome(inputPath));
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`hivemind: ${target} is not a directory`);
  }
  const real = fs.realpathSync(target);
  if (real === root)
    throw new Error("hivemind: the orchestrator repository cannot be a member");
  const linked = resolveMembers(root, cfg).find((m) => m.path === real);
  if (linked)
    throw new Error(`hivemind: ${real} is already linked as ${linked.name}`);
  const name = sanitizeName(inputName ?? path.basename(real));
  if (isReservedName(root, name))
    throw new Error(`hivemind: the name "${name}" is reserved`);
  if (cfg.members.some((m) => m.name === name)) {
    throw new Error(
      `hivemind: a member named "${name}" already exists; pass another name`,
    );
  }
  createLink(linkPath(root, cfg, name), real);
  const member = { name, path: toPosix(path.relative(root, real)), rules: [] };
  return { ...cfg, members: [...cfg.members, member] };
}

export function removeMember(
  root: string,
  cfg: FleetConfig,
  name: string,
): FleetConfig {
  if (!cfg.members.some((m) => m.name === name)) {
    throw new Error(`hivemind: unknown fleet member ${name}`);
  }
  const link = linkPath(root, cfg, name);
  if (isSymlink(link)) fs.unlinkSync(link);
  return { ...cfg, members: cfg.members.filter((m) => m.name !== name) };
}

/** Recreates missing links (a fresh clone of a tracked fleet) and returns what it could not repair. */
export function ensureLinks(root: string, cfg: FleetConfig): string[] {
  const warnings: string[] = [];
  for (const member of resolveMembers(root, cfg)) {
    if (!member.exists) {
      warnings.push(`${member.name}: ${member.path} does not exist`);
      continue;
    }
    const link = linkPath(root, cfg, member.name);
    try {
      createLink(link, member.path);
    } catch {
      warnings.push(
        `${member.name}: ${link} exists and is not a link to ${member.path}`,
      );
    }
  }
  return warnings;
}

export function moveLinkDir(
  root: string,
  cfg: FleetConfig,
  newRel: string,
): FleetConfig {
  const next = { ...cfg, linkDir: normalizeLinkDir(newRel) };
  if (next.linkDir === cfg.linkDir) return cfg;
  for (const member of resolveMembers(root, cfg)) {
    if (member.exists)
      createLink(linkPath(root, next, member.name), member.path);
  }
  for (const { name } of cfg.members) {
    const old = linkPath(root, cfg, name);
    if (isSymlink(old)) fs.unlinkSync(old);
  }
  try {
    fs.rmdirSync(path.join(root, cfg.linkDir));
  } catch {
    // Missing, or it holds files that are not ours.
  }
  return next;
}

/** Rewrites `file` without the `drop` lines and with every `add` line present once. */
function editLines(
  file: string,
  drop: ReadonlySet<string>,
  add: readonly string[],
): void {
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = before.split("\n").filter((line) => !drop.has(line));
  const missing = add.filter((line) => !lines.includes(line));
  let after = lines.join("\n");
  if (missing.length > 0) {
    if (after && !after.endsWith("\n")) after += "\n";
    after += `${missing.join("\n")}\n`;
  }
  if (after === before) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, after);
}

/** Applies `cfg.git`: which file, if any, hides the config and the link directory from git. */
export function ensureGitIgnores(
  root: string,
  cfg: FleetConfig,
  prev?: { git: GitMode; linkDir: string },
): { git: boolean } {
  const probe = Bun.spawnSync(
    [
      "git",
      "-C",
      root,
      "rev-parse",
      "--show-prefix",
      "--git-path",
      "info/exclude",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  if (!probe.success) return { git: false };
  const [prefix = "", excludeRel = ""] = probe.stdout.toString().split("\n");

  const managed = [CONFIG_LINE, `${cfg.linkDir}/`];
  const stale =
    prev && prev.linkDir !== cfg.linkDir ? [`${prev.linkDir}/`] : [];
  const update = (
    file: string,
    base: string,
    wanted: boolean,
    always: string[],
  ) => {
    const drop = wanted ? stale : [...stale, ...managed];
    const add = wanted ? [...managed, ...always] : always;
    editLines(
      file,
      new Set(drop.map((l) => `/${base}${l}`)),
      add.map((l) => `/${base}${l}`),
    );
  };
  // Exclude patterns are anchored at the worktree top, .gitignore patterns at its own directory.
  update(path.resolve(root, excludeRel), prefix, cfg.git === "exclude", [
    STATE_LINE,
  ]);
  update(path.join(root, ".gitignore"), "", cfg.git === "gitignore", []);
  return { git: true };
}
