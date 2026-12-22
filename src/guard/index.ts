import * as path from "node:path";
import { LINK_DIR_OWNER } from "../config.ts";
import { classify, type Policy, resolveFrom, toPosix } from "../paths.ts";
import { classifyBash } from "./bash.ts";
import { writeTargets } from "./targets.ts";

export interface GuardedCall {
  toolName: string;
  input: object;
}

export interface Block {
  block: true;
  reason: string;
}

const block = (reason: string): Block => ({
  block: true,
  reason: `hivemind: ${reason}`,
});

function hint(policy: Policy, owner: string): string {
  if (owner === LINK_DIR_OWNER) return "Manage links with /fleet.";
  return policy.role === "orchestrator"
    ? `Delegate the change with hive_delegate(to="${owner}").`
    : `Ask the orchestrator with hive_request_change(target="${owner}").`;
}

const possessive = (owner: string) =>
  owner === LINK_DIR_OWNER ? owner : `${owner}'s repository`;

function guardFleetMessage(target: string, policy: Policy): Block | undefined {
  const id = /^agent:\/\/([^/?#]+)/.exec(target)?.[1];
  if (id === undefined) return undefined;
  if (
    !policy.fleetAgentIds.has(id) &&
    !(/^\d+$/.test(id) && policy.fleetPids.has(Number(id)))
  ) {
    return undefined;
  }
  const extras =
    policy.role === "orchestrator"
      ? "/hive_send/hive_delegate"
      : "/hive_request_change";
  return block(
    `message fleet members with hive_ask/hive_reply${extras} instead of agent:// so the fleet can route and observe it.`,
  );
}

function guardEval(
  code: string,
  cwd: string,
  policy: Policy,
): Block | undefined {
  for (const { root, owner } of policy.protected) {
    const rel = toPosix(path.relative(cwd, root));
    const needles = [root];
    if (rel.includes("/")) needles.push(rel);
    if (owner === LINK_DIR_OWNER && policy.linkDirRel)
      needles.push(policy.linkDirRel);
    if (needles.some((needle) => code.includes(needle))) {
      return block(
        `eval code referencing ${possessive(owner)} (read-only) is blocked; use read/grep/glob/find with the path instead.`,
      );
    }
  }
  return undefined;
}

/** Keeps a session's writes inside its own repository. */
export function guardToolCall(
  call: GuardedCall,
  cwd: string,
  policy: Policy,
): Block | undefined {
  const input = call.input as Record<string, unknown>;

  if (call.toolName === "bash") {
    const verdict = classifyBash(String(input.command ?? ""), cwd, policy);
    if (verdict.ok) return undefined;
    return block(
      `this command touches ${possessive(verdict.owner)}, which is read-only (${verdict.detail}). Only read-only commands (cat, rg, ls, git log/show/diff/status, …) may touch neighbor repos; use absolute paths instead of cd. ${hint(policy, verdict.owner)}`,
    );
  }
  if (call.toolName === "eval")
    return guardEval(String(input.code ?? ""), cwd, policy);
  if (call.toolName === "write") {
    const blocked = guardFleetMessage(String(input.path ?? ""), policy);
    if (blocked) return blocked;
  }
  for (const target of writeTargets(call.toolName, input)) {
    const { kind, owner } = classify(resolveFrom(cwd, target), policy);
    if (kind === "protected" && owner !== undefined) {
      return block(
        `${target} is in ${possessive(owner)}, which is read-only for this session. ${hint(policy, owner)}`,
      );
    }
  }
  return undefined;
}
