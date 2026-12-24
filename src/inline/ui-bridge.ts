import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { RpcWorkerProcess, UiAnswer, UiRequest } from "./rpc-host.ts";

const CANCELLED: UiAnswer = { cancelled: true };

type Dialog = (
  ui: ExtensionContext["ui"],
  signal: AbortSignal,
) => Promise<UiAnswer>;

function dialogFor(worker: string, request: UiRequest): Dialog | undefined {
  const title = "title" in request ? `⬡ ${worker}: ${request.title}` : "";
  const asValue = (value: string | undefined): UiAnswer =>
    value === undefined ? CANCELLED : { value };

  switch (request.method) {
    case "select": {
      const {
        options,
        optionDetails,
        initialIndex,
        selectionMarker,
        checkedIndices,
      } = request;
      const { markableCount, approval, timeout } = request;
      const items = options.map((label, i) => {
        const description = optionDetails?.[i]?.description;
        return description ? { label, description } : label;
      });
      return async (ui, signal) =>
        asValue(
          await ui.select(title, items, {
            signal,
            timeout,
            initialIndex,
            selectionMarker,
            checkedIndices,
            markableCount,
            approval,
          }),
        );
    }
    case "confirm": {
      const { message, timeout } = request;
      return async (ui, signal) => ({
        confirmed: await ui.confirm(title, message, { signal, timeout }),
      });
    }
    case "input": {
      const { placeholder, timeout, secret } = request;
      return async (ui, signal) =>
        asValue(
          await ui.input(title, placeholder, { signal, timeout, secret }),
        );
    }
    case "editor": {
      const { prefill } = request;
      return async (ui, signal) =>
        asValue(await ui.editor(title, prefill, { signal }));
    }
    case "form": {
      const { html, timeout } = request;
      return async (ui, signal) => {
        const result = await ui.formDialog?.(html, { signal, timeout });
        return result ? { data: result.data } : CANCELLED;
      };
    }
    case "ask":
      return () => Promise.resolve(CANCELLED);
    default:
      return undefined;
  }
}

/** Dialogs of all workers take turns: the orchestrator's terminal shows one at a time. */
let turn: Promise<unknown> = Promise.resolve();

/** Shows one worker's dialogs and warnings in the orchestrator's UI. */
export class UiBridge {
  readonly #worker: string;
  readonly #context: () => ExtensionContext;
  readonly #onChange: () => void;
  readonly #open = new Map<string, AbortController>();

  constructor(
    worker: string,
    context: () => ExtensionContext,
    onChange: () => void,
  ) {
    this.#worker = worker;
    this.#context = context;
    this.#onChange = onChange;
  }

  /** Whether a dialog is open or queued. */
  get waiting(): boolean {
    return this.#open.size > 0;
  }

  handle(request: UiRequest, proc: RpcWorkerProcess): void {
    if (request.method === "cancel") {
      this.#open.get(request.targetId)?.abort();
      return;
    }
    if (request.method === "notify") {
      const { message, notifyType } = request;
      if (notifyType === "warning" || notifyType === "error") {
        this.#context().ui.notify(`⬡ ${this.#worker}: ${message}`, notifyType);
      }
      return;
    }
    const dialog = dialogFor(this.#worker, request);
    if (!dialog) return;
    const abort = new AbortController();
    this.#open.set(request.id, abort);
    this.#onChange();
    turn = turn.then(async () => {
      let answer = CANCELLED;
      try {
        const ctx = this.#context();
        if (ctx.hasUI && !abort.signal.aborted)
          answer = await dialog(ctx.ui, abort.signal);
      } catch {
        // A dialog that cannot be shown counts as dismissed; the worker must not hang on it.
      }
      this.#open.delete(request.id);
      this.#onChange();
      proc.respondUi(request.id, answer);
    });
  }

  /** Closes this worker's dialogs once nobody is left to read the answers. */
  dispose(): void {
    for (const abort of this.#open.values()) abort.abort();
  }
}
