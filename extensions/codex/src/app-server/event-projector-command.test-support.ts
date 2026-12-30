import type { CodexThreadItem, JsonObject } from "./protocol.js";

export function createNativeCommandItem(
  overrides: Pick<CodexThreadItem, "id"> &
    Partial<
      Pick<
        CodexThreadItem,
        "command" | "cwd" | "status" | "aggregatedOutput" | "exitCode" | "durationMs"
      >
    > & { commandActions?: JsonObject[] },
) {
  return {
    type: "commandExecution",
    command: "pnpm test extensions/codex",
    cwd: "/workspace",
    processId: null,
    source: "agent",
    status: "completed",
    commandActions: [] as JsonObject[],
    aggregatedOutput: null,
    exitCode: 0,
    durationMs: 42,
    ...overrides,
  };
}
