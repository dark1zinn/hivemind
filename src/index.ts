import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import { registerFleetCommand } from "./command.ts";
import { guardToolCall } from "./guard/index.ts";
import { registerOrchestratorTools } from "./orchestrator/tools.ts";
import { readOnlyNotice } from "./prompts.ts";
import { bindSession } from "./session.ts";
import { state } from "./state.ts";
import { registerSharedTools } from "./tools.ts";
import { registerRenderers } from "./ui/renderers.ts";
import { registerWorkerTools } from "./worker/tools.ts";

/** What a session must know about its fleet; `undefined` outside of one. */
function briefFor(ctx: ExtensionContext): string | undefined {
  if (!state.policy) return undefined;
  const member =
    ctx.agent.kind === "main"
      ? (state.orchestrator ?? state.worker)
      : undefined;
  return member?.brief ?? readOnlyNotice(state.policy);
}

export default function hivemind(pi: ExtensionAPI): void {
  registerRenderers(pi);
  registerSharedTools(pi);
  registerOrchestratorTools(pi);
  registerWorkerTools(pi);
  registerFleetCommand(pi);

  const bind = async (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.agent.kind === "main") await bindSession(pi, ctx);
  };
  const expectChange = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.agent.kind === "main") state.orchestrator?.expectSessionChange();
  };
  pi.on("session_before_switch", expectChange);
  pi.on("session_before_branch", expectChange);
  pi.on("session_start", bind);
  pi.on("session_switch", bind);
  pi.on("session_branch", bind);

  // Subagents run in this process and fall under the same policy.
  pi.on("tool_call", (event, ctx) => {
    if (
      event.toolName === "wait" &&
      ctx.agent.kind === "main" &&
      state.orchestrator?.hasNothingToWaitFor(ctx)
    ) {
      return {
        block: true,
        reason:
          "hivemind: no delegation is running, only idle workers. Answers and reports arrive as messages: end your turn instead of waiting.",
      };
    }
    return state.policy
      ? guardToolCall(event, ctx.cwd, state.policy)
      : undefined;
  });

  pi.on("context", ({ messages }, ctx) => {
    const content = briefFor(ctx);
    if (!content) return undefined;
    const brief: ContextEvent["messages"][number] = {
      role: "custom",
      customType: "hivemind:context",
      content,
      display: false,
      attribution: "agent",
      // Constant, so that the prompt prefix stays cacheable.
      timestamp: 0,
    };
    return { messages: [brief, ...messages] };
  });

  pi.on("before_agent_start", async ({ reason }, ctx) => {
    if (reason !== "prompt" || ctx.agent.kind !== "main" || !state.orchestrator)
      return undefined;
    const content = await state.orchestrator.statusSnapshot();
    return {
      message: {
        customType: "hivemind:status",
        content,
        display: false,
        attribution: "agent",
      },
    };
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.agent.kind === "main") state.worker?.onAgentStart();
  });
  pi.on("agent_end", ({ willContinue }, ctx) => {
    if (ctx.agent.kind === "main")
      state.worker?.onAgentEnd(willContinue ?? false);
  });
  pi.on("tool_execution_start", ({ toolName, intent }, ctx) => {
    if (ctx.agent.kind === "main") state.worker?.onToolStart(toolName, intent);
  });
  pi.on("session_stop", (event) => state.worker?.onSessionStop(event));

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    state.worker?.close();
    await state.orchestrator?.shutdown();
  });
}
