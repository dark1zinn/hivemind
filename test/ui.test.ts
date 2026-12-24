import { describe, expect, test } from "bun:test";
import { LineEditor } from "../src/ui/line-editor.ts";
import { widgetLines, type WorkerView } from "../src/ui/widget.ts";

const theme = { fg: (_color: string, text: string) => text };
const worker = (name: string, over: Partial<WorkerView>): WorkerView => ({
  name,
  path: `/x/${name}`,
  launch: "inline",
  state: "sleeping",
  needsAnswer: false,
  ...over,
});
const workers = [
  worker("api", {
    state: "running",
    model: "p/m · high",
    activity: "bash",
    delegation: "d-1",
  }),
  worker("audio", {}),
  worker("web", { state: "idle", needsAnswer: true }),
  worker("docs", { state: "not started" }),
];
const view = { fleet: "infra", observe: "wake" as const, workers };

describe("worker list", () => {
  test("full: a row per worker", () => {
    expect(widgetLines(theme, "full", view)).toEqual([
      "⬡ hivemind · infra · 2/4 awake · observe: wake",
      "  ● api   running p/m · high ▸ bash d-1",
      "  ☾ audio sleeping",
      "  ? web   idle ▸ needs your answer",
      "  · docs  not started",
    ]);
  });

  test("compact: one line, naming only the workers that are up", () => {
    expect(widgetLines(theme, "compact", view)).toEqual([
      "⬡ ● api  ? web · 2 sleeping",
    ]);
    const resting = { ...view, workers: [worker("api", {})] };
    expect(widgetLines(theme, "compact", resting)).toEqual(["⬡ 1 sleeping"]);
  });

  test("hidden, or without members: nothing", () => {
    expect(widgetLines(theme, "hidden", view)).toEqual([]);
    expect(widgetLines(theme, "full", { ...view, workers: [] })).toEqual([]);
  });
});

describe("message field", () => {
  const typed = (text: string, ...keys: string[]) => {
    const editor = new LineEditor();
    editor.insert(text);
    for (const key of keys) editor.key(key);
    return editor;
  };

  test("inserts at the caret and deletes around it", () => {
    const editor = typed("hello world", "home", "right");
    editor.insert("i, h");
    expect(editor.text).toBe("hi, hello world");
    expect(typed("abc", "left", "backspace").text).toBe("ac");
    expect(typed("abc", "home", "delete").text).toBe("bc");
    expect(typed("abc", "home", "backspace").text).toBe("abc");
    expect(typed("fix the  tests", "ctrl+w").text).toBe("fix the  ");
    expect(typed("abc", "left", "ctrl+u").text).toBe("c");
  });

  test("treats an emoji as one character", () => {
    expect(typed("a👩‍💻", "backspace").text).toBe("a");
  });

  test("leaves other keys to the hub", () => {
    expect(new LineEditor().key("pageUp")).toBe(false);
  });

  test("shows the part around the caret in the cells it has", () => {
    expect(typed("abcdefgh").view(5)).toEqual({ text: "efgh", caret: 4 });
    expect(typed("abcdefgh", "home").view(5)).toEqual({
      text: "abcd",
      caret: 0,
    });
    expect(typed("a\nb").view(9)).toEqual({ text: "a⏎b", caret: 3 });
    expect(typed("日本語").view(5)).toEqual({ text: "本語", caret: 4 });
  });
});
