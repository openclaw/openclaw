import { glob } from "node:fs/promises";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseQaJson } from "./json.js";
import { projectQaToolActivity, readQaCodeModeSource } from "./tool-activity.js";

/** A cold Codex resume does not send raw response items to its app-server listener. */
export async function hasPendingQaRolloutWait(
  tempRoot: string,
  threadId: string,
  turnId: string,
  needle: string,
): Promise<boolean> {
  // Only the isolated QA agent's native thread. Never search the operator's Codex home.
  let rollout: string | undefined;
  for await (const file of glob(
    `state/agents/qa/agent/codex-home/sessions/*/*/*/rollout-*-${threadId}.jsonl`,
    { cwd: tempRoot },
  )) {
    if (rollout) {
      return false;
    }
    rollout = file;
  }
  if (!rollout) {
    return false;
  }
  const { buffer } = await (
    await root(tempRoot)
  ).read(rollout, {
    symlinks: "reject",
    hardlinks: "reject",
  });
  const messages: unknown[] = [];
  let current = false;
  for (const line of buffer.toString("utf8").trimEnd().split("\n")) {
    const row = safeParseQaJson(line);
    if (!isRecord(row) || !isRecord(row.payload)) {
      return false;
    }
    const item = row.payload;
    if (
      (row.type === "turn_context" && typeof item.turn_id === "string") ||
      (row.type === "event_msg" && (item.type === "task_started" || item.type === "turn_started"))
    ) {
      current = item.turn_id === turnId;
      if (!current) {
        messages.length = 0;
      }
    } else if (
      row.type === "compacted" ||
      (row.type === "event_msg" &&
        ["task_complete", "turn_complete", "turn_aborted", "thread_rolled_back"].includes(
          String(item.type),
        ))
    ) {
      current = false;
      messages.length = 0;
    } else if (current && row.type === "response_item") {
      if (item.type === "message" && item.role === "assistant" && item.phase === "final_answer") {
        return false;
      }
      if (item.namespace != null && item.namespace !== "functions") {
        continue;
      }
      if (
        (item.type === "custom_tool_call" && item.name === "exec") ||
        (item.type === "function_call" && item.name === "wait")
      ) {
        messages.push({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: item.call_id,
              name: item.name,
              arguments: item.name === "exec" ? { input: item.input } : item.arguments,
            },
          ],
        });
      } else if (item.type === "custom_tool_call_output" || item.type === "function_call_output") {
        messages.push({
          role: "toolResult",
          toolCallId: item.call_id,
          isError: false,
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output),
        });
      }
    }
  }
  return (
    current &&
    projectQaToolActivity(messages, { traceNativeWait: true }).some(
      (call) =>
        call.nativeWait === "matched" &&
        call.hasPendingCodeModeWait &&
        readQaCodeModeSource(call.input)?.includes(needle),
    )
  );
}
