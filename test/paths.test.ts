import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  classify,
  isWithin,
  type Policy,
  realpathNearest,
} from "../src/paths.ts";
import { tempDir } from "./tmp.ts";

const tmp = tempDir();
const api = path.join(tmp, "api");
const infra = path.join(tmp, "infra");
fs.mkdirSync(api);
fs.mkdirSync(infra);

test("a missing file under a symlinked directory resolves to the target side", () => {
  fs.symlinkSync("../api", path.join(infra, "link"));
  expect(realpathNearest(path.join(infra, "link/new/deep.ts"))).toBe(
    path.join(api, "new/deep.ts"),
  );
});

test("a dangling symlink resolves to the file a write would create", () => {
  fs.symlinkSync("../api/not-yet.txt", path.join(infra, "dangling"));
  expect(realpathNearest(path.join(infra, "dangling"))).toBe(
    path.join(api, "not-yet.txt"),
  );
});

test("a symlink loop terminates", () => {
  fs.symlinkSync("loop-b", path.join(infra, "loop-a"));
  fs.symlinkSync("loop-a", path.join(infra, "loop-b"));
  expect(realpathNearest(path.join(infra, "loop-a"))).toStartWith(infra);
});

test("roots match on segment boundaries only", () => {
  expect(isWithin("/x/api-v2/a", "/x/api")).toBe(false);
  expect(isWithin("/x/api/a", "/x/api")).toBe(true);
});

test("the innermost of nested roots owns a path", () => {
  const policy: Policy = {
    role: "orchestrator",
    own: { root: "/x", name: "x" },
    protected: [
      { root: "/x/api", owner: "api" },
      { root: "/x/api/vendor/web", owner: "web" },
    ],
    fleetPids: new Set(),
    fleetAgentIds: new Set(),
  };
  expect(classify("/x/main.tf", policy)).toEqual({ kind: "own" });
  expect(classify("/x/api/a.ts", policy)).toEqual({
    kind: "protected",
    owner: "api",
  });
  expect(classify("/x/api/vendor/web/a.ts", policy)).toEqual({
    kind: "protected",
    owner: "web",
  });
  expect(classify("/y/a.ts", policy)).toEqual({ kind: "outside" });
});
