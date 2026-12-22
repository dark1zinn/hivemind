import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ProtectedRoot {
  root: string;
  owner: string;
}

/** What a session may write. Every root is a realpath. */
export interface Policy {
  role: "orchestrator" | "worker";
  own: { root: string; name: string };
  protected: ProtectedRoot[];
  /** Link directory relative to the orchestrator root (orchestrator only). */
  linkDirRel?: string;
  /** Process ids of the other fleet members. */
  fleetPids: Set<number>;
  /** Agent ids of inline worker mirrors (orchestrator only). */
  fleetAgentIds: Set<string>;
}

export interface Classified {
  kind: "own" | "protected" | "outside";
  owner?: string;
}

const MAX_LINK_DEPTH = 40;

export function toPosix(p: string): string {
  return path.sep === "/" ? p : p.replaceAll(path.sep, "/");
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** Realpath of `p`, resolving through the deepest ancestor that exists. Follows dangling symlinks. */
export function realpathNearest(p: string, depth = 0): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Missing: resolve the parent instead.
  }
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  const real = path.join(realpathNearest(parent, depth), path.basename(abs));
  if (depth >= MAX_LINK_DEPTH) return real;
  let target: string;
  try {
    target = fs.readlinkSync(real);
  } catch {
    return real;
  }
  return realpathNearest(path.resolve(path.dirname(real), target), depth + 1);
}

export function resolveFrom(cwd: string, p: string): string {
  return realpathNearest(path.resolve(cwd, expandHome(p)));
}

export function isWithin(child: string, root: string): boolean {
  if (child === root) return true;
  return child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Longest matching root wins, so repositories nested in each other keep their own owner. */
export function classify(absReal: string, policy: Policy): Classified {
  let best: Classified = { kind: "outside" };
  let length = -1;
  if (isWithin(absReal, policy.own.root)) {
    best = { kind: "own" };
    length = policy.own.root.length;
  }
  for (const { root, owner } of policy.protected) {
    if (root.length > length && isWithin(absReal, root)) {
      best = { kind: "protected", owner };
      length = root.length;
    }
  }
  return best;
}
