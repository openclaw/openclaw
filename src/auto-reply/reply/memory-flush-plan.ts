import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { resolveEffectiveCompactionReserveTokens } from "../../agents/agent-compaction-constants.js";
import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import { DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR } from "../../agents/agent-settings.js";
import { parseNonNegativeByteSize } from "../../config/byte-size.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isMemoryFlushPlanNativeProviderOwned,
  resolveMemoryFlushPlan,
  type MemoryFlushPlanResolution,
  type MemoryFlushToolsPlan,
} from "../../plugins/memory-state.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { ReplyPayload } from "../types.js";

const log = createSubsystemLogger("auto-reply/memory-flush");
const DEFAULT_MEMORY_FLUSH_SOFT_TOKENS = 4_000;
const DEFAULT_MEMORY_FLUSH_FORCE_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

type MemoryFlushTiming = {
  softThresholdTokens: number;
  forceFlushTranscriptBytes: number;
  reserveTokensFloor: number;
};

type ResolvedMemoryFlushPlan = MemoryFlushPlanResolution["plan"] & MemoryFlushTiming;

export type MemoryFlushPlanForRunResolution = Omit<MemoryFlushPlanResolution, "plan"> & {
  plan: ResolvedMemoryFlushPlan;
};

function resolveMemoryFlushTiming(params: {
  cfg?: OpenClawConfig;
  contextWindowTokens?: number;
}): MemoryFlushTiming | null {
  const defaults = params.cfg?.agents?.defaults?.compaction?.memoryFlush;
  if (defaults?.enabled === false) {
    return null;
  }

  let softThresholdTokens = defaults?.softThresholdTokens ?? DEFAULT_MEMORY_FLUSH_SOFT_TOKENS;
  const forceFlushTranscriptBytes =
    parseNonNegativeByteSize(defaults?.forceFlushTranscriptBytes) ??
    DEFAULT_MEMORY_FLUSH_FORCE_TRANSCRIPT_BYTES;
  let reserveTokensFloor = DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR;
  const contextWindowTokens = Math.floor(
    asNonNegativeFiniteNumber(params.contextWindowTokens) ?? 0,
  );
  if (contextWindowTokens > 0) {
    reserveTokensFloor = resolveEffectiveCompactionReserveTokens({
      contextTokenBudget: contextWindowTokens,
      reserveTokens: reserveTokensFloor,
    });
    softThresholdTokens = Math.min(
      softThresholdTokens,
      Math.floor((contextWindowTokens - reserveTokensFloor) / 2),
    );
  }

  return {
    softThresholdTokens,
    forceFlushTranscriptBytes,
    reserveTokensFloor,
  };
}

export function isToolsMemoryFlushPlan<Plan extends MemoryFlushPlanResolution["plan"]>(
  plan: Plan,
): plan is Extract<Plan, MemoryFlushToolsPlan> {
  return plan.persistenceToolNames !== undefined;
}

function resolveMemoryFlushPlanForRun(
  params: Parameters<typeof resolveMemoryFlushPlan>[0],
): MemoryFlushPlanForRunResolution | null {
  const timing = resolveMemoryFlushTiming(params);
  if (!timing) {
    return null;
  }
  const resolution = resolveMemoryFlushPlan({ ...params, nowMs: params.nowMs ?? Date.now() });
  if (resolution && isToolsMemoryFlushPlan(resolution.plan) && !resolution.selectedSlotOwner) {
    log.warn(
      `memory flush skipped: plugin "${resolution.pluginId}" supplied a tools-arm plan but is not the selected memory slot owner`,
    );
    return null;
  }
  if (!resolution) {
    return null;
  }
  if (isToolsMemoryFlushPlan(resolution.plan)) {
    const persistenceNames = new Set(resolution.plan.persistenceToolNames);
    const overlappingNames = [
      ...new Set(
        (resolution.plan.lookupToolNames ?? []).filter((name) => persistenceNames.has(name)),
      ),
    ];
    if (overlappingNames.length > 0) {
      log.warn(
        `memory flush skipped: plugin "${resolution.pluginId}" declared overlapping lookup and persistence tools (${overlappingNames.join(", ")})`,
      );
      return null;
    }
  }
  return {
    ...resolution,
    plan: {
      ...resolution.plan,
      softThresholdTokens: resolution.plan.softThresholdTokens ?? timing.softThresholdTokens,
      forceFlushTranscriptBytes:
        resolution.plan.forceFlushTranscriptBytes ?? timing.forceFlushTranscriptBytes,
      reserveTokensFloor: resolution.plan.reserveTokensFloor ?? timing.reserveTokensFloor,
    },
  };
}

type ChatMemoryFlushParams = Parameters<typeof resolveMemoryFlushPlanForRun>[0] & {
  sessionKey?: string;
  incognito?: boolean;
  privateSession?: boolean;
  writable: boolean;
};

/** The notes plan for one chat, or null when no notes may be saved for it. */
export function resolveChatMemoryFlushPlan({
  sessionKey,
  incognito,
  privateSession,
  writable,
  ...params
}: ChatMemoryFlushParams): MemoryFlushPlanForRunResolution | null {
  if (
    incognito ||
    privateSession ||
    isIncognitoSessionKey(sessionKey) ||
    (!writable && !isMemoryFlushPlanNativeProviderOwned())
  ) {
    return null;
  }
  const resolution = resolveMemoryFlushPlanForRun(params);
  return resolution && (writable || isToolsMemoryFlushPlan(resolution.plan)) ? resolution : null;
}

/** An unreadable plan counts as no notes here; the notes run itself reports it. */
export function savesMemoryNotes(params: ChatMemoryFlushParams): boolean {
  try {
    return resolveChatMemoryFlushPlan(params) !== null;
  } catch {
    return false;
  }
}

export function memoryFlushResultIsSilent(result: {
  payloads?: readonly ReplyPayload[];
  meta?: { terminalReply?: AgentRunTerminalReplySnapshot };
}): boolean {
  return result.meta?.terminalReply?.disposition === "silent";
}
