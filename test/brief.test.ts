import { expect, test } from "bun:test";
import type { ContextEvent } from "@oh-my-pi/pi-coding-agent";
import { withBrief } from "../src/brief.ts";

const nativeSummary = {
  role: "compactionSummary",
  providerPayload: { type: "anthropicCompaction" },
};
const textSummary = { role: "compactionSummary" };
const user = { role: "user" };
const assistant = { role: "assistant" };
const toolResult = { role: "toolResult" };

/** Roles in request order, with the brief as `BRIEF`. */
function order(...messages: object[]): string[] {
  const result = withBrief(messages as ContextEvent["messages"], "brief");
  return result.map((m) => (m.role === "custom" ? "BRIEF" : m.role));
}

test("the brief opens a history that was never compacted", () => {
  expect(order()).toEqual(["BRIEF"]);
  expect(order(user, assistant)).toEqual(["BRIEF", "user", "assistant"]);
});

test("a compaction summary stays first", () => {
  for (const summary of [nativeSummary, textSummary]) {
    expect(order(summary)).toEqual(["compactionSummary", "BRIEF"]);
    expect(order(summary, user, assistant)).toEqual([
      "compactionSummary",
      "BRIEF",
      "user",
      "assistant",
    ]);
  }
});

test("a turn kept right after a native summary is not split from it or its results", () => {
  expect(
    order(nativeSummary, assistant, toolResult, toolResult, assistant, user),
  ).toEqual([
    "compactionSummary",
    "assistant",
    "toolResult",
    "toolResult",
    "BRIEF",
    "assistant",
    "user",
  ]);
});
