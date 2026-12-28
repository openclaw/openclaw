import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import {
  compactCommandResultDetails,
  unwrapToolCallForDisplay,
} from "../agents/tool-display-call.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import {
  automationCreationCall,
  automationCreationFromToolDetails,
} from "../chat/automation-job-result.js";
import { boundedJsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import {
  readCollectedSubagentCompletions,
  readCollectionErrorCount,
  SUBAGENT_COMPLETION_OUTCOMES,
} from "../shared/subagent-completion.js";
import { TRAJECTORY_RUNTIME_DATA_STRING_MAX_CHARS } from "../trajectory/paths.js";

export const NESTED_TOOL_ACTIVITY_CUSTOM_TYPE = "openclaw.nested-tool.v1";

const omittedResultText = "[Nested tool output omitted: exceeds display limit]";

const correlationId = z.string().min(1).max(TRAJECTORY_RUNTIME_DATA_STRING_MAX_CHARS);
const activityDetails = z
  .object({
    runId: correlationId,
    scopeId: correlationId,
    afterEntryId: correlationId.nullable(),
    startOrder: z.number().int().nonnegative(),
    parentToolCallId: correlationId.optional(),
    toolCallId: correlationId,
    toolName: z.string().min(1).max(256),
    input: z.unknown(),
    subagentCompletions: z
      .array(
        z.object({
          runId: correlationId,
          sessionKey: correlationId,
          label: z.string().optional(),
          outcome: z.enum(SUBAGENT_COMPLETION_OUTCOMES).optional(),
        }),
      )
      .optional(),
    subagentCollectionErrors: z.number().int().positive().optional(),
    result: z.object({ content: z.array(z.unknown()), details: z.unknown().optional() }),
    isError: z.boolean(),
    startedAt: z.number().finite(),
    timestamp: z.number().finite(),
  })
  .strict();
const activitySchema = z.object({
  role: z.literal("custom"),
  customType: z.literal(NESTED_TOOL_ACTIVITY_CUSTOM_TYPE),
  display: z.literal(true),
  excludeFromContext: z.literal(true),
  content: z.literal(""),
  details: activityDetails,
  resultOmitted: z.boolean().optional(),
  timestamp: z.number().finite(),
});
let compiledActivitySchema: typeof activitySchema | undefined;

function getActivitySchema() {
  return (compiledActivitySchema ??= z.compile(activitySchema));
}

export type NestedToolActivity = z.infer<typeof activitySchema>;

export function readNestedToolActivity(value: unknown): NestedToolActivity | undefined {
  if (asOptionalRecord(value)?.customType !== NESTED_TOOL_ACTIVITY_CUSTOM_TYPE) {
    return undefined;
  }
  const parsed = getActivitySchema().safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readOwnNestedToolActivity(value: unknown): NestedToolActivity | undefined {
  const record = asOptionalRecord(value);
  return readNestedToolActivity(record?.display === false ? { ...record, display: true } : value);
}

export function createNestedToolActivity(
  details: Omit<NestedToolActivity["details"], "result"> & { result: unknown },
): NestedToolActivity {
  const collection =
    unwrapToolCallForDisplay({ name: details.toolName, args: details.input }).name ===
    "agents_wait";
  const completions = collection ? readCollectedSubagentCompletions(details.result) : [];
  const errors = collection ? readCollectionErrorCount(details.result) : 0;
  const input = boundedJsonUtf8Bytes(details.input, 8_192).complete
    ? structuredClone(details.input)
    : (isAutomationsToolName(details.toolName) && automationCreationCall(details.input)) ||
      "[Nested tool input omitted: exceeds display limit]";
  let result = details.result;
  const resultOmitted = !boundedJsonUtf8Bytes(result, 32_768).complete;
  if (resultOmitted) {
    const automationCreation =
      !details.isError && isAutomationsToolName(details.toolName)
        ? automationCreationFromToolDetails(asOptionalRecord(result)?.details)
        : undefined;
    const command = compactCommandResultDetails(details.toolName, result);
    result = {
      content: [{ type: "text", text: omittedResultText }],
      ...(command ? { details: { ...command, persistedDetailsTruncated: true } } : {}),
      ...(automationCreation && boundedJsonUtf8Bytes(automationCreation, 8_192).complete
        ? { details: { automationCreation } }
        : {}),
    };
  }
  return getActivitySchema().parse({
    role: "custom",
    customType: NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,
    display: true,
    excludeFromContext: true,
    content: "",
    resultOmitted,
    details: {
      ...details,
      input,
      result,
      ...(completions.length ? { subagentCompletions: completions } : {}),
      ...(errors ? { subagentCollectionErrors: errors } : {}),
    },
    timestamp: details.startedAt,
  });
}

export function isNestedToolActivityResultOmitted({
  details,
  resultOmitted,
}: NestedToolActivity): boolean {
  if (resultOmitted !== undefined) {
    return resultOmitted;
  }
  const { result } = details;
  const content = asOptionalRecord(result.content[0]);
  return (
    (result.details === undefined ||
      asOptionalRecord(result.details)?.persistedDetailsTruncated === true) &&
    result.content.length === 1 &&
    content?.type === "text" &&
    content.text === omittedResultText
  );
}

export function nestedToolActivityContent(activity: NestedToolActivity) {
  const { input, result, ...call } = activity.details;
  return [
    {
      type: "toolCall",
      id: call.toolCallId,
      runId: call.runId,
      name: call.toolName,
      arguments: input,
      parentToolCallId: call.parentToolCallId,
      timestamp: call.startedAt,
    },
    {
      ...call,
      ...result,
      type: "toolResult",
      ...(isNestedToolActivityResultOmitted(activity) ? { resultOmitted: true } : {}),
    },
  ] as const;
}

export function projectNestedToolActivityForHooks(
  messages: readonly unknown[],
  activities: readonly NestedToolActivity[],
): unknown[] {
  return [
    ...messages,
    ...activities.map((activity) => ({
      ...activity,
      content: JSON.stringify({
        scopeId: activity.details.scopeId,
        toolCallId: activity.details.toolCallId,
        toolName: activity.details.toolName,
        isError: activity.details.isError,
      }),
    })),
  ];
}
