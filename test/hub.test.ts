import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { defaultConfig, type FleetConfig } from "../src/config.ts";
import { HubClient } from "../src/hub/client.ts";
import type { Envelope, HubFrame } from "../src/hub/protocol.ts";
import { Hub, type HubHost } from "../src/hub/server.ts";
import { tempDir } from "./tmp.ts";

const base = tempDir();
let count = 0;
let socketPath: string;
let hub: Hub;
let seen: { env: Envelope; mode: string; wake: boolean }[];
let reports: Envelope[];
let offline: string[];
let woken: string[];
const open: { close(): void }[] = [];

const cfg: FleetConfig = {
  ...defaultConfig(),
  rules: ["fleet rule"],
  members: [
    { name: "api", path: "../api", rules: ["api rule"] },
    { name: "web", path: "../web", rules: [] },
  ],
};

function newHub(): Hub {
  const host: HubHost = {
    deliver: (env, mode, wake) => seen.push({ env, mode, wake }),
    onReport: (env) => reports.push(env),
    onActivity: () => {},
    onRosterChanged: () => {},
    onOffline: (name) => offline.push(name),
    onQueued: (name) => woken.push(name),
    onLog: () => {},
    onError: (err) => {
      throw err;
    },
  };
  const created = new Hub({
    socketPath,
    fleet: "f",
    orchestrator: { name: "infra", root: path.join(base, "infra"), pid: 1 },
    getConfig: () => cfg,
    getObserve: () => "wake",
    host,
  });
  open.push(created);
  return created;
}

/** Polls a condition: the two ends talk over a real socket, which fake timers cannot drive. */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

function worker(name: string, fleet = "f") {
  const frames: HubFrame[] = [];
  const client = new HubClient({
    socketPath,
    hello: () => ({
      t: "hello",
      v: 1,
      fleet,
      name,
      pid: 100,
      cwd: "/",
      launch: "inline",
      status: { state: "idle", queued: 0 },
    }),
    onFrame: (frame) => {
      frames.push(frame);
      if (frame.t === "set_model")
        client.modelAck({ requestId: frame.requestId, ok: true });
    },
    onDisconnect: () => {},
    onError: (err) => {
      throw err;
    },
    // The reconnect delay is cut short; the acknowledgement timeout stays.
    timers: {
      setTimeout: (cb, ms) => setTimeout(cb, ms === 2_000 ? 10 : ms),
      clearTimer: (t) => clearTimeout(t),
    },
  });
  open.push(client);
  client.connect();
  const got = <T extends HubFrame["t"]>(t: T) =>
    frames.filter((f): f is Extract<HubFrame, { t: T }> => f.t === t);
  return { client, got };
}

async function online(name: string) {
  const w = worker(name);
  await until(() => w.client.online);
  return w;
}

beforeEach(async () => {
  socketPath = path.join(base, `${count++}`, "hub.sock");
  seen = [];
  reports = [];
  offline = [];
  woken = [];
  hub = newHub();
  expect(await hub.start()).toBe("listening");
});

afterEach(() => {
  for (const item of open.splice(0)) item.close();
});

test("the socket directory is private", () => {
  expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
});

test("welcome carries fleet and member rules", async () => {
  const api = await online("api");
  expect(api.got("welcome")[0]?.rules).toEqual(["fleet rule", "api rule"]);
});

test("a question between workers is delivered, acknowledged and observed", async () => {
  const api = await online("api");
  const web = await online("web");
  const { thread, queued } = await web.client.send({
    kind: "ask",
    to: ["api"],
    body: "ready?",
  });
  expect(queued).toBe(false);
  await until(() => api.got("deliver").length === 1);
  expect(api.got("deliver")[0]?.env).toMatchObject({
    from: "web",
    body: "ready?",
    thread,
  });
  expect(seen).toMatchObject([
    { mode: "observe", wake: true, env: { thread } },
  ]);

  await api.client.send({ kind: "reply", thread, body: "yes" });
  await until(() => web.got("deliver").length === 1);
  expect(web.got("deliver")[0]?.env.body).toBe("yes");
});

test("a change request reaches only the orchestrator and stays pending until answered", async () => {
  const api = await online("api");
  const web = await online("web");
  const { thread } = await web.client.send({
    kind: "change_request",
    target: "api",
    body: "x",
  });
  expect(seen).toMatchObject([
    { mode: "message", env: { kind: "change_request" } },
  ]);
  expect(hub.threadSummaries()).toMatchObject([
    { thread, pendingChangeRequest: true },
  ]);
  hub.sendFromOrchestrator({ kind: "reply", thread, body: "no" });
  expect(hub.threadSummaries()).toMatchObject([
    { thread, pendingChangeRequest: false },
  ]);
  await until(() => web.got("deliver").length === 1);
  expect(api.got("deliver")).toEqual([]);
});

test("a refused message rejects with the reason", async () => {
  const web = await online("web");
  await expect(
    web.client.send({ kind: "tell", to: ["api"], body: "x" }),
  ).rejects.toThrow("only the orchestrator can tell");
});

test("an oversized message fails without dropping the connection", async () => {
  const web = await online("web");
  const body = "x".repeat(2_000_000);
  await expect(
    web.client.send({ kind: "ask", to: ["infra"], body }),
  ).rejects.toThrow("too large");
  await web.client.send({
    kind: "ask",
    to: ["infra"],
    body: "x".repeat(900_000),
  });
  expect(seen[0]?.env.body.length).toBe(900_000);
});

test("messages for an offline worker arrive when it connects", async () => {
  expect(
    hub.sendFromOrchestrator({ kind: "tell", to: ["api"], body: "later" })
      .queued,
  ).toBe(true);
  hub.delegate("api", { delegation: "d-1", from: "infra", task: "t1" });
  hub.delegate("api", { delegation: "d-2", from: "infra", task: "t2" });
  hub.cancel("api", "d-1");
  const api = await online("api");
  await until(() => api.got("delegate").length === 1);
  expect(api.got("deliver")[0]?.env.body).toBe("later");
  expect(api.got("delegate")[0]?.delegation).toBe("d-2");
});

test("strangers, other fleets and duplicates are rejected", async () => {
  await online("api");
  const cases = [
    { w: worker("api"), reason: "duplicate connection for api" },
    { w: worker("nope"), reason: "unknown member nope" },
    { w: worker("web", "other"), reason: "wrong fleet" },
  ];
  for (const { w, reason } of cases) {
    await until(() => w.got("reject").length > 0);
    expect(w.got("reject")[0]?.reason).toBe(reason);
    expect(w.client.online).toBe(false);
  }
});

test("a worker reconnects to a new hub and is offline in between", async () => {
  const api = await online("api");
  hub.close();
  await until(() => !api.client.online);
  await expect(
    api.client.send({ kind: "ask", to: ["infra"], body: "x" }),
  ).rejects.toThrow("offline");
  hub = newHub();
  await hub.start();
  await hub.waitOnline("api", 4_000);
  expect(hub.memberInfo("api").online).toBe(true);
});

test("a disconnect frees the name and is reported", async () => {
  const api = await online("api");
  api.client.close();
  await until(() => !hub.memberInfo("api").online);
  expect(offline).toEqual(["api"]);
  await online("api");
});

test("reports go to the report handler", async () => {
  const api = await online("api");
  await api.client.send({
    kind: "report",
    delegation: "d-1",
    status: "done",
    body: "ok",
  });
  expect(reports).toMatchObject([
    { from: "api", delegation: "d-1", status: "done" },
  ]);
  expect(seen).toEqual([]);
});

test("setModel resolves with the worker's answer, and fails fast when it is offline", async () => {
  expect(await hub.setModel("api", { scope: "session" })).toMatchObject({
    error: "offline",
  });
  await online("api");
  expect(await hub.setModel("api", { scope: "session" })).toMatchObject({
    ok: true,
  });
});

test("waitOnline ends on timeout and on abort", async () => {
  await expect(hub.waitOnline("api", 10)).rejects.toThrow("timeout");
  const abort = new AbortController();
  const waiting = hub.waitOnline("api", 5_000, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toThrow("cancelled");
});

test("a second hub on the same socket is refused and does not disturb the first", async () => {
  expect(await newHub().start()).toBe("taken");
  await online("api");
});

test("a socket file left by a dead process is replaced", async () => {
  hub.close();
  const script = `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`;
  await Bun.spawn([process.execPath, "-e", script]).exited;
  expect(fs.existsSync(socketPath)).toBe(true);
  hub = newHub();
  expect(await hub.start()).toBe("listening");
});

test("a peer that floods without a newline is dropped", async () => {
  const errors: unknown[] = [];
  hub.close();
  hub = new Hub({
    socketPath,
    fleet: "f",
    orchestrator: { name: "infra", root: base, pid: 1 },
    getConfig: () => cfg,
    getObserve: () => "wake",
    host: {
      deliver: () => {},
      onReport: () => {},
      onQueued: () => {},
      onActivity: () => {},
      onRosterChanged: () => {},
      onOffline: () => {},
      onLog: () => {},
      onError: (err) => errors.push(err),
    },
  });
  open.push(hub);
  await hub.start();
  const socket = net.connect(socketPath);
  const closed = new Promise((resolve) => socket.on("close", resolve));
  socket.on("error", () => {});
  socket.write("x".repeat(1_100_000));
  await closed;
  expect(String(errors[0])).toContain("frame too large");
});

test("a message wakes the sleeping worker it is for, but news for everyone does not", async () => {
  const web = await online("web");
  await web.client.send({ kind: "ask", to: ["api"], body: "ready?" });
  expect(woken).toEqual(["api"]);
  hub.sendFromOrchestrator({ kind: "tell", to: ["all"], body: "freeze" });
  expect(woken).toEqual(["api"]);
  const api = await online("api");
  await until(() => api.got("deliver").length === 2);
});
