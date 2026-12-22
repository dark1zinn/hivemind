import { classify, type Policy, resolveFrom } from "../paths.ts";
import { commandWords, splitShell } from "./shell.ts";

export type BashVerdict =
  { ok: true } | { ok: false; owner: string; detail: string };

const set = (words: string) => new Set(words.split(" "));

/** Programs that may run in a command that touches a neighbor repository. */
const READ_ONLY = set(
  "cat head tail ls tree stat file wc du rg grep egrep fgrep fd find git jq sort uniq cut tr diff cmp comm md5sum sha1sum sha256sum sha512sum b2sum realpath readlink basename dirname echo printf pwd test [ true false nl column xxd od strings cd pushd popd",
);

/** Options that make an otherwise read-only program write or execute. */
const WRITE_OPTIONS: Record<string, RegExp> = {
  find: /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  fd: /^(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?(?:=.*)?)$/,
  sort: /^(?:-[a-zA-Z]*o.*|--output(?:=.*)?)$/,
  tree: /^-o$/,
  rg: /^--pre(?:=.*)?$/,
  xxd: /^-(?:r|revert)$/,
};

/** Programs whose arguments are often code, where a path is not a word of its own. */
const INTERPRETERS = set(
  "bash sh zsh dash fish python python3 node bun deno perl ruby",
);

const GIT_READ = set(
  "log show diff status blame ls-files ls-tree rev-parse rev-list describe grep shortlog cat-file merge-base name-rev for-each-ref show-ref",
);
const GIT_LIST_FLAGS = set(
  "-a -r -v -vv -l --list --all --remotes --show-current --contains --merged --no-merged --points-at -n",
);
const GIT_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  reflog: set("show"),
  remote: set("-v show get-url"),
  stash: set("list show"),
  worktree: set("list"),
  submodule: set("status"),
  config: set("--get --get-all --get-regexp --list -l"),
};
const GIT_BARE_OK = set("reflog remote");

function gitProblem(args: string[]): string | undefined {
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-C" || arg === "-c") i++;
    else if (
      !/^(?:--no-pager|-P|--no-optional-locks|--git-dir=.*|--work-tree=.*)$/.test(
        arg,
      )
    )
      break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return undefined;
  const blocked = `git ${sub} is not read-only`;
  if (rest.some((arg) => /^--output(?:=|$)/.test(arg)))
    return `git ${sub} --output writes a file`;
  if (GIT_READ.has(sub)) return undefined;
  if (sub === "branch" || sub === "tag") {
    const listing = rest.includes("-l") || rest.includes("--list");
    const ok = rest.every((arg) =>
      arg.startsWith("-") ? GIT_LIST_FLAGS.has(arg) : listing,
    );
    return ok ? undefined : blocked;
  }
  const allowed = GIT_SUBCOMMANDS[sub];
  if (!allowed) return blocked;
  const first = rest[0];
  return (first === undefined ? GIT_BARE_OK.has(sub) : allowed.has(first))
    ? undefined
    : blocked;
}

function programProblem(words: string[]): string | undefined {
  const [program, ...args] = words;
  if (program === undefined) return undefined;
  if (!READ_ONLY.has(program)) return `${program} is not read-only`;
  if (program === "git") return gitProblem(args);
  const option = args.find((arg) => WRITE_OPTIONS[program]?.test(arg));
  if (option) return `${program} ${option} is not read-only`;
  if (
    program === "uniq" &&
    args.filter((arg) => !arg.startsWith("-")).length > 1
  ) {
    return "uniq with an output file is not read-only";
  }
  return undefined;
}

/**
 * Allows any command that stays out of neighbor repositories, and only read-only
 * programs in one that touches them. A heuristic: paths built at run time are not seen.
 */
export function classifyBash(
  cmd: string,
  cwd: string,
  policy: Policy,
): BashVerdict {
  const { segments, unsafe } = splitShell(cmd);
  let owner: string | undefined;
  let problem: string | undefined;
  let dir = cwd;
  let moved = false;

  const ownerOf = (word: string): string | undefined => {
    const hit = classify(resolveFrom(dir, word), policy);
    if (hit.kind !== "protected") return undefined;
    owner ??= hit.owner;
    return hit.owner;
  };

  for (const segment of segments) {
    const words = commandWords(segment);
    const runsCode = INTERPRETERS.has(words[0] ?? "");
    for (const word of segment.words) {
      if (runsCode || word.includes("$(") || word.includes("`")) {
        for (const part of word.split(/[\s()`'",;|&<>=]+/))
          if (part.includes("/")) ownerOf(part);
      }
      // `--opt=path` and `VAR=path`.
      const value = /^[^=/]+=(.+)$/.exec(word)?.[1];
      if (value) ownerOf(value);
      // Bare words count as paths only after a `cd`; before it they would name the session's own files.
      else if (
        /^[/~.]/.test(word) ||
        word.includes("/") ||
        (moved && !word.startsWith("-"))
      ) {
        ownerOf(word);
      }
    }
    for (const { op, target } of segment.redirects) {
      if (target !== undefined && ownerOf(target) && op.includes(">")) {
        problem ??= "redirect into neighbor repo";
      }
    }
    if (words[0] === "cd" || words[0] === "pushd") {
      const target =
        words.slice(1).find((word) => !word.startsWith("-")) ?? "~";
      if (ownerOf(target)) problem ??= "cd into neighbor repo";
      dir = resolveFrom(dir, target);
      moved = true;
    }
    problem ??= programProblem(words);
  }

  if (owner === undefined) return { ok: true };
  if (unsafe)
    return { ok: false, owner, detail: "command substitution/heredoc/eval" };
  return problem ? { ok: false, owner, detail: problem } : { ok: true };
}
