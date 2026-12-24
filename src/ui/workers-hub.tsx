/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  createRoot,
  For,
  type JSXNode,
  type KeyEvent,
  signal,
  type UiNode,
} from "@oh-my-pi/pi-tui";
import {
  type Block,
  defineRolePainter,
  type PaintContext,
} from "@oh-my-pi/pi-tui/term/paint";
import type { OrchestratorRuntime } from "../orchestrator/runtime.ts";
import { LIST_VIEWS, savePreference } from "../preferences.ts";
import { state } from "../state.ts";
import { isAwake } from "../status.ts";
import type { TranscriptItem } from "../transcript.ts";
import { LineEditor } from "./line-editor.ts";
import { awakeCount, STATE_LOOK, type WorkerView } from "./widget.ts";

const HUB_KEY = "alt+h";

const ROLE = "omp-hivemind.hub";
const PROMPT = "❯ ";
const SCROLL_LINES = 3;

interface Span {
  t: string;
  s?: string;
}

/** What the painter needs besides the nodes. */
type HubLook = {
  /** List: the row to keep in view. */
  selected?: number;
  /** Conversation: lines scrolled up from its end. */
  scrollBack?: number;
  onScrollLimit(limit: number): void;
  /** Caret cell in the message field, which is the last row but one. */
  caret?: number;
};

/** Header on top, message field and hints at the bottom, and as much of the body as fits between. */
function paintHub(node: UiNode, cx: PaintContext): Block {
  // Only the hub's own root node has this role, and it always sets `term`.
  const { term: look } = node.props() as { term: HubLook };
  const [head, body, foot] = node.children();
  if (!head || !body || !foot) return { rows: [] };
  const top = cx.paint(head, cx.width).rows;
  const bottom = cx.paint(foot, cx.width).rows;
  const height = cx.height ?? top.length + bottom.length;
  const room = Math.max(0, height - top.length - bottom.length);

  const lines: string[] = [];
  let selectedAt = 0;
  body.children().forEach((child, index) => {
    if (index === look.selected) selectedAt = lines.length;
    lines.push(...cx.paint(child, cx.width).rows);
  });
  const limit = Math.max(0, lines.length - room);
  look.onScrollLimit(limit);
  const start =
    look.scrollBack === undefined
      ? Math.min(limit, Math.max(0, selectedAt - Math.floor(room / 2)))
      : limit - Math.min(limit, look.scrollBack);
  const shown = lines.slice(start, start + room);
  while (shown.length < room) shown.push("");

  const rows = [...top, ...shown, ...bottom];
  return look.caret === undefined
    ? { rows }
    : { rows, cursor: { row: rows.length - 2, col: look.caret } };
}

defineRolePainter("col", ROLE, paintHub);

function workerSpans(worker: WorkerView, width: number): Span[] {
  const { name, state: now, launch, model, needsAnswer } = worker;
  const { mark, style } = STATE_LOOK[now];
  const facts = [isAwake(now) && launch === "terminal" && "own terminal", model]
    .filter(Boolean)
    .join(" · ");
  return [
    { t: needsAnswer ? "?" : mark, s: needsAnswer ? "warning" : style },
    { t: ` ${name.padEnd(width)}  `, s: isAwake(now) ? "strong" : "dim" },
    { t: now.padEnd(12), s: style },
    { t: facts, s: "muted" },
  ];
}

function workerDetail(worker: WorkerView): Span[] {
  const { needsAnswer, task, delegation, activity, path } = worker;
  if (needsAnswer) return [{ t: "waits for your answer", s: "warning" }];
  const doing = [task ?? delegation, activity].filter(Boolean).join(" ▸ ");
  return [{ t: doing || path, s: "dim" }];
}

function Item(props: { item: TranscriptItem }): JSXNode {
  const { kind, text, outcome } = props.item;
  if (kind === "agent") {
    return (
      <col>
        <md text={text} />
        <text text=" " />
      </col>
    );
  }
  if (kind === "tool") {
    const [mark, style] =
      outcome === "failed"
        ? ["✗", "error"]
        : outcome === "ok"
          ? ["✓", "success"]
          : ["…", "warning"];
    return (
      <text
        spans={[
          { t: `  ${mark} `, s: style },
          { t: text, s: "muted" },
        ]}
        wrap="none"
      />
    );
  }
  const user = kind === "user";
  return (
    <col>
      <text
        spans={[
          { t: user ? PROMPT : "⬡ ", s: "accent" },
          { t: text, s: user ? "strong" : "muted" },
        ]}
        wrap="word"
      />
      <text text=" " />
    </col>
  );
}

/** State and keys of an open hub; `revision` changes whenever something it shows did. */
class HubScreen {
  readonly revision = signal(0);
  readonly #rt: OrchestratorRuntime;
  readonly #cwd: string;
  readonly #close: () => void;
  readonly #draft = new LineEditor();
  #selected = 0;
  #open: string | undefined;
  #scrollBack = 0;
  #scrollLimit = 0;
  #notice: Span[] = [];
  /** Busy worker a second `s` stops anyway. */
  #confirmStop: string | undefined;

  constructor(rt: OrchestratorRuntime, cwd: string, close: () => void) {
    this.#rt = rt;
    this.#cwd = cwd;
    this.#close = close;
    rt.onChange = () => this.#changed();
  }

  dispose(): void {
    this.#rt.onChange = undefined;
    this.#leave();
  }

  get workers(): WorkerView[] {
    this.revision();
    return this.#rt.workerViews();
  }

  /** The conversation on screen; `undefined` while the list is. */
  get items(): TranscriptItem[] | undefined {
    this.revision();
    return this.#open === undefined
      ? undefined
      : this.#rt.transcript(this.#open).items;
  }

  get head(): Span[] {
    const { workers } = this;
    const open = workers.find((w) => w.name === this.#open);
    const title = [
      { t: " ⬡ Workers", s: "accent strong" },
      { t: ` · ${this.#rt.name} · ${awakeCount(workers)}`, s: "muted" },
    ];
    if (!open) return title;
    const doing = open.activity ? ` ▸ ${open.activity}` : "";
    return [
      { t: " ", s: "muted" },
      ...workerSpans(open, open.name.length),
      { t: doing, s: "muted" },
    ];
  }

  get notice(): Span[] {
    const waiting = this.workers.filter((w) => w.needsAnswer);
    if (waiting.length === 0) return this.#notice;
    const names = waiting.map((w) => w.name).join(", ");
    return [
      {
        t: `${names} waits for your answer: close the hub to see it`,
        s: "warning",
      },
    ];
  }

  get hints(): string {
    this.revision();
    return this.#open === undefined
      ? "↑↓ select · ⏎ open · w wake · s sleep · c list view · f go to terminal · esc close"
      : "⏎ send · pgup/pgdn scroll · esc back · alt+h close";
  }

  look(width: number): HubLook {
    this.revision();
    const onScrollLimit = (limit: number) => {
      this.#scrollLimit = limit;
    };
    if (this.#open === undefined)
      return { selected: this.#selected, onScrollLimit };
    return {
      scrollBack: this.#scrollBack,
      onScrollLimit,
      caret: 1 + PROMPT.length + this.#field(width).caret,
    };
  }

  input(width: number): Span[] {
    this.revision();
    if (this.#open === undefined) return [];
    const { text } = this.#field(width);
    return [
      { t: ` ${PROMPT}`, s: "accent" },
      text ? { t: text } : { t: `Message ${this.#open}`, s: "dim" },
    ];
  }

  key(key: KeyEvent): boolean {
    if (key.kind === "release") return true;
    if (key.id === HUB_KEY || key.id === "ctrl+c") this.#close();
    else if (this.#open === undefined) this.#listKey(key.id);
    else this.#conversationKey(key, this.#open);
    this.#changed();
    return true;
  }

  paste(text: string): boolean {
    if (this.#open !== undefined) this.#draft.insert(text);
    this.#changed();
    return true;
  }

  #field(width: number) {
    return this.#draft.view(width - PROMPT.length - 2);
  }

  #changed(): void {
    this.revision.set(this.revision.peek() + 1);
  }

  #say(text: string, s: string): void {
    this.#notice = text ? [{ t: text, s }] : [];
    this.#changed();
  }

  /** Runs an action and shows what became of it. */
  #act(progress: string, action: () => Promise<unknown>): void {
    this.#say(progress, "muted");
    action().then(
      () => this.#say("", "muted"),
      (err: Error) => this.#say(err.message, "error"),
    );
  }

  #listKey(id: string): void {
    const workers = this.#rt.workerViews();
    const worker = workers[this.#selected];
    const confirmed = this.#confirmStop;
    this.#confirmStop = undefined;
    switch (id) {
      case "up":
      case "k":
        this.#selected = Math.max(0, this.#selected - 1);
        break;
      case "down":
      case "j":
        this.#selected = Math.min(workers.length - 1, this.#selected + 1);
        break;
      case "enter":
        if (worker) this.#enter(worker.name);
        break;
      case "w":
        if (worker)
          this.#act(`Waking ${worker.name}…`, () =>
            this.#rt.launch(worker.name),
          );
        break;
      case "s":
        if (worker) this.#sleep(worker.name, confirmed === worker.name);
        break;
      case "f":
        if (worker)
          this.#act("", async () => {
            await this.#rt.focusTerminal(worker.name);
            this.#close();
          });
        break;
      case "c":
        this.#act("", () => this.#cycleList());
        break;
      case "escape":
      case "q":
        this.#close();
        break;
      default:
        break;
    }
  }

  #sleep(name: string, force: boolean): void {
    const work = this.#rt.openWork(name);
    if (work && !force) {
      this.#confirmStop = name;
      this.#say(
        `${name} is ${work.label}; press s again to stop it`,
        "warning",
      );
      return;
    }
    this.#act(`Putting ${name} to sleep…`, () => this.#rt.stopWorker(name));
  }

  /** The list above the input: full, compact, hidden, and round again. */
  async #cycleList(): Promise<void> {
    const at = LIST_VIEWS.indexOf(this.#rt.preferences.workerList);
    const next = LIST_VIEWS[(at + 1) % LIST_VIEWS.length] ?? "full";
    await savePreference(this.#cwd, "workerList", next);
    await this.#rt.reloadPreferences();
    // Replaced by the empty notice of a finished action otherwise.
    queueMicrotask(() =>
      this.#say(`Worker list above the input: ${next}`, "muted"),
    );
  }

  #enter(name: string): void {
    this.#open = name;
    this.#scrollBack = 0;
    this.#rt.transcript(name).onChange = () => this.#changed();
    this.#act("Loading the conversation…", () => this.#rt.loadTranscript(name));
  }

  #leave(): void {
    if (this.#open === undefined) return;
    this.#rt.transcript(this.#open).onChange = undefined;
    this.#open = undefined;
    this.#draft.clear();
    this.#notice = [];
  }

  #conversationKey({ id, text }: KeyEvent, name: string): void {
    const page = 10 * SCROLL_LINES;
    const scroll = (lines: number) => {
      const from = Math.min(this.#scrollBack, this.#scrollLimit);
      this.#scrollBack = Math.max(0, Math.min(this.#scrollLimit, from + lines));
    };
    if (id === "escape") this.#leave();
    else if (id === "up") scroll(SCROLL_LINES);
    else if (id === "down") scroll(-SCROLL_LINES);
    else if (id === "pageUp") scroll(page);
    else if (id === "pageDown") scroll(-page);
    else if (id === "shift+enter" || id === "ctrl+j") this.#draft.insert("\n");
    else if (id === "enter") this.#send(name);
    else if (!this.#draft.key(id) && text) this.#draft.insert(text);
  }

  #send(name: string): void {
    const message = this.#draft.text.trim();
    if (!message) return;
    this.#draft.clear();
    this.#scrollBack = 0;
    const awake = isAwake(
      this.#rt.workerViews().find((w) => w.name === name)?.state ?? "missing",
    );
    this.#act(awake ? "Sending…" : `Waking ${name}…`, async () => {
      try {
        await this.#rt.prompt(name, message);
      } catch (err) {
        // Not lost: the user can send it again, unless they typed something new.
        if (!this.#draft.text) this.#draft.insert(message);
        throw err;
      }
    });
  }
}

function WorkerRow(props: {
  screen: HubScreen;
  worker: WorkerView;
  selected: () => boolean;
}): JSXNode {
  const { screen, worker, selected } = props;
  const width = () => Math.max(...screen.workers.map((w) => w.name.length));
  return (
    <col>
      <text
        spans={() => [
          { t: selected() ? " ❯ " : "   ", s: "accent" },
          ...workerSpans(worker, width()),
        ]}
        wrap="none"
      />
      <text spans={[{ t: "     " }, ...workerDetail(worker)]} wrap="none" />
    </col>
  );
}

function HubView(props: { screen: HubScreen; columns: () => number }): JSXNode {
  const { screen, columns } = props;
  return (
    <col
      role={ROLE}
      term={() => screen.look(columns())}
      onKey={(key: KeyEvent) => screen.key(key)}
      onPaste={({ text }: { text: string }) => screen.paste(text)}
    >
      <col>
        <text spans={() => screen.head} wrap="none" />
        <text text=" " />
      </col>
      <col>
        <For each={() => screen.items ?? []}>
          {(item) => <Item item={item} />}
        </For>
        <For each={() => (screen.items ? [] : screen.workers)}>
          {(worker, index) => (
            <WorkerRow
              screen={screen}
              worker={worker}
              selected={() => index() === screen.look(0).selected}
            />
          )}
        </For>
      </col>
      <col>
        <text spans={() => [{ t: " " }, ...screen.notice]} wrap="none" />
        <text spans={() => screen.input(columns())} wrap="none" />
        <text spans={() => [{ t: ` ${screen.hints}`, s: "dim" }]} wrap="none" />
      </col>
    </col>
  );
}

/** Opens the workers hub over the whole screen, or closes it when it is open. */
export async function toggleWorkersHub(
  ctx: ExtensionContext,
  rt: OrchestratorRuntime,
): Promise<void> {
  if (state.closeHub) {
    state.closeHub();
    return;
  }
  let dispose = () => {};
  try {
    await ctx.ui.custom<void>(
      (ui, _theme, _keys, done) => {
        const close = () => done(undefined);
        state.closeHub = close;
        const screen = new HubScreen(rt, ctx.cwd, close);
        // omp takes the finished view, so what keeps it up to date needs an owner of its own.
        return createRoot((disposeRoot) => {
          dispose = () => {
            screen.dispose();
            disposeRoot();
          };
          return <HubView screen={screen} columns={() => ui.size().columns} />;
        });
      },
      { overlay: true, fullscreen: true },
    );
  } finally {
    state.closeHub = undefined;
    dispose();
  }
}
