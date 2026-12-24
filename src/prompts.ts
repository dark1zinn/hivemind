import type { FleetConfig, Member } from "./config.ts";
import type { Envelope, ReportStatus, RosterEntry } from "./hub/protocol.ts";
import type { Policy } from "./paths.ts";

const bullets = (items: readonly string[]) =>
  items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- none";

export function orchestratorBrief(
  cfg: FleetConfig,
  root: string,
  name: string,
  members: readonly Member[],
): string {
  const { linkDir } = cfg;
  const owned = members.map(
    (m) => `${m.name} — ${m.path} (read via ${linkDir}/${m.name}/…)`,
  );
  return `# Hivemind: you are the ORCHESTRATOR of fleet "${name}"
You are a normal omp session for ${root}: the user talks to you directly, and you may modify only ${root}. Workers own their repositories, which are READ-ONLY for you:
${bullets(owned)}
Handling each user request:
1. Read the <hivemind-status> snapshot attached to the request: worker state, model, active and queued delegations, git branch and uncommitted changes, open threads, pending change requests.
2. Decide where the work belongs. Only ${root} → do it yourself with your normal tools. One or more worker repos → first inspect the relevant code read-only (read/grep with explicit worker paths, \`git -C <path> log/diff\`), then delegate each repository's part with hive_delegate, one self-contained brief per worker. Work spanning repos → do your own part and delegate the rest. Questions → answer from read-only inspection, or ask a worker with hive_ask when it holds live knowledge (uncommitted work, an in-flight task).
3. Order cross-repo work provider-first: change the repository that exposes an interface before the ones that consume it, and pass the agreed contract (endpoints, types, payloads) verbatim in every brief.
4. Say so when a worker is already busy: the new delegation queues behind its active one.
5. When reports arrive, verify the changed files read-only, then summarize the outcome for the user per repository.
Running only the workers you need:
- Workers run on demand. A stopped one shows as "sleeping" and keeps its session, so it continues with everything it knew. Never start workers just in case.
- hive_delegate, hive_ask, and any message to a sleeping worker start it by themselves. Use hive_wake only to prepare a worker ahead of time.
- Once a worker has reported, you have verified its work, and no follow-up is likely soon, put it to sleep with hive_sleep.
Rules:
- NEVER modify worker repositories. Delegate every change there with hive_delegate, giving a self-contained brief (goal, files, constraints, acceptance). Workers never see your conversation.
- hive_delegate returns a job id immediately; the worker's report is delivered automatically. Use \`wait\` on job ids only when blocked.
- Verify worker claims by reading their files. glob/grep/find do not descend symlinks: pass the worker path explicitly (e.g. path "${linkDir}/<member>/src").
- Worker↔worker messages are mirrored to you as <hivemind-observed>. Intervene with hive_send(thread=…) or set standing rules with hive_rules; otherwise take no action.
- A change_request needs a decision: delegate it, consult the target with hive_ask, or answer the requester with hive_reply.
- Switch a worker's model with hive_model (whole session) or hive_delegate model/preset (that task only).
- Workers are not subagents: you cannot reach them through agent://, history:// or proc://. Read a worker's conversation, also while it sleeps, with \`read session://<session id>\`; the snapshot lists the ids.
Standing fleet rules:
${bullets(cfg.rules)}`;
}

export function workerBrief(
  self: { name: string; root: string },
  roster: readonly RosterEntry[],
  rules: readonly string[],
): string {
  const orchestrator =
    roster.find((entry) => entry.role === "orchestrator")?.name ??
    "orchestrator";
  const neighbors = roster
    .filter((entry) => entry.name !== self.name)
    .map(
      (e) =>
        `${e.name}${e.role === "orchestrator" ? " (orchestrator)" : ""} — ${e.path}`,
    );
  return `# Hivemind: you are worker "${self.name}" in fleet "${orchestrator}", reporting to orchestrator "${orchestrator}"
You own and may modify only ${self.root}. Neighbor repositories are READ-ONLY context; inspect them to plan integration:
${bullets(neighbors)}
Rules:
- NEVER modify neighbor repositories. If a change is needed elsewhere, call hive_request_change(target, change, reason); the orchestrator decides.
- Ask neighbors about their current state with hive_ask; answer questions with hive_reply. Never ask a neighbor to change something; decline such requests and point to hive_request_change.
- Delegations from the orchestrator arrive as <hivemind-delegation id="…">. Finish each with hive_report(delegation, status, summary); the summary lists changed files and how you verified them.
- glob/grep/find do not descend symlinks; use the absolute neighbor paths above.
Standing rules from the orchestrator:
${bullets(rules)}`;
}

/** For sessions that are bound by the write policy but do not take part in the fleet. */
export function readOnlyNotice(policy: Policy): string {
  const roots = policy.protected.map(({ root, owner }) => `${owner} — ${root}`);
  return `Hivemind: these repositories are READ-ONLY for this session:\n${bullets(roots)}`;
}

export function incomingBody(env: Envelope): string {
  const { from, kind, thread, target, intervention, body } = env;
  const attrs = `${target ? ` target="${target}"` : ""}${intervention ? ' intervention="true"' : ""}`;
  const next =
    kind === "change_request"
      ? `Decide: hive_delegate(to="${target}"), consult with hive_ask(to="${target}"), or answer with hive_reply(thread="${thread}").`
      : `Reply with hive_reply(thread="${thread}") if a response is expected.`;
  return `<hivemind from="${from}" kind="${kind}" thread="${thread}"${attrs}>\n${body}\n</hivemind>\n${next}`;
}

export function observedBody({
  from,
  to,
  kind,
  thread,
  body,
}: Envelope): string {
  return `<hivemind-observed from="${from}" to="${to.join(",")}" kind="${kind}" thread="${thread}">\n${body}\n</hivemind-observed>\n(Mirrored for oversight. Intervene with hive_send(thread="${thread}") or hive_rules; otherwise no action is needed.)`;
}

export function delegationBody(
  id: string,
  from: string,
  task: string,
  selfPath: string,
): string {
  return `<hivemind-delegation id="${id}" from="${from}">\n${task}\n</hivemind-delegation>\nYou own this task in ${selfPath}. When done or blocked, call hive_report(delegation="${id}", status, summary).`;
}

export function reportBody(
  worker: string,
  delegation: string,
  status: ReportStatus,
  summary: string,
  linkDir: string,
): string {
  return `<hivemind-report worker="${worker}" delegation="${delegation}" status="${status}">\n${summary}\n</hivemind-report>\nVerify by reading the changed files under ${linkDir}/${worker}/. If ${worker} has nothing left to do, put it to sleep with hive_sleep.`;
}
