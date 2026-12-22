import { expect, test } from "bun:test";
import { writeTargets } from "../src/guard/targets.ts";

test("write unwraps a hashline header", () => {
  expect(writeTargets("write", { path: "[../api/a.ts#AB12]" })).toEqual([
    "../api/a.ts",
  ]);
});

test("write into an archive also targets the archive file", () => {
  expect(writeTargets("write", { path: "x.zip:inner" })).toEqual([
    "x.zip:inner",
    "x.zip",
  ]);
});

test("write to an internal URL is not a file target", () => {
  expect(writeTargets("write", { path: "local://notes.md" })).toEqual([]);
});

test("sloppy edit headers", () => {
  const header = `${"@@"}${":open ../api/a.ts"}`;
  expect(writeTargets("edit", { input: `${header}\n@@ find\nold` })).toEqual([
    "../api/a.ts",
  ]);
});

test("apply_patch file and move headers", () => {
  const input = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "*** Move to: ../api/a.ts",
    "*** Delete File: b.ts",
    "*** End Patch",
  ].join("\n");
  expect(writeTargets("edit", { input })).toEqual([
    "src/a.ts",
    "../api/a.ts",
    "b.ts",
  ]);
});

test("hashline sections and moves", () => {
  const input = "[src/a.ts#0F3C]\nMV ../api/a.ts";
  expect(writeTargets("edit", { input })).toEqual(["src/a.ts", "../api/a.ts"]);
});

test("patch-mode renames", () => {
  const input = {
    path: "src/a.ts",
    edits: [{ op: "update", rename: "../api/a.ts" }],
  };
  expect(writeTargets("edit", input)).toEqual(["src/a.ts", "../api/a.ts"]);
});

test("ast_edit globs reduce to their base directory", () => {
  expect(writeTargets("ast_edit", { paths: ["../api/src/**/*.ts"] })).toEqual([
    "../api/src/",
  ]);
  expect(writeTargets("ast_edit", { paths: ["*.ts"] })).toEqual(["."]);
});

test("lsp targets count only for actions that write", () => {
  const input = { file: "src/a.ts", new_name: "../api/a.ts" };
  expect(writeTargets("lsp", { ...input, action: "rename_file" })).toEqual([
    "src/a.ts",
    "../api/a.ts",
  ]);
  expect(writeTargets("lsp", { ...input, action: "definition" })).toEqual([]);
});
