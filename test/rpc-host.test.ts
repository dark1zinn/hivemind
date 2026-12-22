import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import {
  type RpcEvent,
  RpcWorkerProcess,
  type UiRequest,
} from "../src/inline/rpc-host.ts";

const fixture = path.join(import.meta.dir, "fixtures/fake-rpc.ts");
const running: RpcWorkerProcess[] = [];

function spawn(mode = "", argv = [process.execPath, fixture]) {
  const events: RpcEvent[] = [];
  const requests: UiRequest[] = [];
  const waiting: { type: string; resolve(event: RpcEvent): void }[] = [];
  const proc = new RpcWorkerProcess({
    argv,
    cwd: import.meta.dir,
    env: { ...(process.env as Record<string, string>), FAKE_MODE: mode },
    onEvent: (event) => {
      events.push(event);
      for (const waiter of waiting.splice(0)) {
        if (waiter.type === event.type) waiter.resolve(event);
        else waiting.push(waiter);
      }
    },
    onUiRequest: (request) => {
      requests.push(request);
      proc.respondUi(request.id, { confirmed: true });
    },
  });
  running.push(proc);
  const next = (type: string) => {
    const { promise, resolve } = Promise.withResolvers<RpcEvent>();
    waiting.push({ type, resolve });
    return promise;
  };
  return { proc, events, requests, next };
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((proc) => proc.stop(0, 0)));
});

test("runs a prompt and reports its events in order", async () => {
  const { proc, events, next } = spawn();
  await proc.start();
  const done = next("agent_end");
  await proc.command({ type: "prompt", message: "hi" });
  await done;
  expect(events.map((e) => e.type)).toEqual([
    "agent_start",
    "message_end",
    "agent_end",
  ]);
});

test("answers a dialog", async () => {
  const { proc, requests, next } = spawn();
  await proc.start();
  const answered = next("message_end");
  await proc.command({ type: "prompt", message: "ask" });
  expect(JSON.stringify(await answered)).toContain("confirmed=true");
  expect(requests).toMatchObject([{ method: "confirm", title: "Sure?" }]);
});

test("a refused command rejects with the session's error", async () => {
  const { proc } = spawn();
  await proc.start();
  await expect(proc.command({ type: "nope" })).rejects.toThrow(
    "no such command",
  );
});

test("stop ends the process cleanly and rejects what was in flight", async () => {
  const { proc } = spawn();
  await proc.start();
  const hanging = proc.command({ type: "hang" });
  hanging.catch(() => {});
  await proc.stop();
  expect(await proc.exited).toMatchObject({ code: 0 });
  await expect(hanging).rejects.toThrow("worker exited");
  await expect(proc.command({ type: "prompt" })).rejects.toThrow(
    "worker exited",
  );
});

test("stop kills a process that ignores the end of its input and SIGTERM", async () => {
  const { proc } = spawn("stubborn");
  await proc.start();
  await proc.stop(50, 50);
  expect(await proc.exited).toMatchObject({ code: null });
});

test("start reports a process that dies early, with its stderr", async () => {
  const { proc } = spawn("crash");
  await expect(proc.start()).rejects.toThrow(/code 3 before ready: boom/);
});

test("start reports a command that does not exist", async () => {
  const { proc } = spawn("", ["omp-does-not-exist"]);
  await expect(proc.start()).rejects.toThrow("omp-does-not-exist");
  expect(await proc.exited).toMatchObject({ code: null });
});
