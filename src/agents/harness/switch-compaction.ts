import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import type {
  Usage,
  Message,
  Model,
  SimpleStreamOptions,
  StreamFn,
  Tool,
} from "@openclaw/llm-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  isOperatorAuthorityUnavailable,
  readOperatorAuthorityFailure,
} from "../../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { buildCoreCompactionInstructions } from "../agent-hooks/compaction-instructions.js";
import { minPositiveContextTokens } from "../context-cache.js";
import { readModelServingContextWindow } from "../model-serving-context.js";
import {
  buildDeterministicFallbackCheckpoint,
  CHECKPOINT_BUDGET_TOKENS,
  COLD_HISTORY_SHRINK_STEPS,
  collectCheckpointMessages,
  createColdCheckpointRequest,
  hasCheckpointRecoveryTools,
  runCheckpointCompaction,
} from "../sessions/compaction/checkpoint.js";
import { prepareAgentCompactionWork } from "../sessions/compaction/preparation.js";
import { createCompactionRequestBudget } from "../sessions/compaction/request-budget.js";
import { SAFETY_MARGIN } from "../sessions/context-token-pressure.js";
import { generateSessionEntryId } from "../sessions/session-manager-id.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import type { SettingsManager } from "../sessions/settings-manager.js";
import { hasNonzeroUsage, hasRecordedUsageCost, normalizeUsage } from "../usage.js";
import {
  measureHandoffReplayBytes,
  measureMechanicallyPrunedMessageBytes,
} from "./context-handoff.js";

const log = createSubsystemLogger("agents/switch-compaction");

export const SWITCH_COMPACTION_THRESHOLD_SHARE = 0.5;
const MAX_CACHED_SWITCH_CHECKPOINTS = 256;
const MIN_SWITCH_SUMMARY_BUDGET_TOKENS = 512;

export type SwitchCompactionCandidateRole = "source" | "auxiliary" | "destination";

export type SwitchCompactionCandidate = {
  role: SwitchCompactionCandidateRole;
  provider: string;
  modelId: string;
  route: string;
  contextWindow?: number;
};

export type ResolvedSwitchCompactionTarget = {
  model: Model;
  streamFn: StreamFn;
  options: SimpleStreamOptions;
  contextWindow?: number;
};

export type SwitchCompactionCheckpoint = {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  source: SwitchCompactionCandidateRole | "deterministic-fallback";
  modelRoute?: string;
};

const switchCheckpointCache = new Map<string, SwitchCompactionCheckpoint>();

export function clearSwitchCompactionCheckpoints(): void {
  switchCheckpointCache.clear();
}

function getCachedSwitchCheckpoint(key: string): SwitchCompactionCheckpoint | undefined {
  const existing = switchCheckpointCache.get(key);
  if (!existing) {
    return undefined;
  }
  switchCheckpointCache.delete(key);
  switchCheckpointCache.set(key, existing);
  return existing;
}

function setCachedSwitchCheckpoint(key: string, checkpoint: SwitchCompactionCheckpoint): void {
  if (switchCheckpointCache.has(key)) {
    switchCheckpointCache.delete(key);
  } else if (switchCheckpointCache.size >= MAX_CACHED_SWITCH_CHECKPOINTS) {
    const oldest = switchCheckpointCache.keys().next().value;
    if (oldest !== undefined) {
      switchCheckpointCache.delete(oldest);
    }
  }
  switchCheckpointCache.set(key, checkpoint);
}

function splitModelRoute(route: string): { provider: string; modelId: string } | undefined {
  const slash = route.indexOf("/");
  if (slash <= 0 || slash >= route.length - 1) {
    return undefined;
  }
  return { provider: route.slice(0, slash), modelId: route.slice(slash + 1) };
}

export function estimateHistoryReplayBytes(messages: readonly AgentMessage[]): number {
  return messages.reduce((sum, message) => sum + measureHandoffReplayBytes(message), 0);
}

export function estimateMechanicallyPrunedHistoryBytes(messages: readonly AgentMessage[]): number {
  return messages.reduce((sum, message) => sum + measureMechanicallyPrunedMessageBytes(message), 0);
}

export function selectSwitchCompactionCandidates(params: {
  sourceRoute?: string;
  destination: { provider: string; modelId: string; contextWindow?: number };
  auxiliaryCandidates?: readonly {
    provider: string;
    modelId: string;
    contextWindow?: number;
  }[];
  minAuxiliaryContextTokens?: number;
}): SwitchCompactionCandidate[] {
  const ordered: SwitchCompactionCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: SwitchCompactionCandidate) => {
    if (seen.has(candidate.route)) {
      return;
    }
    seen.add(candidate.route);
    ordered.push(candidate);
  };
  if (params.sourceRoute) {
    const parsed = splitModelRoute(params.sourceRoute);
    if (parsed) {
      push({
        role: "source",
        provider: parsed.provider,
        modelId: parsed.modelId,
        route: params.sourceRoute,
      });
    }
  }
  const minAux = params.minAuxiliaryContextTokens ?? 0;
  for (const aux of params.auxiliaryCandidates ?? []) {
    if (minAux > 0 && !(aux.contextWindow && aux.contextWindow >= minAux)) {
      continue;
    }
    push({
      role: "auxiliary",
      provider: aux.provider,
      modelId: aux.modelId,
      route: `${aux.provider}/${aux.modelId}`,
      contextWindow: aux.contextWindow,
    });
  }
  push({
    role: "destination",
    provider: params.destination.provider,
    modelId: params.destination.modelId,
    route: `${params.destination.provider}/${params.destination.modelId}`,
    contextWindow: params.destination.contextWindow,
  });
  return ordered;
}

function computePromptTokenBudget(params: {
  model: Model;
  contextWindow?: number;
  reserveTokens: number;
  fixedTokens: number;
  maxOutputTokens?: number;
}): number {
  const servingWindow = minPositiveContextTokens(
    params.contextWindow,
    params.model.contextWindow,
    params.model.contextTokens,
    readModelServingContextWindow(params.model),
  );
  if (!servingWindow) {
    return Number.POSITIVE_INFINITY;
  }
  const completionReserve = Math.max(
    params.reserveTokens,
    resolveCompletionTokenReservation(
      params.model,
      params.maxOutputTokens ?? params.model.maxTokens,
      undefined,
    ),
  );
  return Math.max(
    1,
    Math.floor((servingWindow - completionReserve - params.fixedTokens) / SAFETY_MARGIN),
  );
}

export async function resolveSwitchCompactionCheckpoint(params: {
  sessionKey: string;
  previousSummary?: string;
  sourceRoute: string;
  cacheOnly: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertActive?: () => void;
  recordAttempt: (receipt: {
    provider: string;
    model: string;
    usage: Usage;
    timestamp: number;
  }) => void;
  branch: readonly SessionEntry[];
  destinationModel: Model;
  destinationContextTokens: number;
  handoffMaxBytes: number;
  config?: OpenClawConfig;
  settingsManager: Pick<SettingsManager, "getCompactionSettings">;
  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
  systemPrompt: string;
  tools?: Tool[];
  toolNames: ReadonlySet<string>;
  auxiliaryCandidates?: readonly {
    provider: string;
    modelId: string;
    contextWindow?: number;
  }[];
  thresholdShare?: number;
  signal?: AbortSignal;
  resolveTarget: (
    candidate: SwitchCompactionCandidate,
  ) => Promise<ResolvedSwitchCompactionTarget | undefined>;
}): Promise<SwitchCompactionCheckpoint | undefined> {
  if (params.config?.agents?.defaults?.compaction?.enabled === false) {
    return undefined;
  }
  if (!Number.isFinite(params.handoffMaxBytes) || params.handoffMaxBytes <= 0) {
    return undefined;
  }
  const signal = params.signal ?? new AbortController().signal;
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertActive?.();
  };
  const assertRetryable = (error: unknown) => {
    assertCurrent();
    if (isOperatorAuthorityUnavailable(error) || readOperatorAuthorityFailure(error)) {
      throw error;
    }
  };
  assertCurrent();
  const branchPrefix = params.branch;
  const anchorEntry = branchPrefix.at(-1);
  if (!anchorEntry) {
    return undefined;
  }
  const destRoute = `${params.destinationModel.provider}/${params.destinationModel.id}`;
  const cacheKey = [
    params.sessionKey,
    destRoute,
    branchPrefix[0]!.id,
    anchorEntry.id,
    params.handoffMaxBytes,
    hasCheckpointRecoveryTools(params.toolNames) ? "1" : "0",
    params.previousSummary === undefined ? "" : sha256Hex(params.previousSummary),
  ].join("\n");
  const cached = getCachedSwitchCheckpoint(cacheKey);
  if (cached || params.cacheOnly) {
    return cached;
  }
  const historySlice = branchPrefix.flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
  const rawHistoryBytes = estimateHistoryReplayBytes(historySlice);
  const thresholdShare = params.thresholdShare ?? SWITCH_COMPACTION_THRESHOLD_SHARE;
  const thresholdBytes = Math.floor(
    Math.max(0, params.destinationContextTokens) * 4 * thresholdShare,
  );
  if (rawHistoryBytes <= params.handoffMaxBytes || rawHistoryBytes <= thresholdBytes) {
    return undefined;
  }
  const prunedHistoryBytes = estimateMechanicallyPrunedHistoryBytes(historySlice);
  if (prunedHistoryBytes <= Math.max(thresholdBytes, params.handoffMaxBytes)) {
    return undefined;
  }
  const baseSettings = params.settingsManager.getCompactionSettings();
  const settings = {
    ...baseSettings,
    keepRecentTokens: Math.min(
      baseSettings.keepRecentTokens,
      Math.max(1_000, Math.floor(params.handoffMaxBytes / 8)),
    ),
  };
  const entryByMessage = new Map<AgentMessage, { id: string }>();
  const requestBudget = createCompactionRequestBudget({
    contextWindow: params.destinationContextTokens,
    reserveTokens: settings.reserveTokens,
    systemPrompt: params.systemPrompt,
    tools: params.tools,
  });
  let work;
  try {
    work = prepareAgentCompactionWork(
      [...branchPrefix],
      {
        itemId: generateSessionEntryId(),
        settings,
        mode: "auto",
        requestBudget,
      },
      (entry, message) => entryByMessage.set(message, entry),
    );
  } catch (error) {
    assertRetryable(error);
    log.warn("Switch checkpoint preparation failed; keeping the bounded handoff");
    return undefined;
  }
  if (work.status !== "prepared") {
    return undefined;
  }
  const maxSummaryTokens = Math.min(
    CHECKPOINT_BUDGET_TOKENS,
    Math.max(MIN_SWITCH_SUMMARY_BUDGET_TOKENS, Math.floor(params.handoffMaxBytes / 12)),
  );
  const preparation = {
    ...work.preparation,
    summaryTokenBudget: Math.min(
      work.preparation.summaryTokenBudget ?? maxSummaryTokens,
      maxSummaryTokens,
    ),
  };
  const source = {
    messages: collectCheckpointMessages(branchPrefix, preparation, (message) =>
      entryByMessage.get(message),
    ),
    previousSummary: params.previousSummary ?? preparation.previousSummary,
  };
  const additionalInstructions = buildCoreCompactionInstructions(
    undefined,
    preparation.latestUnresolvedUserRequest,
  );
  const candidates = selectSwitchCompactionCandidates({
    sourceRoute: params.sourceRoute,
    destination: {
      provider: params.destinationModel.provider,
      modelId: params.destinationModel.id,
      contextWindow: params.destinationContextTokens,
    },
    auxiliaryCandidates: params.auxiliaryCandidates,
    minAuxiliaryContextTokens: Math.ceil(prunedHistoryBytes / 4),
  });
  for (const candidate of candidates) {
    assertCurrent();
    try {
      assertOperatorModelAllowed(params.operatorAuthority, {
        provider: candidate.provider,
        model: candidate.modelId,
      });
      const target = await params.resolveTarget(candidate);
      assertCurrent();
      if (!target) {
        continue;
      }
      if (target.model.provider !== candidate.provider || target.model.id !== candidate.modelId) {
        assertOperatorModelAllowed(params.operatorAuthority, {
          provider: target.model.provider,
          model: target.model.id,
        });
      }
      const promptTokens = computePromptTokenBudget({
        model: target.model,
        contextWindow: target.contextWindow,
        reserveTokens: settings.reserveTokens,
        fixedTokens: requestBudget.fixedTokens,
        maxOutputTokens: target.options.maxTokens,
      });
      const cold = createColdCheckpointRequest({
        pathEntries: branchPrefix,
        model: target.model,
        streamFn: (...args) => {
          assertCurrent();
          return target.streamFn(...args);
        },
        convertToLlm: params.convertToLlm,
        systemPrompt: params.systemPrompt,
        tools: params.tools,
        options: target.options,
        promptTokens,
        historyStrategy: "even-sample",
        maxOverflowShrinkRetries: COLD_HISTORY_SHRINK_STEPS.length,
        onResponse: ({ usage }) => {
          if (
            usage &&
            (hasNonzeroUsage(normalizeUsage(usage)) || hasRecordedUsageCost(usage.cost))
          ) {
            params.recordAttempt({
              usage,
              provider: target.model.provider,
              model: target.model.id,
              timestamp: Date.now(),
            });
          }
        },
      });
      const result = await runCheckpointCompaction({
        preparation,
        source,
        toolNames: params.toolNames,
        additionalInstructions,
        cold,
        signal,
        assertRetryable,
      });
      const checkpoint: SwitchCompactionCheckpoint = {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
        source: candidate.role,
        modelRoute: candidate.route,
      };
      assertCurrent();
      setCachedSwitchCheckpoint(cacheKey, checkpoint);
      log.info(
        `switch compaction for ${destRoute} via ${candidate.role} (${candidate.route}): ${result.tokensBefore} tokens before`,
      );
      return checkpoint;
    } catch (error) {
      assertRetryable(error);
    }
  }
  assertCurrent();
  const fallback = buildDeterministicFallbackCheckpoint({
    preparation,
    source,
    toolNames: params.toolNames,
  });
  const checkpoint: SwitchCompactionCheckpoint = {
    summary: fallback.summary,
    firstKeptEntryId: fallback.firstKeptEntryId,
    tokensBefore: fallback.tokensBefore,
    source: "deterministic-fallback",
  };
  assertCurrent();
  setCachedSwitchCheckpoint(cacheKey, checkpoint);
  return checkpoint;
}
