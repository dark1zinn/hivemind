import { beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  configPath,
  defaultConfig,
  dropSession,
  type FleetConfig,
  type GitMode,
  loadConfig,
  resolveMembers,
  saveConfig,
  sessionIdFor,
} from "../src/config.ts";
import {
  addMember,
  ensureGitIgnores,
  ensureLinks,
  moveLinkDir,
  removeMember,
} from "../src/links.ts";
import { tempDir } from "./tmp.ts";

const base = tempDir();
let count = 0;
let tmp: string;
let infra: string;
let api: string;

beforeEach(() => {
  tmp = path.join(base, String(count++));
  infra = path.join(tmp, "infra");
  api = path.join(tmp, "api");
  fs.mkdirSync(infra, { recursive: true });
  fs.mkdirSync(api);
});

const git = (...args: string[]) =>
  Bun.spawnSync(["git", "-C", infra, ...args]).exitCode;
const lines = (file: string) =>
  fs
    .readFileSync(path.join(infra, file), "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));

test("addMember links and stores relative paths", () => {
  const cfg = addMember(infra, defaultConfig(), "../api");
  expect(cfg.members).toEqual([{ name: "api", path: "../api", rules: [] }]);
  expect(fs.readlinkSync(path.join(infra, ".omp/hivemind/api"))).toBe(
    "../../../api",
  );
});

test("addMember rejects the root, a linked repository, and taken or reserved names", () => {
  const cfg = addMember(infra, defaultConfig(), "../api");
  expect(() => addMember(infra, cfg, ".")).toThrow("cannot be a member");
  expect(() => addMember(infra, cfg, api)).toThrow("already linked as api");
  expect(() => addMember(infra, cfg, "../nope")).toThrow("not a directory");
  fs.mkdirSync(path.join(tmp, "web"));
  expect(() => addMember(infra, cfg, "../web", "api")).toThrow(
    'named "api" already exists',
  );
  expect(() => addMember(infra, cfg, "../web", "infra")).toThrow("reserved");
});

test("a fleet keeps working after its parent directory moves", () => {
  const cfg = addMember(infra, defaultConfig(), "../api");
  const moved = `${tmp}-moved`;
  fs.renameSync(tmp, moved);
  const root = path.join(moved, "infra");
  expect(resolveMembers(root, cfg)).toMatchObject([
    { path: path.join(moved, "api"), exists: true },
  ]);
  expect(fs.realpathSync(path.join(root, ".omp/hivemind/api"))).toBe(
    path.join(moved, "api"),
  );
});

test("removeMember unlinks without touching the repository", () => {
  fs.writeFileSync(path.join(api, "keep"), "");
  const cfg = removeMember(
    infra,
    addMember(infra, defaultConfig(), "../api"),
    "api",
  );
  expect(cfg.members).toEqual([]);
  expect(fs.readdirSync(path.join(infra, ".omp/hivemind"))).toEqual([]);
  expect(fs.existsSync(path.join(api, "keep"))).toBe(true);
});

test("moveLinkDir recomputes the targets and removes the old directory", () => {
  const cfg = moveLinkDir(
    infra,
    addMember(infra, defaultConfig(), "../api"),
    "fleet",
  );
  expect(cfg.linkDir).toBe("fleet");
  expect(fs.realpathSync(path.join(infra, "fleet/api"))).toBe(api);
  expect(fs.existsSync(path.join(infra, ".omp/hivemind"))).toBe(false);
  expect(() => moveLinkDir(infra, cfg, "../out")).toThrow(
    "inside the repository",
  );
});

test("ensureLinks repairs a missing link and reports a missing repository", () => {
  const cfg = addMember(infra, defaultConfig(), "../api");
  const link = path.join(infra, ".omp/hivemind/api");
  fs.unlinkSync(link);
  expect(ensureLinks(infra, cfg)).toEqual([]);
  expect(fs.realpathSync(link)).toBe(api);
  fs.rmdirSync(api);
  expect(ensureLinks(infra, cfg)).toEqual([`api: ${api} does not exist`]);
});

test("git handling moves its lines between exclude, .gitignore and nowhere", () => {
  expect(git("init", "-q")).toBe(0);
  const cfg = addMember(infra, defaultConfig(), "../api");
  saveConfig(infra, cfg);
  const managed = ["/.omp/hivemind.json", "/.omp/hivemind/"];
  const state = "/.omp/hivemind.state.json";
  const apply = (mode: GitMode, prev?: FleetConfig) =>
    ensureGitIgnores(infra, { ...cfg, git: mode }, prev);
  const ignored = () => git("check-ignore", "-q", ".omp/hivemind.json");

  apply("exclude");
  expect(apply("exclude")).toEqual({ git: true });
  expect(lines(".git/info/exclude")).toEqual([...managed, state]);
  expect(fs.existsSync(path.join(infra, ".gitignore"))).toBe(false);
  expect(ignored()).toBe(0);

  fs.writeFileSync(path.join(infra, ".gitignore"), "dist");
  apply("gitignore", cfg);
  expect(lines(".gitignore")).toEqual(["dist", ...managed]);
  expect(lines(".git/info/exclude")).toEqual([state]);
  expect(ignored()).toBe(0);

  apply("track", cfg);
  expect(lines(".gitignore")).toEqual(["dist"]);
  expect(lines(".git/info/exclude")).toEqual([state]);
  expect(ignored()).toBe(1);
});

test("a moved link directory replaces its old exclude line", () => {
  git("init", "-q");
  const cfg = defaultConfig();
  ensureGitIgnores(infra, cfg);
  ensureGitIgnores(infra, { ...cfg, linkDir: "fleet" }, cfg);
  expect(lines(".git/info/exclude").toSorted()).toEqual([
    "/.omp/hivemind.json",
    "/.omp/hivemind.state.json",
    "/fleet/",
  ]);
});

test("exclude lines are anchored when the root is a subdirectory of the git repository", () => {
  Bun.spawnSync(["git", "init", "-q", tmp]);
  saveConfig(infra, defaultConfig());
  ensureGitIgnores(infra, defaultConfig());
  expect(git("check-ignore", "-q", ".omp/hivemind.json")).toBe(0);
});

test("a root outside git is reported", () => {
  expect(ensureGitIgnores(infra, defaultConfig())).toEqual({ git: false });
});

test("loadConfig rejects what it cannot trust and leaves the file alone", () => {
  expect(loadConfig(infra)).toBe(undefined);
  fs.mkdirSync(path.join(infra, ".omp"));
  const write = (text: string) => fs.writeFileSync(configPath(infra), text);
  write("{");
  expect(() => loadConfig(infra)).toThrow(
    "hivemind: invalid .omp/hivemind.json",
  );
  expect(fs.readFileSync(configPath(infra), "utf8")).toBe("{");
  write('{"version":1,"members":[{"name":"api","path":"/abs"}]}');
  expect(() => loadConfig(infra)).toThrow("must be relative");
  write('{"version":1,"launch":"docker"}');
  expect(() => loadConfig(infra)).toThrow(
    '"launch" must be one of inline, terminal',
  );
});

test("loadConfig fills defaults and round-trips", () => {
  fs.mkdirSync(path.join(infra, ".omp"));
  fs.writeFileSync(configPath(infra), '{"version":1}');
  expect(loadConfig(infra)).toEqual(defaultConfig());
  const cfg = addMember(
    infra,
    { ...defaultConfig(), rules: ["no breaking changes"] },
    "../api",
  );
  saveConfig(infra, cfg);
  expect(loadConfig(infra)).toEqual(cfg);
});

test("a config from 0.1 only keeps the choices that differ from the old defaults", () => {
  fs.mkdirSync(path.join(infra, ".omp"));
  const old = {
    version: 1,
    launch: "inline",
    placement: "window",
    observe: "silent",
    ompCommand: "omp",
  };
  fs.writeFileSync(configPath(infra), JSON.stringify(old));
  expect(loadConfig(infra)?.overrides).toEqual({ observe: "silent" });
});

test("an override that equals the default is still an override", () => {
  const cfg: FleetConfig = {
    ...defaultConfig(),
    overrides: { launch: "inline" },
  };
  saveConfig(infra, cfg);
  expect(loadConfig(infra)?.overrides).toEqual({ launch: "inline" });
});

test("session ids are stable until dropped", () => {
  const first = sessionIdFor(infra, "api");
  expect(sessionIdFor(infra, "api")).toBe(first);
  dropSession(infra, "api");
  expect(sessionIdFor(infra, "api")).not.toBe(first);
});
