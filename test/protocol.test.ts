import { expect, test } from "bun:test";
import { LineDecoder, MAX_FRAME_BYTES } from "../src/hub/protocol.ts";

test("reassembles a frame split inside a multi-byte character", () => {
  const bytes = Buffer.from('{"a":"é"}\n');
  const cut = bytes.indexOf(0xc3) + 1;
  const decoder = new LineDecoder();
  expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
  expect(decoder.push(bytes.subarray(cut))).toEqual([{ a: "é" }]);
});

test("returns every frame of one chunk and keeps the remainder", () => {
  const decoder = new LineDecoder();
  expect(decoder.push('{"a":1}\n\n{"a":2}\n{"a"')).toEqual([
    { a: 1 },
    { a: 2 },
  ]);
  expect(decoder.push(":3}\n")).toEqual([{ a: 3 }]);
});

test("skips lines that are not JSON", () => {
  expect(new LineDecoder().push('warning: x\n{"a":1}\n')).toEqual([{ a: 1 }]);
});

test("throws once a line passes the limit, across chunks", () => {
  const decoder = new LineDecoder();
  decoder.push("x".repeat(MAX_FRAME_BYTES));
  expect(() => decoder.push("x")).toThrow("frame too large");
});
