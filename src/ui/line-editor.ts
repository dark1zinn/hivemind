const segmenter = new Intl.Segmenter();

const graphemes = (text: string) =>
  Array.from(segmenter.segment(text), ({ segment }) => segment);

/** The message field of the workers hub: one line of text with a caret. */
export class LineEditor {
  /** Graphemes, so that the caret never lands inside an emoji. */
  #chars: string[] = [];
  #caret = 0;

  get text(): string {
    return this.#chars.join("");
  }

  clear(): void {
    this.#chars = [];
    this.#caret = 0;
  }

  insert(text: string): void {
    const added = graphemes(
      text.replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
    );
    this.#chars.splice(this.#caret, 0, ...added);
    this.#caret += added.length;
  }

  /** Applies an editing key; false when it is not one. */
  key(id: string): boolean {
    switch (id) {
      case "left":
        this.#caret = Math.max(0, this.#caret - 1);
        return true;
      case "right":
        this.#caret = Math.min(this.#chars.length, this.#caret + 1);
        return true;
      case "home":
      case "ctrl+a":
        this.#caret = 0;
        return true;
      case "end":
      case "ctrl+e":
        this.#caret = this.#chars.length;
        return true;
      case "backspace":
        this.#remove(this.#caret - 1);
        return true;
      case "delete":
        this.#remove(this.#caret, this.#caret + 1);
        return true;
      case "ctrl+u":
        this.#remove(0);
        return true;
      case "ctrl+w":
      case "alt+backspace":
        this.#remove(this.#wordStart());
        return true;
      default:
        return false;
    }
  }

  /** The part around the caret that fits `width` cells, and the caret's cell in it. */
  view(width: number): { text: string; caret: number } {
    const chars = this.#chars.map((char) => (char === "\n" ? "⏎" : char));
    const cells = chars.map((char) => Bun.stringWidth(char));
    // The caret needs a cell of its own at the end of the text.
    const room = Math.max(1, width - 1);
    let start = this.#caret;
    let caret = 0;
    while (start > 0 && caret + (cells[start - 1] ?? 0) <= room)
      caret += cells[--start] ?? 0;
    let end = this.#caret;
    let used = caret;
    while (end < chars.length && used + (cells[end] ?? 0) <= room)
      used += cells[end++] ?? 0;
    return { text: chars.slice(start, end).join(""), caret };
  }

  #remove(from: number, to = this.#caret): void {
    const start = Math.max(0, from);
    this.#chars.splice(start, to - start);
    this.#caret = start;
  }

  #wordStart(): number {
    let at = this.#caret;
    while (at > 0 && !this.#chars[at - 1]?.trim()) at--;
    while (at > 0 && this.#chars[at - 1]?.trim()) at--;
    return at;
  }
}
