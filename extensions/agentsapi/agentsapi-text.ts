import type { AgentsApiItem } from "./agentsapi-client.js";

export function readAgentsApiFinalItems(items: readonly AgentsApiItem[]): AgentsApiItem[] {
  const completedMessages = items.filter(
    (item) => item.type === "message" && item.role === "assistant" && item.status === "completed",
  );
  const finalItems = completedMessages.filter((item) => item.phase === "final_answer");
  return finalItems.length
    ? finalItems
    : completedMessages.filter((item) => item.phase !== "commentary");
}

export function readAgentsApiFinalText(items: readonly AgentsApiItem[]): string {
  return readAgentsApiFinalItems(items)
    .map(
      (item) =>
        item.content
          ?.filter((part) => part.type === "output_text")
          .map((part) => part.text ?? "")
          .join("") ?? "",
    )
    .join("\n");
}
