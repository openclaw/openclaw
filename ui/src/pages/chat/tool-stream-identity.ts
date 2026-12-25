import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asToolRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  isToolCallContentType,
  isToolResultContentType,
  resolveToolUseId,
} from "../../../../src/chat/tool-content.js";
import type { ChatStreamSegment } from "../../lib/chat/chat-types.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { readPreparedActivity } from "../../lib/chat/prepared-activity.ts";
import { lastUserMessageIndex } from "./stream-causal-boundary.ts";
import type { LiveToolStreamState } from "./tool-stream-contract.ts";

type ToolMessageRef = {
  id: string;
  runId?: string;
};

type LiveToolStreamRef = ToolMessageRef & {
  identity: string;
};

const TOOL_NAME_FIELDS = ["toolName", "tool_name"] as const;

export function buildToolStreamIdentity(runId: string, toolCallId: string): string {
  return JSON.stringify([runId, toolCallId]);
}

export function toolStreamIdentityRunId(identity: string): string | undefined {
  const parts = safeParseJson(identity);
  return Array.isArray(parts) &&
    parts.length === 2 &&
    typeof parts[0] === "string" &&
    typeof parts[1] === "string"
    ? parts[0]
    : undefined;
}

function isToolMessageContentBlock(block: Record<string, unknown>): boolean {
  return isToolCallContentType(block.type) || isToolResultContentType(block.type);
}

export function extractToolMessageRefs(
  message: unknown,
  settledCalls?: ReadonlySet<string>,
): ToolMessageRef[] {
  const record = asToolRecord(message);
  if (!record) {
    return [];
  }

  const refs = new Map<string, ToolMessageRef>();
  const add = (id: string | undefined, runId: string | undefined, result: boolean) => {
    if (id && (result || !settledCalls || settledCalls.has(id))) {
      refs.set(buildToolStreamIdentity(runId ?? "", id), { id, runId });
    }
  };
  const blocks = Array.isArray(record.content)
    ? record.content.filter(
        (block): block is Record<string, unknown> => Boolean(block) && typeof block === "object",
      )
    : [];
  const topLevelToolId = resolveToolUseId({ ...record, id: undefined });
  const topLevelRunId =
    readSessionMessageIdentity(record)?.runId ?? normalizeOptionalString(record.runId);
  const role = record.role;
  const isResult = typeof role === "string" && normalizeRoleForGrouping(role) === "tool";
  if (
    topLevelToolId &&
    (isResult ||
      TOOL_NAME_FIELDS.some((field) => normalizeOptionalString(record[field])) ||
      blocks.some(isToolMessageContentBlock))
  ) {
    add(topLevelToolId, topLevelRunId, isResult);
  }
  for (const block of blocks) {
    const result = isToolResultContentType(block.type);
    if (result || isToolCallContentType(block.type)) {
      add(
        resolveToolUseId(block) ?? topLevelToolId,
        normalizeOptionalString(block.runId) ?? topLevelRunId,
        result,
      );
    }
  }

  return [...refs.values()];
}

export function resolveLiveToolStreamRefs(state: LiveToolStreamState): LiveToolStreamRef[] {
  return state.toolStreamOrder.map((identity) => {
    const entry = state.toolStreamById.get(identity);
    const id = normalizeOptionalString(entry?.toolCallId) ?? identity;
    const runId = normalizeOptionalString(entry?.runId);
    return { identity, id, runId };
  });
}

export function createSegmentToolRefReader(refs: LiveToolStreamRef[]) {
  let index = 0;
  return (segment: ChatStreamSegment) => {
    const itemId = normalizeOptionalString(segment.itemId);
    return {
      itemId,
      runId: normalizeOptionalString(segment.runId),
      callId: normalizeOptionalString(segment.toolCallId),
      indexed: !itemId && segment.persisted !== true ? refs[index++] : undefined,
    };
  };
}

export function resolveMatchingLiveToolIdentity(
  ref: ToolMessageRef,
  liveToolRefs: LiveToolStreamRef[],
): string | undefined {
  const matches = liveToolRefs.filter(
    (liveRef) =>
      liveRef.id === ref.id && (!ref.runId || !liveRef.runId || liveRef.runId === ref.runId),
  );
  return matches.length === 1 ? matches[0]?.identity : undefined;
}

export function persistedCurrentToolStreamIds(
  messages: unknown[],
  state: LiveToolStreamState & { chatRunId?: string | null },
): Set<string> {
  const liveToolRefs = resolveLiveToolStreamRefs(state);
  const matchedToolIds = new Set<string>();
  if (liveToolRefs.length === 0) {
    return matchedToolIds;
  }
  const lastUser = lastUserMessageIndex(messages);
  for (let index = lastUser + 1; index < messages.length; index++) {
    const message = messages[index];
    const settledCalls = new Set(
      readPreparedActivity(message)
        .filter((item) => item.phase === "end" && !item.unpairedCall)
        .map((item) => item.toolCallId ?? item.itemId),
    );
    for (const ref of extractToolMessageRefs(message, settledCalls)) {
      const identity = resolveMatchingLiveToolIdentity(ref, liveToolRefs);
      if (identity && (ref.runId || !state.toolStreamById.get(identity)?.retainedAfterSend)) {
        matchedToolIds.add(identity);
      }
    }
  }
  const pending = new Set<string>();
  for (const { identity, runId } of liveToolRefs) {
    if (
      runId !== state.chatRunId &&
      !matchedToolIds.has(identity) &&
      state.toolStreamById.get(identity)?.resultReceived
    ) {
      pending.add(identity);
    }
  }
  const resultsOnly = new Set<string>();
  for (let index = lastUser - 1; index >= 0 && pending.size; index--) {
    for (const ref of extractToolMessageRefs(messages[index], resultsOnly)) {
      if (ref.runId) {
        const identity = buildToolStreamIdentity(ref.runId, ref.id);
        if (pending.delete(identity)) {
          matchedToolIds.add(identity);
        }
      }
    }
  }
  return matchedToolIds;
}
