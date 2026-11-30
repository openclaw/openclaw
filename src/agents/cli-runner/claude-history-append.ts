import { randomUUID } from "node:crypto";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliOutput } from "../cli-output-contracts.js";
import type { PreparedCliRunContext } from "./types.js";

/** A fresh native data write, not an assistant turn or a slash command. */
export function prepareClaudeHistoryAppend(
  context: PreparedCliRunContext,
  nativeUuid: string | undefined,
  isNew: boolean,
) {
  const { backendResolved, params } = context;
  if (
    !isNew ||
    !nativeUuid ||
    !params.prompt.trim() ||
    backendResolved.id !== "claude-cli" ||
    context.executionTarget.kind !== "process" ||
    backendResolved.toolAvailabilityEnforcement !== "execution-args" ||
    !backendResolved.resolveExecutionArgs
  ) {
    throw new Error("Appending Claude history requires a fresh, tool-free local Claude process.");
  }
  const uuid = randomUUID();
  const resolveExecutionArgs = backendResolved.resolveExecutionArgs;
  return {
    stdin: `${JSON.stringify({
      type: "user",
      uuid,
      session_id: nativeUuid,
      parent_tool_use_id: null,
      shouldQuery: false,
      client_composed: true,
      message: { role: "user", content: params.prompt },
    })}\n`,
    resolveArgs: () => {
      const args = resolveExecutionArgs({
        config: params.config,
        agentId: params.agentId,
        workspaceDir: context.workspaceDir,
        provider: params.provider,
        modelId: context.modelId,
        executionMode: "agent",
        useResume: false,
        toolAvailability: { native: [], openClaw: [] },
        // No prepared MCP, skills, custom launch arguments, prompt file or positional input.
        baseArgs: [
          "--print",
          "--verbose",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--replay-user-messages",
          "--model",
          context.normalizedModel,
          "--session-id",
          nativeUuid,
        ],
      });
      if (!args) {
        throw new Error("Claude did not enforce the empty tool set for history append.");
      }
      return Array.from(args);
    },
    finish: (stdout: string): CliOutput => {
      const records = stdout.trim().split("\n").map(safeParseJsonRecord);
      // Claude emits command lifecycle metadata even after the terminal result. Ignore only
      // this session's metadata and this exact input's lifecycle, never an assistant turn.
      const data = records.filter(
        (row) =>
          !(
            row?.session_id === nativeUuid &&
            (row.type === "system" ||
              (row.type === "command_lifecycle" && row.command_uuid === uuid))
          ),
      );
      const [replay, result] = data;
      const message = asOptionalRecord(replay?.message);
      const content = message?.content;
      const block =
        Array.isArray(content) && content.length === 1 ? asOptionalRecord(content[0]) : undefined;
      if (
        data.length !== 2 ||
        replay?.type !== "user" ||
        replay.isReplay !== true ||
        replay.parent_tool_use_id !== null ||
        replay.uuid !== uuid ||
        replay.session_id !== nativeUuid ||
        message?.role !== "user" ||
        (block?.type === "text" ? block.text : content) !== params.prompt ||
        result?.type !== "result" ||
        result.session_id !== nativeUuid ||
        result.subtype !== "success" ||
        result.is_error !== false ||
        result.result !== "" ||
        result.user_message_uuid !== uuid ||
        result.num_turns !== 0 ||
        result.duration_api_ms !== 0 ||
        result.local_command
      ) {
        throw new Error("Claude did not acknowledge an append-only history write.");
      }
      return { text: "", sessionId: nativeUuid, resumeCheckpointId: uuid };
    },
  };
}
