import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import type { Message, Model, SimpleStreamOptions, StreamFn, Tool } from "@openclaw/llm-core";
import { compactionSummaryMaxTokens } from "../../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { buildCoreCompactionInstructions } from "../agent-hooks/compaction-instructions.js";
import { minPositiveContextTokens } from "../context-cache.js";
import { readModelServingContextWindow } from "../model-serving-context.js";
import {
  buildDeterministicFallbackCheckpoint,
  CHECKPOINT_BUDGET_TOKENS,
  COLD_HISTORY_SHRINK_STEPS,
  collectCheckpointMessages,
  createColdCheckpointRequest,
  runCheckpointCompaction,
} from "../sessions/compaction/checkpoint.js";
import { prepareAgentCompactionWork } from "../sessions/compaction/preparation.js";
import { createCompactionRequestBudget } from "../sessions/compaction/request-budget.js";
import { SAFETY_MARGIN } from "../sessions/context-token-pressure.js";
import type { ModelRegistry } from "../sessions/model-registry.js";
import { generateSessionEntryId } from "../sessions/session-manager-id.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { createSessionStreamFn } from "../sessions/session-stream.js";
import type { SettingsManager } from "../sessions/settings-manager.js";
import {
  findSwitchPreviousRoute,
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
    if (aux.contextWindow !== undefined && minAux > 0 && aux.contextWindow < minAux) {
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
  messages: readonly AgentMessage[];
  recorded?: readonly AgentMessage[];
  pendingStart: number;
  branch: readonly SessionEntry[];
  destinationModel: Model;
  destinationContextTokens: number;
  handoffMaxBytes: number;
  config?: OpenClawConfig;
  settingsManager: Pick<SettingsManager, "getCompactionSettings" | "getProviderRetrySettings">;
  modelRegistry?: ModelRegistry;
  destinationStreamFn?: StreamFn;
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
  resolveTarget?: (
    candidate: SwitchCompactionCandidate,
  ) => Promise<ResolvedSwitchCompactionTarget | undefined>;
}): Promise<SwitchCompactionCheckpoint | undefined> {
  if (params.config?.agents?.defaults?.compaction?.enabled === false) {
    return undefined;
  }
  if (!Number.isFinite(params.handoffMaxBytes) || params.handoffMaxBytes <= 0) {
    return undefined;
  }
  if (params.branch.length === 0 || params.pendingStart <= 0) {
    return undefined;
  }
  const destRoute = `${params.destinationModel.provider}/${params.destinationModel.id}`;
  const lastAnswerRoute = findSwitchPreviousRoute({
    messages: params.messages,
    route: destRoute,
    pendingStart: params.pendingStart,
    recorded: params.recorded,
  });
  if (!lastAnswerRoute || lastAnswerRoute === destRoute) {
    return undefined;
  }
  let switchBoundaryEnd = params.pendingStart;
  let continuingDestRun = false;
  for (let index = params.pendingStart - 1; index >= 0; index -= 1) {
    const message = params.messages[index]!;
    if (message.role === "assistant" && message.provider && message.model) {
      const msgRoute = `${message.provider}/${message.model}`;
      if (msgRoute === destRoute) {
        continuingDestRun = true;
        switchBoundaryEnd = index;
        continue;
      }
      break;
    }
    if (continuingDestRun) {
      switchBoundaryEnd = index;
    }
  }
  const historySlice = params.messages.slice(0, switchBoundaryEnd);
  if (historySlice.length === 0) {
    return undefined;
  }
  const lastHistoryMessage = historySlice.at(-1)!;
  let boundaryBranchIndex = params.branch.length - 1;
  for (let index = params.branch.length - 1; index >= 0; index -= 1) {
    const entry = params.branch[index]!;
    if (entry.type === "message" && entry.message === lastHistoryMessage) {
      boundaryBranchIndex = index;
      break;
    }
    if (
      entry.type === "message" &&
      entry.message.role === lastHistoryMessage.role &&
      Reflect.get(entry.message, "timestamp") === Reflect.get(lastHistoryMessage, "timestamp")
    ) {
      boundaryBranchIndex = index;
      break;
    }
  }
  const branchPrefix = params.branch.slice(0, boundaryBranchIndex + 1);
  const anchorEntry = branchPrefix.findLast((entry) => entry.type === "message");
  const cacheKey = anchorEntry
    ? `${params.sessionKey}\n${destRoute}\n${anchorEntry.id}\n${params.handoffMaxBytes}`
    : undefined;
  if (cacheKey) {
    const cached = getCachedSwitchCheckpoint(cacheKey);
    if (cached) {
      return cached;
    }
  }
  if (continuingDestRun) {
    return undefined;
  }
  const rawHistoryBytes = estimateHistoryReplayBytes(historySlice);
  const thresholdShare = params.thresholdShare ?? SWITCH_COMPACTION_THRESHOLD_SHARE;
  const thresholdBytes = Math.floor(
    Math.max(0, params.destinationContextTokens) * 4 * thresholdShare,
  );
  if (rawHistoryBytes <= params.handoffMaxBytes || rawHistoryBytes < thresholdBytes) {
    return undefined;
  }
  const prunedHistoryBytes = estimateMechanicallyPrunedHistoryBytes(historySlice);
  if (prunedHistoryBytes < thresholdBytes) {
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
  const work = prepareAgentCompactionWork(
    [...branchPrefix],
    {
      itemId: generateSessionEntryId(),
      settings,
      mode: "auto",
      requestBudget,
    },
    (entry, message) => entryByMessage.set(message, entry),
  );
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
    previousSummary: preparation.previousSummary,
  };
  const additionalInstructions = buildCoreCompactionInstructions(
    undefined,
    preparation.latestUnresolvedUserRequest,
  );
  const candidates = selectSwitchCompactionCandidates({
    sourceRoute: lastAnswerRoute,
    destination: {
      provider: params.destinationModel.provider,
      modelId: params.destinationModel.id,
      contextWindow: params.destinationContextTokens,
    },
    auxiliaryCandidates: params.auxiliaryCandidates,
    minAuxiliaryContextTokens: Math.ceil(prunedHistoryBytes / 4),
  });
  const defaultResolveTarget = async (
    candidate: SwitchCompactionCandidate,
  ): Promise<ResolvedSwitchCompactionTarget | undefined> => {
    if (candidate.role === "destination") {
      const streamFn =
        params.destinationStreamFn ??
        (params.modelRegistry
          ? createSessionStreamFn(
              params.modelRegistry,
              params.settingsManager as SettingsManager,
              undefined,
            )
          : undefined);
      if (!streamFn) {
        return undefined;
      }
      return {
        model: params.destinationModel,
        streamFn,
        options: {
          maxTokens: compactionSummaryMaxTokens(params.destinationModel, settings.reserveTokens),
        },
        contextWindow: params.destinationContextTokens,
      };
    }
    if (!params.modelRegistry) {
      return undefined;
    }
    const found = params.modelRegistry.find(candidate.provider, candidate.modelId);
    if (!found) {
      return undefined;
    }
    const auth = await params.modelRegistry.getApiKeyAndHeaders(found);
    if (!auth.ok) {
      return undefined;
    }
    const streamFn = createSessionStreamFn(
      params.modelRegistry,
      params.settingsManager as SettingsManager,
      undefined,
    );
    return {
      model: found,
      streamFn,
      options: {
        apiKey: auth.apiKey,
        headers: auth.headers,
        maxTokens: compactionSummaryMaxTokens(found, settings.reserveTokens),
      },
      contextWindow: found.contextWindow ?? found.contextTokens,
    };
  };
  const resolveTarget = params.resolveTarget ?? defaultResolveTarget;
  const signal = params.signal ?? new AbortController().signal;
  const failures: string[] = [];
  for (const candidate of candidates) {
    if (signal.aborted) {
      return undefined;
    }
    let target: ResolvedSwitchCompactionTarget | undefined;
    try {
      target = await resolveTarget(candidate);
    } catch (error) {
      failures.push(`${candidate.role} (${candidate.route}): ${formatErrorMessage(error)}`);
      continue;
    }
    if (!target) {
      failures.push(`${candidate.role} (${candidate.route}): unavailable`);
      continue;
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
      streamFn: target.streamFn,
      convertToLlm: params.convertToLlm,
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      options: target.options,
      promptTokens,
      historyStrategy: "even-sample",
      maxOverflowShrinkRetries: COLD_HISTORY_SHRINK_STEPS.length,
    });
    try {
      const result = await runCheckpointCompaction({
        preparation,
        source,
        toolNames: params.toolNames,
        additionalInstructions,
        cold,
        signal,
      });
      const checkpoint: SwitchCompactionCheckpoint = {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
        source: candidate.role,
        modelRoute: candidate.route,
      };
      if (cacheKey) {
        setCachedSwitchCheckpoint(cacheKey, checkpoint);
      }
      log.info(
        `switch compaction for ${destRoute} via ${candidate.role} (${candidate.route}): ${result.tokensBefore} tokens before`,
      );
      return checkpoint;
    } catch (error) {
      if (signal.aborted) {
        return undefined;
      }
      const message = formatErrorMessage(error);
      failures.push(`${candidate.role} (${candidate.route}): ${message}`);
      log.warn(`switch compaction via ${candidate.role} (${candidate.route}) failed: ${message}`);
    }
  }
  const fallback = buildDeterministicFallbackCheckpoint({
    preparation,
    source,
    toolNames: params.toolNames,
    reason: failures.join("; "),
  });
  const checkpoint: SwitchCompactionCheckpoint = {
    summary: fallback.summary,
    firstKeptEntryId: fallback.firstKeptEntryId,
    tokensBefore: fallback.tokensBefore,
    source: "deterministic-fallback",
  };
  if (cacheKey) {
    setCachedSwitchCheckpoint(cacheKey, checkpoint);
  }
  log.warn(
    `switch compaction for ${destRoute} used deterministic fallback (${failures.join("; ")})`,
  );
  return checkpoint;
}
