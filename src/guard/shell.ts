export interface Redirect {
  op: string;
  /** Absent for descriptor duplications such as `2>&1`. */
  target?: string;
}

export interface Segment {
  words: string[];
  redirects: Redirect[];
}

export interface ShellSplit {
  segments: Segment[];
  /** The command runs text this splitter does not see through. */
  unsafe: boolean;
}

const INDIRECT = new Set(["eval", "exec", "source", "."]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const REDIRECT = /^(?:&>>|&>|\d*>>|\d*>\||\d*>&|\d*<&|\d*<>|\d*>|\d*<)/;

/** Words of a segment after its `VAR=value` prefix; the first one is the program. */
export function commandWords(segment: Segment): string[] {
  const start = segment.words.findIndex((word) => !ASSIGNMENT.test(word));
  return start < 0 ? [] : segment.words.slice(start);
}

/** Splits a command line into simple commands. Not a shell: it errs towards `unsafe`. */
export function splitShell(cmd: string): ShellSplit {
  const segments: Segment[] = [];
  let segment: Segment = { words: [], redirects: [] };
  let word: string | undefined;
  let pending: string | undefined;
  let unsafe = false;

  const endWord = () => {
    if (word === undefined) return;
    if (pending === undefined) segment.words.push(word);
    else segment.redirects.push({ op: pending, target: word });
    pending = undefined;
    word = undefined;
  };
  const endSegment = () => {
    endWord();
    pending = undefined;
    if (segment.words.length > 0 || segment.redirects.length > 0)
      segments.push(segment);
    segment = { words: [], redirects: [] };
  };

  let i = 0;
  while (i < cmd.length) {
    const ch = cmd.charAt(i);
    const next = cmd.charAt(i + 1);

    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) unsafe = true;
      const stop = end < 0 ? cmd.length : end;
      word = (word ?? "") + cmd.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (ch === '"') {
      word ??= "";
      i++;
      while (i < cmd.length && cmd.charAt(i) !== '"') {
        const inner = cmd.charAt(i);
        const after = cmd.charAt(i + 1);
        if (inner === "\\" && /["\\$`\n]/.test(after)) {
          if (after !== "\n") word += after;
          i += 2;
          continue;
        }
        if (inner === "`" || (inner === "$" && after === "(")) unsafe = true;
        word += inner;
        i++;
      }
      if (i >= cmd.length) unsafe = true;
      i++;
      continue;
    }
    if (ch === "\\") {
      if (next !== "\n") word = (word ?? "") + next;
      i += 2;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) unsafe = true;
    if ((ch === "<" || ch === ">") && next === "(") unsafe = true;
    if (ch === "<" && next === "<") unsafe = true;

    // A redirect operator may only carry a descriptor number when that number starts the word.
    if (
      word === undefined ||
      ch === "<" ||
      ch === ">" ||
      (ch === "&" && next === ">")
    ) {
      const op = REDIRECT.exec(cmd.slice(i))?.[0];
      if (op) {
        endWord();
        i += op.length;
        const dup = op.endsWith("&")
          ? /^(?:\d+-?|-)/.exec(cmd.slice(i))?.[0]
          : undefined;
        if (dup) {
          segment.redirects.push({ op: op + dup });
          i += dup.length;
        } else {
          pending = op;
        }
        continue;
      }
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
      endSegment();
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      // A subshell groups commands; its contents are split like any other.
      if (cmd.charAt(i - 1) !== "$") endSegment();
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      i++;
      continue;
    }
    word = (word ?? "") + ch;
    i++;
  }
  endSegment();

  if (segments.some((s) => INDIRECT.has(commandWords(s)[0] ?? "")))
    unsafe = true;
  return { segments, unsafe };
}
