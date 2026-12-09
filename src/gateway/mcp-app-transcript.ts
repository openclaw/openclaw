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
type TranscriptResult = Omit<McpAppReconstructionData, "toolInput"> & {
  modelToolName: string;
  modelToolCallId: string;
  dispatchTarget?: { id: string; name: string };
};
type TranscriptResultRead =
  | { kind: "restorable"; value: TranscriptResult }
  | { kind: "unavailable" };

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

function readToolInputFromMessage(
  value: unknown,
  result: TranscriptResult,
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
      result.modelToolCallId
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
    if (blockToolName !== result.modelToolName) {
      continue;
    }
    const input = block?.arguments ?? block?.input ?? block?.args ?? {};
    if (!result.dispatchTarget) {
      return { input };
    }
    const { id, name } = result.dispatchTarget;
    const call = readDispatchCall(prepareDispatchArguments(input), (selector) =>
      selector === id || selector === name ? [id] : [],
    );
    return "error" in call || (call.id !== id && call.id !== name)
      ? undefined
      : { input: call.input };
  }
  return undefined;
}

function readCallToolResult(
  message: Record<string, unknown>,
  details: Record<string, unknown>,
): CallToolResult {
  const content = Array.isArray(message.content)
    ? message.content.flatMap((value) => {
        const parsed = ContentBlockSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const structuredContent = asOptionalRecord(details.structuredContent);
  return {
    content,
    ...(structuredContent ? { structuredContent } : {}),
    ...(message.isError === true || details.status === "error" ? { isError: true } : {}),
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

function readTranscriptResult(
  value: unknown,
  lookup: McpAppTranscriptLookup,
): TranscriptResultRead | undefined {
  const message = asOptionalRecord(value);
  if (!message || normalizeOptionalString(message.role)?.toLowerCase() !== "toolresult") {
    return undefined;
  }
  const modelToolName =
    normalizeOptionalString(message.toolName) ?? normalizeOptionalString(message.tool_name);
  const dispatched = isToolCallDispatcherName(modelToolName);
  const outerDetails = asOptionalRecord(message.details);
  const result = dispatched ? asOptionalRecord(outerDetails?.result) : message;
  const details = asOptionalRecord(result?.details);
  if (!result || !details) {
    return undefined;
  }
  const preview = asOptionalRecord(details.mcpAppPreview);
  const rawDescriptor = asOptionalRecord(preview?.mcpApp);
  if (!matchesLookup(rawDescriptor, lookup)) {
    return undefined;
  }
  const descriptor = readDescriptor(rawDescriptor);
  const modelToolCallId = normalizeOptionalString(message.toolCallId);
  const tool = dispatched ? asOptionalRecord(outerDetails?.tool) : undefined;
  const id = normalizeOptionalString(tool?.id);
  const name = normalizeOptionalString(tool?.name);
  const dispatchTarget = id && name ? { id, name } : undefined;
  if (!descriptor || !modelToolName || !modelToolCallId || (dispatched && !dispatchTarget)) {
    return { kind: "unavailable" };
  }
  const matchesCall = dispatched
    ? descriptor.toolCallId.startsWith(
        `tool_call:${modelToolCallId.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 120)}:`,
      )
    : modelToolCallId === descriptor.toolCallId;
  if (
    !matchesCall ||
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
      modelToolName,
      modelToolCallId,
      dispatchTarget,
      toolResult: readCallToolResult(result, details),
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
  let input: ReturnType<typeof readToolInputFromMessage>;
  messageIndex = 0;
  visitTranscript((message) => {
    if (messageIndex < resultIndex) {
      input = readToolInputFromMessage(message, resolvedResult) ?? input;
    }
    messageIndex += 1;
  });
  if (!input) {
    return undefined;
  }
  return {
    descriptor: resolvedResult.descriptor,
    toolResult: resolvedResult.toolResult,
    toolInput: input.input,
  };
}
