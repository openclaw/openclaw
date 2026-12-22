import type { createBridge } from "./dynamic-tools.test-support.js";
import type { JsonObject } from "./protocol.js";
export function call(
  bridge: ReturnType<typeof createBridge>,
  tool: string,
  args: JsonObject,
  callId = tool,
) {
  return bridge.handleToolCall({
    threadId: "thread-1",
    turnId: "turn-1",
    callId,
    tool,
    arguments: args,
  });
}

export function shellTestToolNames(tools: readonly { name: string }[]): string[] {
  return tools
    .map((tool) => tool.name)
    .filter((name) => ["message", "gateway_exec", "gateway_process", "node_exec"].includes(name));
}
export function namespaceSpec(name: string, tools: unknown) {
  return { type: "namespace", name, description: "", tools };
}
export function textContent<T extends "text" | "inputText">(text: string, type: T) {
  return [{ type, text }];
}
