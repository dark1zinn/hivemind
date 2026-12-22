// Speaks just enough of the omp RPC protocol to exercise RpcWorkerProcess.
import { createInterface } from "node:readline";

const emit = (frame: object) =>
  process.stdout.write(`${JSON.stringify(frame)}\n`);
const say = (text: string) =>
  emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

if (process.env.FAKE_MODE === "crash") {
  console.error("boom");
  process.exit(3);
}

process.stdout.write("stray output\n");
emit({ type: "ready", protocolVersion: 1 });

for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    emit({ type: "response", id: cmd.id, command: "prompt", success: true });
    if (cmd.message === "ask") {
      emit({
        type: "extension_ui_request",
        id: "ui-1",
        method: "confirm",
        title: "Sure?",
        message: "",
      });
      continue;
    }
    emit({ type: "agent_start" });
    say("ok");
    emit({ type: "agent_end", yielded: true });
  } else if (cmd.type === "extension_ui_response") {
    say(`confirmed=${cmd.confirmed}`);
  } else if (cmd.type === "hang") {
    // Never answered.
  } else if (cmd.type !== "abort") {
    emit({
      type: "response",
      id: cmd.id,
      command: cmd.type,
      success: false,
      error: "no such command",
    });
  }
}
if (process.env.FAKE_MODE === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
}
