import type { ContextEvent } from "@oh-my-pi/pi-coding-agent";

type Messages = ContextEvent["messages"];

/**
 * Puts the brief as early in the context as the provider accepts.
 *
 * Once a session is compacted, its summary has to open the request: Anthropic
 * rejects a native `compaction` block that anything precedes. omp also folds
 * that block into an assistant turn that directly follows it, and a turn must
 * stay with its tool results, so the brief goes after all of those.
 */
export function withBrief(messages: Messages, content: string): Messages {
  let at = 0;
  const head = messages[0];
  if (head?.role === "compactionSummary") {
    at = 1;
    if (
      head.providerPayload?.type === "anthropicCompaction" &&
      messages[at]?.role === "assistant"
    )
      at++;
    while (messages[at]?.role === "toolResult") at++;
  }
  const brief: Messages[number] = {
    role: "custom",
    customType: "hivemind:context",
    content,
    display: false,
    attribution: "agent",
    // Constant, so that the prompt prefix stays cacheable.
    timestamp: 0,
  };
  return messages.toSpliced(at, 0, brief);
}
