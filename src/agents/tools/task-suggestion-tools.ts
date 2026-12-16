import path from "node:path";
import { Type } from "typebox";
import type {
  TaskSuggestionsCreateResult,
  TaskSuggestionsDismissResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  DISMISS_TASK_TOOL_DISPLAY_SUMMARY,
  SUGGEST_TASK_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import { type AnyAgentTool, ToolInputError, jsonResult, readToolStringParam } from "./common.js";
import { callGatewayTool } from "./gateway.js";

const SuggestTaskToolSchema = Type.Object(
  {
    title: Type.String({
      minLength: 1,
      maxLength: 60,
      description:
        "Imperative task title under 60 characters (start with a verb); shown as the card title and the started session's name.",
    }),
    prompt: Type.String({
      minLength: 1,
      maxLength: 32_768,
      description:
        "Self-contained task prompt with file paths and enough context to act without this conversation.",
    }),
    tldr: Type.String({
      minLength: 1,
      maxLength: 1_024,
      description:
        "One or two plain-language sentences shown on the card explaining the value; no code or paths.",
    }),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 4_096,
        description:
          "Absolute working directory for the follow-up; defaults to the current folder. Git is not required.",
      }),
    ),
  },
  { additionalProperties: false },
);

const SuggestTaskOutputSchema = Type.Object(
  { task_id: Type.String() },
  { additionalProperties: false },
);

const DismissTaskToolSchema = Type.Object(
  {
    task_id: Type.String({
      minLength: 1,
      maxLength: 128,
      description: "ID returned by the pending suggestion.",
    }),
    reason: Type.Optional(
      Type.String({ maxLength: 1_024, description: "Short reason the suggestion is stale." }),
    ),
  },
  { additionalProperties: false },
);

export function createTaskSuggestionTools(params: {
  sessionKey: string;
  agentId?: string;
  cwd: string;
}): AnyAgentTool[] {
  return [
    {
      label: "Suggest Task",
      name: "suggest_task",
      displaySummary: SUGGEST_TASK_TOOL_DISPLAY_SUMMARY,
      description: [
        "Only when this turn supports task suggestions, record a card for confirmed out-of-scope work, such as missing coverage or a stale TODO. Otherwise, mention it only if a reply is appropriate.",
        "Use for proposals like 'flag it for later', not explicit requests to start work. Nothing runs until the user accepts.",
        "Stay within scope: flag confirmed issues without fixing them inline. Skip low-confidence hunches.",
        "The prompt must stand alone: the started task sees only that text, never this conversation.",
        "Accepting opens a new session in the suggested folder, without requiring Git or creating a worktree. If the task later needs a worktree, the new session must explain why and ask the user first.",
        "cwd must be an absolute working directory; local debugging and non-code tasks are supported.",
        "Suggestions are ephemeral; ids do not survive a gateway restart.",
      ].join(" "),
      parameters: SuggestTaskToolSchema,
      outputSchema: SuggestTaskOutputSchema,
      execute: async (_toolCallId, args) => {
        const input = args as Record<string, unknown>;
        const title = readToolStringParam(input, "title", { required: true });
        const prompt = readToolStringParam(input, "prompt", { required: true });
        const tldr = readToolStringParam(input, "tldr", { required: true });
        const cwd = readToolStringParam(input, "cwd") ?? params.cwd;
        if (title.length > 60) {
          throw new ToolInputError("title must be at most 60 characters");
        }
        if (!path.isAbsolute(cwd)) {
          throw new ToolInputError("cwd must be an absolute path");
        }
        const result = await callGatewayTool<TaskSuggestionsCreateResult>(
          "taskSuggestions.create",
          {},
          {
            title,
            prompt,
            tldr,
            cwd,
            sessionKey: params.sessionKey,
            ...(params.agentId ? { agentId: params.agentId } : {}),
          },
        );
        return jsonResult({ task_id: result.taskId });
      },
    },
    {
      label: "Dismiss Task",
      name: "dismiss_task",
      displaySummary: DISMISS_TASK_TOOL_DISPLAY_SUMMARY,
      description: [
        "Only when this turn supports task suggestions, withdraw a pending card you created that is stale, superseded, or already handled in this session.",
        "To replace a card, record the better suggestion first, then dismiss the old task_id.",
        "Only cards the operator has not acted on can be withdrawn; accepted ones cannot.",
      ].join(" "),
      parameters: DismissTaskToolSchema,
      execute: async (_toolCallId, args) => {
        const input = args as Record<string, unknown>;
        const taskId = readToolStringParam(input, "task_id", { required: true });
        const reason = readToolStringParam(input, "reason");
        const result = await callGatewayTool<TaskSuggestionsDismissResult>(
          "taskSuggestions.dismiss",
          {},
          {
            taskId,
            ...(reason ? { reason } : {}),
          },
        );
        return jsonResult({ task_id: taskId, dismissed: result.dismissed });
      },
    },
  ];
}
