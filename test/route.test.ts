import { describe, expect, test } from "bun:test";
import type { Draft } from "../src/hub/protocol.ts";
import { route, type RouteContext } from "../src/hub/route.ts";

const ctx: RouteContext = {
  orchestrator: "infra",
  members: new Set(["api", "web", "audio"]),
  threads: new Map([
    ["t-peers", { participants: new Set(["api", "web"]) }],
    ["t-orch", { participants: new Set(["infra", "web"]) }],
    ["t-gone", { participants: new Set(["web", "removed"]) }],
  ]),
  observe: "wake",
};
const send = (sender: string, draft: Omit<Draft, "body">, context = ctx) =>
  route({ body: "x", ...draft }, sender, context);

describe("workers", () => {
  test("cannot instruct", () => {
    expect(send("web", { kind: "tell", to: ["api"] })).toEqual({
      ok: false,
      error: "only the orchestrator can tell",
    });
  });

  test("a question to a peer opens a thread the orchestrator observes", () => {
    const routed = send("web", { kind: "ask", to: ["api"] });
    expect(routed).toMatchObject({
      ok: true,
      env: { to: ["api"] },
      observe: { wake: true },
    });
    const silent = send(
      "web",
      { kind: "ask", to: ["api"] },
      { ...ctx, observe: "silent" },
    );
    expect(silent).toMatchObject({ ok: true, observe: { wake: false } });
  });

  test("a message that reaches the orchestrator is not observed as well", () => {
    const routed = send("web", { kind: "ask", to: ["orchestrator", "api"] });
    expect(routed).toMatchObject({ ok: true, env: { to: ["infra", "api"] } });
    expect(routed).not.toHaveProperty("observe");
  });

  test("a reply goes to the other participants of its thread", () => {
    expect(send("api", { kind: "reply", thread: "t-peers" })).toMatchObject({
      env: { to: ["web"], thread: "t-peers" },
    });
    expect(send("web", { kind: "reply", thread: "t-orch" })).toMatchObject({
      env: { to: ["infra"] },
    });
  });

  test("cannot reply to an unknown thread, one they are not in, or one with nobody left", () => {
    expect(send("api", { kind: "reply", thread: "t-nope" })).toMatchObject({
      ok: false,
    });
    expect(send("audio", { kind: "reply", thread: "t-peers" })).toMatchObject({
      error: "you are not part of thread t-peers",
    });
    expect(send("web", { kind: "reply", thread: "t-gone" })).toMatchObject({
      ok: false,
    });
  });

  test("change requests and reports reach only the orchestrator, whatever `to` says", () => {
    expect(
      send("web", { kind: "change_request", target: "api", to: ["api"] }),
    ).toMatchObject({
      env: { to: ["infra"], target: "api" },
    });
    expect(
      send("web", { kind: "report", delegation: "d-1", to: ["api"] }),
    ).toMatchObject({
      env: { to: ["infra"] },
    });
  });

  test("a change request needs a known target other than the sender", () => {
    expect(
      send("web", { kind: "change_request", target: "nope" }),
    ).toMatchObject({ ok: false });
    expect(
      send("web", { kind: "change_request", target: "web" }),
    ).toMatchObject({ ok: false });
  });

  test("cannot broadcast or address strangers or themselves", () => {
    for (const to of ["all", "nope", "web"]) {
      expect(send("web", { kind: "ask", to: [to] })).toMatchObject({
        ok: false,
      });
    }
  });
});

describe("orchestrator", () => {
  test("`all` reaches every member", () => {
    expect(send("infra", { kind: "tell", to: ["all"] })).toMatchObject({
      env: { to: ["api", "web", "audio"] },
    });
  });

  test("stepping into a peer thread is marked as an intervention", () => {
    expect(send("infra", { kind: "tell", thread: "t-peers" })).toMatchObject({
      env: { to: ["api", "web"], intervention: true },
    });
  });

  test("answering in its own thread is not", () => {
    const routed = send("infra", { kind: "reply", thread: "t-orch" });
    expect(routed).toMatchObject({ env: { to: ["web"] } });
    expect(routed).not.toHaveProperty("env.intervention");
  });
});
