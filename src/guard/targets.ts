const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const HEADER = /^\[(.+?)(?:#[A-Za-z0-9]+)?\]$/;

/** Lines that name a file in the free-text edit formats (sloppy, apply_patch, hashline, chunk). */
const EDIT_TARGET_LINES = [
  /^@@:open\s+(.+?)\s*$/,
  /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/,
  /^\*\*\* Move to:\s*(.+?)\s*$/,
  /^\[([^\]#]+)(?:#[A-Za-z0-9]+)?\]/,
  /^(?:MV|REM)\s+(.+?)\s*$/,
  /^#\s+(\S.*?)\s*$/,
];

const LSP_WRITE_ACTIONS = new Set(["rename", "rename_file", "code_actions"]);

type Input = Record<string, unknown>;

/** Strips a `[path#TAG]` wrapper, as the host does before it resolves a path. */
export function unwrapHeader(p: string): string {
  return HEADER.exec(p.trim())?.[1] ?? p;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string")
    : [];
}

function editTargets(input: Input): string[] {
  const out = [...strings(input.path), ...strings(input.paths)];
  for (const edit of Array.isArray(input.edits) ? input.edits : []) {
    if (typeof edit !== "object" || edit === null) continue;
    out.push(
      ...strings((edit as Input).path),
      ...strings((edit as Input).rename),
    );
  }
  for (const key of ["input", "patch", "diff"]) {
    const text = input[key];
    if (typeof text !== "string") continue;
    for (const line of text.split(/\r?\n/)) {
      for (const pattern of EDIT_TARGET_LINES) {
        const target = pattern.exec(line)?.[1];
        if (target) out.push(target);
      }
    }
  }
  return out;
}

function globBase(pattern: string): string {
  const cut = pattern.search(/[*?[{]/);
  if (cut < 0) return pattern;
  return pattern.slice(0, pattern.lastIndexOf("/", cut) + 1) || ".";
}

function rawTargets(toolName: string, input: Input): string[] {
  switch (toolName) {
    case "write":
      return strings(input.path);
    case "edit":
      return editTargets(input);
    case "ast_edit":
      return strings(input.paths).map(globBase);
    case "lsp":
      return LSP_WRITE_ACTIONS.has(String(input.action)) || input.apply === true
        ? [...strings(input.file), ...strings(input.new_name)]
        : [];
    default:
      return [];
  }
}

/** Paths a tool call may write, as the model spelled them. */
export function writeTargets(toolName: string, input: Input): string[] {
  const out = new Set<string>();
  for (const raw of rawTargets(toolName, input)) {
    const target = unwrapHeader(raw).replace(/^file:\/\//i, "");
    if (!target || URL_SCHEME.test(target)) continue;
    out.add(target);
    // `archive.zip:inner` and `db.sqlite:table` write the file before the colon.
    const colon = target.indexOf(":");
    if (toolName === "write" && colon > 0) out.add(target.slice(0, colon));
  }
  return [...out];
}
