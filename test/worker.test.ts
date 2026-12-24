import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStopEvent,
} from "@oh-my-pi/pi-coding-agent";
import { defaultConfig, saveConfig } from "../src/config.ts";
import type { Envelope } from "../src/hub/protocol.ts";
import { Hub } from "../src/hub/server.ts";
import { addMember } from "../src/links.ts";
import { WorkerRuntime } from "../src/worker/runtime.ts";
import { tempDir } from "./tmp.ts";

const tmp = tempDir();
const root = path.join(tmp, "infra");
fs.mkdirSync(root);
fs.mkdirSync(path.join(tmp, "api"));
const cfg = addMember(root, defaultConfig(), "../api");
saveConfig(root, cfg);

/** The part of an omp session the worker runtime touches. */
class FakeSession {
  idle = true;
  aborted = 0;
  model = { provider: "p", id: "default" };
  readonly sent: string[] = [];

  readonly pi = {
    logger: { warn: () => {} },
    getSessionName: () => "named",
    getThinkingLevel: () => "high",
    setThinkingLevel: () => {},
    setModel: async (model: { provider: string; id: string }) => {
      this.model = model;
      return true;
    },
    // A triggered turn makes the session busy, as in omp.
    sendMessage: ({ content }: { content: string }) => {
      this.sent.push(content);
      this.idle = false;
    },
  } as unknown as ExtensionAPI;

  readonly ctx: ExtensionContext;

  constructor() {
    const model = () => this.model;
    this.ctx = {
      cwd: path.join(tmp, "api"),
      mode: "rpc",
      get model() {
        return model();
      },
      models: {
        resolve: (spec: string) =>
          spec === "p/cheap" ? { provider: "p", id: "cheap" } : undefined,
      },
      isIdle: () => this.idle,
      abort: () => {
        this.aborted++;
      },
      sessionManager: { getSessionId: () => "s" },
      ui: { setStatus: () => {}, notify: () => {} },
    } as unknown as ExtensionContext;
  }
}

let count = 0;
let hub: Hub;
let session: FakeSession;
let worker: WorkerRuntime;
let reports: Envelope[];
let socket: string;

const stop = (text: string) =>
  worker.onSessionStop({
    last_assistant_message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
  } as unknown as SessionStopEvent);

/** The turn a delegation or message started is over. */
function endTurn(): void {
  session.idle = true;
  worker.onAgentEnd(false);
}

/** Polls a condition: hub and worker talk over a real socket, which fake timers cannot drive. */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

function startWorker(): void {
  worker = new WorkerRuntime(session.pi, session.ctx, {
    socket,
    name: "api",
    root,
    fleet: "f",
  });
  worker.start();
}

beforeEach(async () => {
  socket = path.join(tmp, `${count++}.sock`);
  reports = [];
  hub = new Hub({
    socketPath: socket,
    fleet: "f",
    orchestrator: { name: "infra", root, pid: 1 },
    getConfig: () => cfg,
    getObserve: () => "wake",
    host: {
      deliver: () => {},
      onReport: (env) => reports.push(env),
      onActivity: () => {},
      onRosterChanged: () => {},
      onOffline: () => {},
      onQueued: () => {},
      onLog: () => {},
      onError: (err) => {
        throw err;
      },
    },
  });
  await hub.start();
  session = new FakeSession();
  startWorker();
  await hub.waitOnline("api", 4_000);
});

afterEach(() => {
  worker.close();
  hub.close();
});

const delegate = (delegation: string, model?: string) =>
  hub.delegate("api", {
    delegation,
    from: "infra",
    task: `task of ${delegation}`,
    model: model ? { model, scope: "task" } : undefined,
  });

test("delegations run one at a time, in order", async () => {
  delegate("d-1");
  delegate("d-2");
  await until(() => session.sent.length === 1);
  expect(session.sent[0]).toContain("task of d-1");

  await worker.report("d-1", "done", "ok");
  // Reported, but the turn that reported is still running.
  expect(session.sent).toHaveLength(1);
  endTurn();
  await until(() => session.sent.length === 2);
  expect(session.sent[1]).toContain("task of d-2");
  expect(reports).toMatchObject([
    { delegation: "d-1", status: "done", body: "ok" },
  ]);
});

test("a delegation's own model ends with the delegation", async () => {
  delegate("d-1", "p/cheap");
  await until(() => session.sent.length === 1);
  expect(session.model.id).toBe("cheap");
  await worker.report("d-1", "done", "ok");
  expect(session.model.id).toBe("default");
});

test("a model that cannot be used fails the delegation without starting it", async () => {
  delegate("d-1", "p/unknown");
  await until(() => reports.length === 1);
  expect(reports[0]).toMatchObject({ delegation: "d-1", status: "failed" });
  expect(session.sent).toEqual([]);
});

test("a worker that stops without a report is reminded once, then reported as incomplete", async () => {
  delegate("d-1");
  await until(() => session.sent.length === 1);
  expect(await stop("thinking I am done")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("d-1"),
  });
  expect(await stop("still no report")).toBe(undefined);
  expect(reports).toMatchObject([
    { delegation: "d-1", status: "incomplete", body: "still no report" },
  ]);
});

test("a worker that waits for an answer is not reminded", async () => {
  delegate("d-1");
  await until(() => session.sent.length === 1);
  const { thread } = await worker.ask("infra", "which port?");
  expect(await stop("asked")).toBe(undefined);
  hub.sendFromOrchestrator({ kind: "reply", thread, body: "3000" });
  await until(() => session.sent.length === 2);
  expect(await stop("done")).toMatchObject({ continue: true });
});

test("cancelling aborts the active delegation and drops a waiting one", async () => {
  delegate("d-1", "p/cheap");
  delegate("d-2");
  delegate("d-3");
  await until(() => session.sent.length === 1);
  hub.cancel("api", "d-2");
  hub.cancel("api", "d-1");
  await until(() => session.aborted === 1);
  expect(session.model.id).toBe("default");
  endTurn();
  await until(() => session.sent.length === 2);
  expect(session.sent[1]).toContain("task of d-3");
  expect(reports).toEqual([]);
});

test("only the open delegation can be reported", async () => {
  delegate("d-1");
  await until(() => session.sent.length === 1);
  await expect(worker.report("d-9", "done", "x")).rejects.toThrow(
    "unknown delegation d-9; open: d-1",
  );
});

test("a restarted worker is free for new work", async () => {
  delegate("d-1");
  await until(() => session.sent.length === 1);
  worker.close();
  await until(() => !hub.memberInfo("api").online);
  session.idle = true;
  startWorker();
  delegate("d-2");
  await until(() => session.sent.length === 2);
  expect(session.sent[1]).toContain("task of d-2");
});
