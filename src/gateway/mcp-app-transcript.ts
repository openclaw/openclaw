import type { CallToolResult } from "@modelcontextprotocol/client";
import { ContentBlockSchema } from "@modelcontextprotocol/core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  prepareDispatchArguments,
  readDispatchCall,
} from "../../packages/agent-core/src/dispatch-call.js";
import type { BoardMcpAppDescriptor } from "../../packages/gateway-protocol/src/index.js";
import { isToolCallDispatcherName } from "../agents/tool-display-call.js";
import { readNestedToolActivity } from "../sessions/nested-tool-activity.js";

const NESTED_TOOL_INPUT_OMITTED_TEXT = "[Nested tool input omitted: exceeds display limit]";

type McpAppDescriptor = BoardMcpAppDescriptor & {
  viewId: string;
  resultMetaState?: "unavailable";
};

export type McpAppTranscriptLookup = { viewId: string } | { descriptor: BoardMcpAppDescriptor };

export type McpAppReconstructionData = {
  descriptor: McpAppDescriptor;
  toolInput: unknown;
  toolResult: CallToolResult;
};

type TranscriptVisit = (visit: (message: unknown) => void) => void;
type TranscriptInputSource =
  | { kind: "direct"; toolCallId: string; modelToolName: string }
  | {
      kind: "dispatcher";
      outerToolCallId: string;
      modelToolName: string;
      targetIdentifiers: readonly string[];
    }
  | { kind: "inline"; input: unknown }
  | { kind: "nested-omitted"; parentToolCallId?: string; targetIdentifiers: readonly string[] };
type TranscriptResult = Omit<McpAppReconstructionData, "toolInput"> & {
  inputSource: TranscriptInputSource;
};
type TranscriptResultRead =
  | { kind: "restorable"; value: TranscriptResult }
  | { kind: "unavailable" };

function sanitizeToolCallIdPart(value: string): string {
  return (
    value
      .trim()
      .replace(/[^A-Za-z0-9_.:-]+/g, "_")
      .slice(0, 120) || "call"
  );
}

function readDescriptor(value: unknown): McpAppDescriptor | undefined {
  const record = asOptionalRecord(value);
  const viewId = normalizeOptionalString(record?.viewId);
  const serverName = normalizeOptionalString(record?.serverName);
  const toolName = normalizeOptionalString(record?.toolName);
  const uiResourceUri = normalizeOptionalString(record?.uiResourceUri);
  const toolCallId = normalizeOptionalString(record?.toolCallId);
  const rawResultMetaState = record?.resultMetaState;
  const resultMetaState = rawResultMetaState === "unavailable" ? rawResultMetaState : undefined;
  if (
    !viewId ||
    viewId.length > 128 ||
    !serverName ||
    serverName.length > 256 ||
    !toolName ||
    toolName.length > 256 ||
    !uiResourceUri?.startsWith("ui://") ||
    uiResourceUri.length > 2048 ||
    !toolCallId ||
    toolCallId.length > 512 ||
    (rawResultMetaState !== undefined && resultMetaState === undefined)
  ) {
    return undefined;
  }
  return {
    viewId,
    serverName,
    toolName,
    uiResourceUri,
    toolCallId,
    ...(resultMetaState ? { resultMetaState } : {}),
  };
}

function readAssistantToolCallArguments(
  value: unknown,
  toolCallId: string,
  matchesToolName: (blockToolName: string) => boolean,
): { input: unknown } | undefined {
  const message = asOptionalRecord(value);
  if (normalizeOptionalString(message?.role)?.toLowerCase() !== "assistant") {
    return undefined;
  }
  const content = Array.isArray(message?.content) ? message.content : [];
  for (const blockValue of content) {
    const block = asOptionalRecord(blockValue);
    if (
      (normalizeOptionalString(block?.id) ?? normalizeOptionalString(block?.toolCallId)) !==
      toolCallId
    ) {
      continue;
    }
    const type = normalizeOptionalString(block?.type)?.toLowerCase();
    if (type !== "toolcall" && type !== "tool_call" && type !== "tooluse" && type !== "tool_use") {
      continue;
    }
    const blockToolName =
      normalizeOptionalString(block?.name) ??
      normalizeOptionalString(block?.toolName) ??
      normalizeOptionalString(block?.tool_name);
    if (!blockToolName || !matchesToolName(blockToolName)) {
      continue;
    }
    return { input: block?.arguments ?? block?.input ?? block?.args ?? {} };
  }
  return undefined;
}

function unwrapDispatcherArguments(
  rawArgs: unknown,
  targetIdentifiers: readonly string[],
): { input: unknown } | undefined {
  const aliases = targetIdentifiers.filter((entry) => entry.length > 0);
  const canonicalId = aliases[0];
  const knownTargets = new Set(aliases);
  const matchTargets =
    canonicalId !== undefined
      ? (value: string) => (knownTargets.has(value) ? [canonicalId] : [])
      : undefined;
  const parsed = readDispatchCall(prepareDispatchArguments(rawArgs), matchTargets);
  if ("error" in parsed) {
    return undefined;
  }
  return { input: parsed.input };
}

function readCallToolResult(
  rawContent: unknown,
  details: Record<string, unknown>,
  isError: boolean,
): CallToolResult {
  const content = Array.isArray(rawContent)
    ? rawContent.flatMap((value) => {
        const parsed = ContentBlockSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const structuredContent = asOptionalRecord(details.structuredContent);
  return {
    content,
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError || details.status === "error" ? { isError: true } : {}),
  };
}

function matchesLookup(
  rawDescriptor: Record<string, unknown> | undefined,
  lookup: McpAppTranscriptLookup,
): boolean {
  if ("viewId" in lookup) {
    return normalizeOptionalString(rawDescriptor?.viewId) === lookup.viewId;
  }
  const descriptor = lookup.descriptor;
  return (
    normalizeOptionalString(rawDescriptor?.serverName) === descriptor.serverName &&
    normalizeOptionalString(rawDescriptor?.toolName) === descriptor.toolName &&
    normalizeOptionalString(rawDescriptor?.uiResourceUri) === descriptor.uiResourceUri &&
    normalizeOptionalString(rawDescriptor?.toolCallId) === descriptor.toolCallId
  );
}

function readNestedTranscriptResult(
  value: unknown,
  lookup: McpAppTranscriptLookup,
): TranscriptResultRead | undefined {
  const activity = readNestedToolActivity(value);
  if (!activity) {
    return undefined;
  }
  const innerDetails = asOptionalRecord(activity.details.result.details);
  if (!innerDetails) {
    return undefined;
  }
  const preview = asOptionalRecord(innerDetails.mcpAppPreview);
  const rawDescriptor = asOptionalRecord(preview?.mcpApp);
  if (!matchesLookup(rawDescriptor, lookup)) {
    return undefined;
  }
  const descriptor = readDescriptor(rawDescriptor);
  if (!descriptor) {
    return { kind: "unavailable" };
  }
  if (
    activity.details.toolCallId !== descriptor.toolCallId ||
    normalizeOptionalString(innerDetails.mcpServer) !== descriptor.serverName ||
    normalizeOptionalString(innerDetails.mcpTool) !== descriptor.toolName ||
    descriptor.resultMetaState === "unavailable"
  ) {
    return { kind: "unavailable" };
  }
  const inputSource: TranscriptInputSource =
    activity.details.input !== NESTED_TOOL_INPUT_OMITTED_TEXT
      ? { kind: "inline", input: activity.details.input }
      : {
          kind: "nested-omitted",
          parentToolCallId: activity.details.parentToolCallId,
          targetIdentifiers: [
            `mcp:${descriptor.serverName}:${activity.details.toolName}`,
            activity.details.toolName,
          ],
        };
  return {
    kind: "restorable",
    value: {
      descriptor,
      inputSource,
      toolResult: readCallToolResult(
        activity.details.result.content,
        innerDetails,
        activity.details.isError,
      ),
    },
  };
}

function readDispatcherTranscriptResult(
  message: Record<string, unknown>,
  details: Record<string, unknown>,
  modelToolName: string,
  lookup: McpAppTranscriptLookup,
): TranscriptResultRead | undefined {
  if (!isToolCallDispatcherName(modelToolName)) {
    return undefined;
  }
  const innerResult = asOptionalRecord(details.result);
  const innerDetails = asOptionalRecord(innerResult?.details);
  if (!innerResult || !innerDetails) {
    return undefined;
  }
  const preview = asOptionalRecord(innerDetails.mcpAppPreview);
  const rawDescriptor = asOptionalRecord(preview?.mcpApp);
  if (!matchesLookup(rawDescriptor, lookup)) {
    return undefined;
  }
  const descriptor = readDescriptor(rawDescriptor);
  const outerToolCallId = normalizeOptionalString(message.toolCallId);
  if (!descriptor || !outerToolCallId) {
    return { kind: "unavailable" };
  }
  const expectedPrefix = `tool_call:${sanitizeToolCallIdPart(outerToolCallId)}:`;
  if (
    !descriptor.toolCallId.startsWith(expectedPrefix) ||
    normalizeOptionalString(innerDetails.mcpServer) !== descriptor.serverName ||
    normalizeOptionalString(innerDetails.mcpTool) !== descriptor.toolName ||
    descriptor.resultMetaState === "unavailable"
  ) {
    return { kind: "unavailable" };
  }
  const toolMeta = asOptionalRecord(details.tool);
  const targetIdentifiers = [
    normalizeOptionalString(toolMeta?.id) ?? "",
    normalizeOptionalString(toolMeta?.name) ?? "",
  ];
  return {
    kind: "restorable",
    value: {
      descriptor,
      inputSource: {
        kind: "dispatcher",
        outerToolCallId,
        modelToolName,
        targetIdentifiers,
      },
      toolResult: readCallToolResult(
        innerResult.content,
        innerDetails,
        message.isError === true || innerResult.isError === true,
      ),
    },
  };
}

function readTranscriptResult(
  value: unknown,
  lookup: McpAppTranscriptLookup,
): TranscriptResultRead | undefined {
  const nestedRead = readNestedTranscriptResult(value, lookup);
  if (nestedRead) {
    return nestedRead;
  }
  const message = asOptionalRecord(value);
  if (!message || normalizeOptionalString(message.role)?.toLowerCase() !== "toolresult") {
    return undefined;
  }
  const details = asOptionalRecord(message.details);
  if (!details) {
    return undefined;
  }
  const modelToolName =
    normalizeOptionalString(message.toolName) ?? normalizeOptionalString(message.tool_name);
  const preview = asOptionalRecord(details.mcpAppPreview);
  const rawDescriptor = asOptionalRecord(preview?.mcpApp);
  if (!matchesLookup(rawDescriptor, lookup)) {
    return modelToolName
      ? readDispatcherTranscriptResult(message, details, modelToolName, lookup)
      : undefined;
  }
  const descriptor = readDescriptor(rawDescriptor);
  if (!descriptor || !modelToolName) {
    return { kind: "unavailable" };
  }
  if (
    normalizeOptionalString(message.toolCallId) !== descriptor.toolCallId ||
    normalizeOptionalString(details.mcpServer) !== descriptor.serverName ||
    normalizeOptionalString(details.mcpTool) !== descriptor.toolName ||
    descriptor.resultMetaState === "unavailable"
  ) {
    return { kind: "unavailable" };
  }
  return {
    kind: "restorable",
    value: {
      descriptor,
      inputSource: {
        kind: "direct",
        toolCallId: descriptor.toolCallId,
        modelToolName,
      },
      toolResult: readCallToolResult(message.content, details, message.isError === true),
    },
  };
}

/** Searches the full active transcript without retaining its messages in memory. */
export function selectMcpAppReconstructionData(
  visitTranscript: TranscriptVisit,
  lookup: McpAppTranscriptLookup,
): McpAppReconstructionData | undefined {
  let resultRead: TranscriptResultRead | undefined;
  let resultIndex = -1;
  let messageIndex = 0;
  visitTranscript((message) => {
    const read = readTranscriptResult(message, lookup);
    if (read) {
      resultRead = read;
      resultIndex = messageIndex;
    }
    messageIndex += 1;
  });
  if (!resultRead || resultRead.kind === "unavailable") {
    return undefined;
  }
  const resolvedResult = resultRead.value;
  const { inputSource, ...reconstruction } = resolvedResult;
  if (inputSource.kind === "inline") {
    return { ...reconstruction, toolInput: inputSource.input };
  }
  if (inputSource.kind === "nested-omitted" && !inputSource.parentToolCallId) {
    return undefined;
  }

  let nestedInput: { input: unknown } | undefined;
  let assistantInput: { input: unknown } | undefined;
  messageIndex = 0;
  visitTranscript((message) => {
    if (messageIndex < resultIndex) {
      if (inputSource.kind === "direct") {
        assistantInput =
          readAssistantToolCallArguments(
            message,
            inputSource.toolCallId,
            (name) => name === inputSource.modelToolName,
          ) ?? assistantInput;
      } else if (inputSource.kind === "dispatcher") {
        const activity = readNestedToolActivity(message);
        if (
          activity &&
          activity.details.toolCallId === resolvedResult.descriptor.toolCallId &&
          (!activity.details.parentToolCallId ||
            activity.details.parentToolCallId === inputSource.outerToolCallId) &&
          activity.details.input !== NESTED_TOOL_INPUT_OMITTED_TEXT
        ) {
          nestedInput = { input: activity.details.input };
        }
        const rawCall = readAssistantToolCallArguments(
          message,
          inputSource.outerToolCallId,
          (name) => name === inputSource.modelToolName,
        );
        if (rawCall) {
          assistantInput =
            unwrapDispatcherArguments(rawCall.input, inputSource.targetIdentifiers) ??
            assistantInput;
        }
      } else if (inputSource.parentToolCallId) {
        const rawCall = readAssistantToolCallArguments(
          message,
          inputSource.parentToolCallId,
          (name) => isToolCallDispatcherName(name),
        );
        if (rawCall) {
          assistantInput =
            unwrapDispatcherArguments(rawCall.input, inputSource.targetIdentifiers) ??
            assistantInput;
        }
      }
    }
    messageIndex += 1;
  });
  const resolvedInput = nestedInput ?? assistantInput;
  if (!resolvedInput) {
    return undefined;
  }
  return { ...reconstruction, toolInput: resolvedInput.input };
}
