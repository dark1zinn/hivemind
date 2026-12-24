import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { TerminalLaunchRequest } from "@oh-my-pi/pi-coding-agent/subprocess/terminal-launch";
import type { Member } from "../config.ts";
import type { Placement } from "../preferences.ts";

type Multiplexer = "herdr" | "tmux" | "zellij" | "cmux" | "orca";

export interface TerminalWorker {
  member: Member;
  placement: Placement;
  fleet: string;
  /** Full argv, without environment. */
  argv: string[];
  /** Assignments that identify the worker to the hub. */
  env: Record<string, string>;
}

/** The multiplexer this process runs in, from the variables each one sets. */
export function detectMux(
  env: Record<string, string | undefined>,
): Multiplexer | undefined {
  if (env.HERDR_ENV === "1" || env.HERDR_PANE_ID) return "herdr";
  if (env.TMUX) return "tmux";
  if (env.ZELLIJ) return "zellij";
  if (env.CMUX_WORKSPACE_ID || env.CMUX_SURFACE_ID) return "cmux";
  if (env.ORCA_PANE_KEY && env.ORCA_WORKTREE_ID) return "orca";
  return undefined;
}

function launchRequest(
  mux: Multiplexer,
  worker: TerminalWorker,
  command: string[],
): TerminalLaunchRequest {
  const { placement, member } = worker;
  const window = placement === "window";
  const title = `hive:${member.name}`;
  const base = { multiplexer: mux, placement, command, cwd: member.path };
  const options = {
    herdr: { focus: false, ...(window && { label: title }) },
    tmux: { focus: false, execution: "direct" },
    zellij: { focus: false, name: title },
    cmux: {
      focus: false,
      shellGrammar: "posix",
      ...(window && { name: title }),
    },
    orca: {
      shellGrammar: "posix",
      ...(window && { focus: false, name: title }),
    },
  }[mux];
  // The host's type ties every option to one provider and placement, which are chosen at run time.
  return { ...base, ...options } as TerminalLaunchRequest;
}

async function launchDetached(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  worker: TerminalWorker,
  command: string[],
): Promise<void> {
  const version = await pi.exec("tmux", ["-V"]).catch(() => undefined);
  if (version?.code !== 0) {
    throw new Error(
      "hivemind: no terminal multiplexer detected and tmux is not installed",
    );
  }
  const session = `hivemind-${worker.fleet.slice(0, 8)}`;
  const exists =
    (await pi.exec("tmux", ["has-session", "-t", `=${session}`])).code === 0;
  const where = exists
    ? ["new-window", "-d", "-t", `=${session}:`]
    : ["new-session", "-d", "-s", session];
  const { member } = worker;
  const result = await pi.exec("tmux", [
    ...where,
    ...["-n", `hive:${member.name}`, "-c", member.path, "--"],
    ...command,
  ]);
  if (result.code !== 0)
    throw new Error(`hivemind: tmux failed: ${result.stderr.trim()}`);
  if (!exists) {
    ctx.ui.notify(
      `Workers run in detached tmux session ${session} — attach with: tmux attach -t ${session}`,
    );
  }
}

/** Opens an interactive omp for a worker next to the orchestrator's terminal. */
export async function launchTerminal(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  worker: TerminalWorker,
): Promise<void> {
  // Launch requests carry no environment, so `env` sets it.
  const assignments = Object.entries(worker.env).map(
    ([key, value]) => `${key}=${value}`,
  );
  const command = ["env", ...assignments, ...worker.argv];
  const mux = detectMux(process.env);
  if (mux && ctx.ui.openTerminal) {
    try {
      const { id } = await ctx.ui.openTerminal(
        launchRequest(mux, worker, command),
      );
      if (mux === "tmux" && id) {
        const title = `hive:${worker.member.name}`;
        await pi.exec(
          "tmux",
          worker.placement === "window"
            ? ["rename-window", "-t", id, title]
            : ["select-pane", "-t", id, "-T", title],
        );
      }
      return;
    } catch (err) {
      ctx.ui.notify(
        `hivemind: ${mux} launch failed: ${(err as Error).message}`,
        "warning",
      );
    }
  }
  await launchDetached(pi, ctx, worker, command);
}
