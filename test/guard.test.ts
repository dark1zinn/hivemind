import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LINK_DIR_OWNER } from "../src/config.ts";
import { classifyBash } from "../src/guard/bash.ts";
import { guardToolCall } from "../src/guard/index.ts";
import type { Policy } from "../src/paths.ts";
import { tempDir } from "./tmp.ts";

const tmp = tempDir();
const web = path.join(tmp, "web");
const api = path.join(tmp, "api");
for (const dir of [web, path.join(api, "src")])
  fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(api, "a"), "");

const worker: Policy = {
  role: "worker",
  own: { root: web, name: "web" },
  protected: [{ root: api, owner: "api" }],
  fleetPids: new Set([4242]),
  fleetAgentIds: new Set(),
};

describe("bash allowed", () => {
  test.each([
    "rg foo ../api/src",
    "git -C ../api log --oneline -5",
    "git -C ../api branch -a",
    "cat ../api/a | head -5",
    "cat ../api/a 2>/dev/null",
    "ls ../api > notes.txt",
    "wc -l < ../api/a",
    "npm test",
    "cd src && npm run build",
    "echo $(date) > out.txt",
    "rm -rf ./dist",
    'git commit -m "follow the ../api contract"',
  ])("%s", (cmd) => {
    expect(classifyBash(cmd, web, worker)).toEqual({ ok: true });
  });
});

describe("bash blocked", () => {
  test.each([
    "echo x > ../api/x",
    "echo x >../api/x",
    "echo x 2>> ../api/x",
    "echo x &> ../api/x",
    'echo x > "../api/x"',
    "rm ../api/a",
    "cp package.json ../api/",
    "cd ../api && ls",
    "cd .. && rm -rf api",
    "cd .. && echo x > api/x",
    "X=../api; rm $X/a",
    "(rm ../api/a)",
    "ls ../api\nrm ../api/a",
    "find ../api -delete",
    "find ../api -exec rm {} +",
    "sort ../api/a -o ../api/a",
    "git -C ../api commit -m x",
    "git -C ../api branch newb",
    "git -C ../api stash",
    "git -C ../api diff --output=../api/p",
    "git -C ../api config user.name x",
    "cat $(ls ../api)",
    'cat "$(ls ../api)"',
    "cat <<EOF > ../api/x\nhi\nEOF",
    'bash -c "rm ../api/a"',
    `python3 -c "open('../api/x','w').write('x')"`,
    "sed -i s/a/b/ ../api/f",
    "tee ../api/x",
  ])("%s", (cmd) => {
    expect(classifyBash(cmd, web, worker)).toMatchObject({
      ok: false,
      owner: "api",
    });
  });
});

test("a blocked write names the owner and the way to request it", () => {
  const blocked = guardToolCall(
    { toolName: "write", input: { path: "../api/x" } },
    web,
    worker,
  );
  expect(blocked?.reason).toBe(
    `hivemind: ../api/x is in api's repository, which is read-only for this session. Ask the orchestrator with hive_request_change(target="api").`,
  );
  expect(
    guardToolCall({ toolName: "write", input: { path: "src/x" } }, web, worker),
  ).toBe(undefined);
});

test("reads of a neighbor pass", () => {
  expect(
    guardToolCall(
      { toolName: "read", input: { path: "../api/a" } },
      web,
      worker,
    ),
  ).toBe(undefined);
});

test("eval code that mentions a neighbor is blocked, by absolute or relative path", () => {
  for (const code of [`open("${api}/a", "w")`, `open("../api/a", "w")`]) {
    expect(
      guardToolCall({ toolName: "eval", input: { code } }, web, worker)?.block,
    ).toBe(true);
  }
  expect(
    guardToolCall({ toolName: "eval", input: { code: "1 + 1" } }, web, worker),
  ).toBe(undefined);
});

test("agent:// messages to fleet members are redirected to the hive tools", () => {
  const write = (target: string) =>
    guardToolCall(
      { toolName: "write", input: { path: target, content: "hi" } },
      web,
      worker,
    );
  expect(write("agent://4242")?.reason).toContain("hive_request_change");
  expect(write("agent://4242/model")?.block).toBe(true);
  expect(write("agent://SomeSubagent")).toBe(undefined);
});

test("the orchestrator cannot write through a link or into the link directory", () => {
  const linkDir = path.join(web, ".omp/hivemind");
  fs.mkdirSync(linkDir, { recursive: true });
  fs.symlinkSync("../../../api", path.join(linkDir, "api"));
  const policy: Policy = {
    ...worker,
    role: "orchestrator",
    protected: [...worker.protected, { root: linkDir, owner: LINK_DIR_OWNER }],
    linkDirRel: ".omp/hivemind",
  };
  const reason = (target: string) =>
    guardToolCall({ toolName: "write", input: { path: target } }, web, policy)
      ?.reason;
  expect(reason(".omp/hivemind/api/HELLO.md")).toContain(
    'hive_delegate(to="api")',
  );
  expect(reason(".omp/hivemind/stray.txt")).toContain(
    "Manage links with /fleet.",
  );
});
