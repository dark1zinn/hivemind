import { expect, test } from "bun:test";
import { Transcript } from "../src/transcript.ts";

const say = (role: string, text: string, timestamp: number) => ({
  role,
  content: [{ type: "text", text }],
  timestamp,
});
const call = (id: string, name: string, args: object, timestamp: number) => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name, arguments: args }],
  timestamp,
});
const result = (toolCallId: string, isError: boolean, text = "") => ({
  role: "toolResult",
  toolCallId,
  isError,
  content: [{ type: "text", text }],
  timestamp: 99,
});
const texts = (transcript: Transcript) =>
  transcript.items.map((item) => item.text);

test("saved history goes in front of live messages, without repeating the overlap", () => {
  const transcript = new Transcript();
  transcript.add(say("user", "two", 2));
  transcript.add(say("assistant", "three", 3));
  transcript.load([say("user", "one", 1), say("user", "two", 2)]);
  expect(texts(transcript)).toEqual(["one", "two", "three"]);
  transcript.load([say("user", "one", 1), say("user", "two", 2)]);
  expect(texts(transcript)).toEqual(["one", "two", "three"]);
});

test("a tool call shows its intent, and then how it ended", () => {
  const transcript = new Transcript();
  transcript.add(call("a", "bash", { i: "Running tests", command: "x" }, 1));
  transcript.add(call("b", "bash", { command: "make\nall" }, 2));
  expect(transcript.items).toMatchObject([
    { kind: "tool", text: "bash: Running tests" },
    { kind: "tool", text: "bash: make" },
  ]);
  transcript.add(result("b", true, "exit 2\nmore"));
  transcript.add(result("a", false));
  expect(transcript.items).toMatchObject([
    { text: "bash: Running tests", outcome: "ok" },
    { text: "bash: make — exit 2", outcome: "failed" },
  ]);
});

test("a result that is both live and saved is applied once", () => {
  const transcript = new Transcript();
  const failing = call("a", "bash", { command: "make" }, 1);
  transcript.add(failing);
  transcript.add(result("a", true, "boom"));
  transcript.load([failing, result("a", true, "boom")]);
  expect(texts(transcript)).toEqual(["bash: make — boom"]);
});

test("unchanged items keep their identity, so the view does not redraw them", () => {
  const transcript = new Transcript();
  transcript.add(say("assistant", "one", 1));
  const [before] = transcript.items;
  transcript.add(say("assistant", "two", 2));
  expect(transcript.items[0]).toBe(before);
});

test("fleet messages show their card, and hidden ones stay hidden", () => {
  const transcript = new Transcript();
  const custom = (display: boolean) => ({
    role: "custom",
    customType: "hivemind:message",
    content: "<hivemind>markup</hivemind>",
    details: { from: "web", kind: "ask", body: "Which port?" },
    display,
  });
  transcript.add(custom(false));
  expect(transcript.items).toEqual([]);
  transcript.add(custom(true));
  expect(texts(transcript)).toEqual(["web · ask\nWhich port?"]);
});

test("only the most recent part of a long conversation is kept", () => {
  const transcript = new Transcript();
  transcript.load(
    Array.from({ length: 1_000 }, (_, i) => say("user", `m${i}`, i)),
  );
  expect(transcript.items.length).toBeLessThan(1_000);
  expect(transcript.items.at(-1)?.text).toBe("m999");
});
