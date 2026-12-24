import { expect, test } from "bun:test";
import {
  fleetStatus,
  type MemberState,
  parseGitStatus,
} from "../src/status.ts";

test("parses branch, upstream distance and dirty count", () => {
  expect(
    parseGitStatus("## main...origin/main [ahead 2, behind 1]\n M a\n?? b\n"),
  ).toEqual({
    branch: "main",
    ahead: 2,
    behind: 1,
    dirty: 2,
  });
});

test("parses the heads git words differently", () => {
  expect(parseGitStatus("## No commits yet on trunk\n")).toMatchObject({
    branch: "trunk",
  });
  expect(parseGitStatus("## HEAD (no branch)\n")).toMatchObject({
    branch: "HEAD",
  });
  expect(parseGitStatus("## feat/x.y\n")).toMatchObject({
    branch: "feat/x.y",
    ahead: 0,
  });
  expect(parseGitStatus("## main...origin/main [gone]\n")).toMatchObject({
    branch: "main",
  });
  expect(parseGitStatus("")).toBe(undefined);
});

const member = (name: string, over: Partial<MemberState>): MemberState => ({
  name,
  path: `/x/${name}`,
  exists: true,
  online: false,
  delegations: [],
  ...over,
});

test("renders members, delegations, threads and pending change requests", () => {
  const now = 1_000_000;
  const text = fleetStatus({
    fleet: "infra",
    launch: "inline",
    observe: "wake",
    now,
    members: [
      member("api", {
        online: true,
        sessionId: "s-1",
        status: { state: "running", model: "p/m · high", queued: 1 },
        git: { branch: "main", ahead: 1, behind: 0, dirty: 3 },
        delegations: [
          {
            id: "d-1",
            task: "Add /health\nmore",
            startedAt: now - 90_000,
            queued: false,
            lastActivity: "edit",
          },
          { id: "d-2", task: "Later", startedAt: now, queued: true },
        ],
      }),
      member("web", { exists: false }),
      member("audio", { changing: "starting" }),
      member("docs", { sessionId: "s-2" }),
      member("site", {}),
    ],
    threads: [
      {
        thread: "t-1",
        participants: ["web", "infra"],
        count: 1,
        lastTs: now - 5_000,
        first: {
          from: "web",
          kind: "change_request",
          target: "api",
          body: "add opus",
        },
        pendingChangeRequest: true,
      },
    ],
  });
  expect(text.split("\n")).toEqual([
    '<hivemind-status fleet="infra" launch="inline" observe="wake">',
    "- api [running] · p/m · high · git main 3 dirty ↑1 ↓0 · /x/api · session s-1",
    "  active d-1 (2m): Add /health · last: edit",
    "  queued d-2: Later",
    "- web [missing] · /x/web",
    "- audio [starting] · /x/audio",
    "- docs [sleeping] · /x/docs · session s-2",
    "- site [not started] · /x/site",
    "Open threads:",
    "- t-1 web,infra (1 msgs, 5s ago): web change_request → api: add opus",
    "Pending change requests: t-1",
    "</hivemind-status>",
  ]);
});

test("an idle fleet says so", () => {
  const text = fleetStatus({
    fleet: "infra",
    launch: "inline",
    observe: "wake",
    now: 0,
    members: [],
    threads: [],
  });
  expect(text).toContain("Open threads: none\nPending change requests: none");
});
