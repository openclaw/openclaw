import { registerSessionResourceCleanup } from "@openclaw/ai/internal/runtime";
import {
  sortPromptCacheToolsByName,
  splitSystemPromptCacheBoundary,
} from "@openclaw/ai/internal/shared";
import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { ContextEnginePromptCacheObservationChange as PromptCacheChange } from "../../context-engine/types.js";
import { createDedupeCache } from "../../infra/dedupe.js";
import type { Message } from "../../llm/types.js";
import type { NormalizedUsage } from "../usage.js";
import { log } from "./logger.js";
import {
  describePromptCacheFactChanges,
  describeToolChanges,
  type PromptCacheToolSnapshot,
  describePromptCacheSectionChanges,
  fingerprintPromptSections,
  formatChangedPromptSections,
  type PromptSectionDigests,
} from "./prompt-cache-facts.js";
import {
  describeHistoryChange,
  fingerprintMessage,
  sameHistoryFingerprint,
  type PromptHistoryFingerprint,
} from "./prompt-cache-history.js";
import { describeProviderPrefix } from "./prompt-cache-provider-prefix.js";
import type { ProviderPromptState } from "./provider-prompt-state.js";

type PromptHistoryRewriteReason = "compaction" | "pruning";
type PromptCacheIdentity = { sessionId: string; promptCacheKey?: string; sessionKey?: string };

export type { PromptCacheChange };

type PromptCacheToolDescriptor = {
  readonly name?: string;
  readonly description?: string;
  readonly parameters?: object;
};

type PromptCacheSnapshot = {
  provider: string;
  modelId: string;
  modelApi?: string | null;
  cacheRetention?: "none" | "short" | "long";
  streamStrategy: string;
  transport?: string;
  systemPromptDigest: string;
  systemPromptSections?: PromptSectionDigests;
  systemPromptSuffixDigest?: string;
  systemPromptSuffixSections?: PromptSectionDigests;
  toolDigest: string;
  toolCount: number;
  tools: readonly PromptCacheToolSnapshot[];
};

type PromptCacheTracker = {
  sessionId: string;
  sessionKey?: string;
  history: PromptHistoryFingerprint[];
  historyBytes: number;
  minimumAnchorIndex: number;
  declaredRewrites?: Set<PromptHistoryRewriteReason>;
  snapshot: PromptCacheSnapshot;
  lastCacheRead: number | null;
  lastCacheWrite: number;
  lastReusable: number | null;
  lastCacheReadSnapshot?: PromptCacheSnapshot;
  lastProviderPrompt?: ProviderPromptState["lastAttempt"];
  requestCacheKeyPresent?: boolean;
  requestedAt: number;
  lastMeasuredRequestedAt?: number;
  pendingChanges: PromptCacheChange[] | null;
  unmeasuredChanges?: PromptCacheChange[] | null;
  // Changes from requests that never settled (aborted attempt, replaced
  // observer). Kept only to decide whether a declaration label is safe;
  // never reported as drop changes, so an unsettled change cannot promote
  // an otherwise unattributed partial drop from debug to warn (#219137).
  unsettledChanges?: PromptCacheChange[] | null;
  toolPinChanged?: boolean;
  systemPromptRebuilt?: boolean;
  declaredToolsChange?: boolean;
  declaredSystemPromptChange?: boolean;
};

const promptFactSources = new WeakMap<PromptCacheSnapshot, string>();
const toolFactSources = new WeakMap<
  readonly PromptCacheToolSnapshot[],
  Map<PromptCacheToolSnapshot, string>
>();
const MAX_PROMPT_FACT_SOURCE_CHARS = 32_768;
const MAX_TOOL_FACT_SOURCE_CHARS = 16_384;
const trackers = new Map<string, PromptCacheTracker>();
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
let retainedHistoryBytes = 0;

export function clearPromptCacheObservations(sessionId?: string): void {
  if (sessionId === undefined) {
    trackers.clear();
    retainedHistoryBytes = 0;
    return;
  }
  for (const [key, tracker] of trackers) {
    if (tracker.sessionId === sessionId) {
      trackers.delete(key);
      retainedHistoryBytes -= tracker.historyBytes;
    }
  }
}
registerSessionResourceCleanup(clearPromptCacheObservations);

export function readLastPromptCacheKeyFact(sessionKey: string) {
  const chat = sessionKey.trim();
  let last: PromptCacheTracker | undefined;
  for (const tracker of trackers.values()) {
    if (tracker.sessionKey === chat) {
      last = tracker;
    }
  }
  if (last?.requestCacheKeyPresent === undefined) {
    return undefined;
  }
  const { provider, modelId, modelApi } = last.snapshot;
  return { provider, modelId, modelApi, cacheKeyPresent: last.requestCacheKeyPresent };
}

const toolSchemaFingerprints = new WeakMap<object, string>();
const MAX_TRACKERS = 512;
const historyRewriteWarnings = createDedupeCache({ ttlMs: 0, maxSize: MAX_TRACKERS });
const prefixChangeWarnings = createDedupeCache({ ttlMs: 0, maxSize: MAX_TRACKERS });
const MAX_NAMED_SECTION_CHANGES = 8;
const MIN_CACHE_BREAK_TOKEN_DROP = 1_000;
const MAX_STABLE_CACHE_READ_RATIO = 0.95;

function buildTrackerKey(params: PromptCacheIdentity): string {
  return JSON.stringify([
    params.sessionId,
    params.promptCacheKey?.trim() || params.sessionKey?.trim() || params.sessionId,
  ]);
}

function diffSnapshots(
  previous: PromptCacheSnapshot,
  next: PromptCacheSnapshot,
): PromptCacheChange[] | null {
  const changes: PromptCacheChange[] = [];
  if (previous.provider !== next.provider || previous.modelId !== next.modelId) {
    changes.push({
      code: "model",
      detail: `${previous.provider}/${previous.modelId} -> ${next.provider}/${next.modelId}`,
    });
  } else if ((previous.modelApi ?? null) !== (next.modelApi ?? null)) {
    changes.push({
      code: "model",
      detail: `${previous.modelApi ?? "unknown"} -> ${next.modelApi ?? "unknown"}`,
    });
  }
  for (const code of ["cacheRetention", "transport", "streamStrategy"] as const) {
    if (previous[code] !== next[code]) {
      changes.push({
        code,
        detail: `${previous[code] ?? "default"} -> ${next[code] ?? "default"}`,
      });
    }
  }
  for (const [code, detail] of [
    ["systemPrompt", "system prompt digest changed"],
    ["systemPromptSuffix", "system prompt suffix digest changed"],
  ] as const) {
    if (previous[`${code}Digest`] !== next[`${code}Digest`]) {
      const before = previous[`${code}Sections`];
      const after = next[`${code}Sections`];
      changes.push({
        code,
        detail:
          before || after
            ? `${detail} (sections: ${formatChangedPromptSections(before, after)})`
            : detail,
      });
    }
  }
  if (previous.toolDigest !== next.toolDigest) {
    changes.push({
      code: "tools",
      detail: describeToolChanges(previous, next),
    });
  }
  return changes.length > 0 ? changes : null;
}

export function collectPromptCacheTools(
  tools: readonly PromptCacheToolDescriptor[],
): PromptCacheToolSnapshot[] {
  const snapshots: PromptCacheToolSnapshot[] = [];
  let descriptionChars = 0;
  const descriptions = new Map<PromptCacheToolSnapshot, string>();
  for (const tool of tools) {
    try {
      const name = tool.name?.trim();
      if (!name) {
        continue;
      }
      const { description, parameters } = tool;
      let schemaDigest: string | undefined;
      if (parameters) {
        schemaDigest =
          getPublishedRuntimeToolInputSchema(parameters)?.canonicalFingerprint ??
          toolSchemaFingerprints.get(parameters);
        if (!schemaDigest) {
          schemaDigest = sha256Hex(stableStringify(parameters));
          toolSchemaFingerprints.set(parameters, schemaDigest);
        }
      }
      const snapshot = {
        name,
        descriptionDigest: description === undefined ? undefined : sha256Hex(description),
        schemaDigest,
      };
      if (
        description !== undefined &&
        descriptionChars + description.length <= MAX_TOOL_FACT_SOURCE_CHARS
      ) {
        descriptionChars += description.length;
        descriptions.set(snapshot, description);
      }
      snapshots.push(snapshot);
    } catch {
      continue;
    }
  }
  const sorted = sortPromptCacheToolsByName(snapshots);
  toolFactSources.set(sorted, descriptions);
  return sorted;
}

function findHistoryRewrite(
  previous: PromptCacheTracker,
  history: PromptHistoryFingerprint[],
  divergence: number,
): PromptCacheChange | undefined {
  for (let index = divergence; index < previous.history.length; index++) {
    const before = previous.history[index]!;
    const after = history[index];
    if (!after || !sameHistoryFingerprint(before, after)) {
      return {
        code: "historyRewrite",
        detail: `message ${index} (${after?.role ?? before.role}) differs from the previous request; history must be append-only; ${describeHistoryChange(before, after)}`,
      };
    }
  }
  return undefined;
}

export function beginPromptCacheObservation(
  params: PromptCacheIdentity & {
    provider: string;
    modelId: string;
    modelApi?: string | null;
    cacheRetention?: "none" | "short" | "long";
    streamStrategy: string;
    transport?: string;
    systemPrompt: string;
    tools: readonly PromptCacheToolSnapshot[];
    messages: readonly Message[];
    turn?: string;
  },
) {
  const key = buildTrackerKey(params);
  const previous = trackers.get(key);
  const requestedAt = Date.now();
  const tools = sortPromptCacheToolsByName(params.tools);
  const descriptions = toolFactSources.get(params.tools);
  if (descriptions) {
    toolFactSources.set(tools, descriptions);
  }
  const splitSystemPrompt = splitSystemPromptCacheBoundary(params.systemPrompt);
  const prefix = splitSystemPrompt?.stablePrefix ?? params.systemPrompt;
  const systemPromptDigest = sha256Hex(prefix);
  const systemPromptSuffixDigest = splitSystemPrompt
    ? sha256Hex(splitSystemPrompt.dynamicSuffix)
    : undefined;
  const snapshot: PromptCacheSnapshot = {
    provider: params.provider,
    modelId: params.modelId,
    modelApi: params.modelApi,
    cacheRetention: params.cacheRetention,
    streamStrategy: params.streamStrategy,
    transport: params.transport,
    systemPromptDigest,
    systemPromptSections: fingerprintPromptSections(
      prefix,
      systemPromptDigest,
      previous?.snapshot.systemPromptDigest,
      previous?.snapshot.systemPromptSections,
    ),
    ...(splitSystemPrompt
      ? {
          systemPromptSuffixDigest,
          systemPromptSuffixSections: fingerprintPromptSections(
            splitSystemPrompt.dynamicSuffix,
            systemPromptSuffixDigest!,
            previous?.snapshot.systemPromptSuffixDigest,
            previous?.snapshot.systemPromptSuffixSections,
          ),
        }
      : {}),
    toolDigest: sha256Hex(stableStringify(tools)),
    toolCount: tools.length,
    tools,
  };
  const suffix = splitSystemPrompt?.dynamicSuffix ?? "";
  if (suffix.length <= MAX_PROMPT_FACT_SOURCE_CHARS) {
    const retained =
      previous && previous.snapshot.systemPromptSuffixDigest === systemPromptSuffixDigest
        ? promptFactSources.get(previous.snapshot)
        : undefined;
    promptFactSources.set(snapshot, retained ?? Buffer.from(suffix, "utf16le").toString("utf16le"));
  }
  let history = previous?.history ?? [];
  let historyBytes = 0;
  for (let index = 0; index < params.messages.length; index++) {
    const fingerprint = fingerprintMessage(params.messages[index]!, previous?.history[index]);
    historyBytes +=
      256 + 2 * (fingerprint.packed.length + fingerprint.layout.length + fingerprint.role.length);
    if (fingerprint !== history[index]) {
      history = history === previous?.history ? history.slice() : history;
      history[index] = fingerprint;
    }
  }
  if (history.length > params.messages.length) {
    history = history.slice(0, params.messages.length);
  }
  if (history !== previous?.history) {
    const layouts = new Map<string, string>();
    for (const fingerprint of history) {
      const shared = layouts.get(fingerprint.layout);
      if (shared !== undefined) {
        fingerprint.layout = shared;
      } else {
        layouts.set(fingerprint.layout, fingerprint.layout);
      }
    }
  }
  const immediate = (previous && diffSnapshots(previous.snapshot, snapshot)) || [];
  const declaredRewrite = Boolean(previous?.declaredRewrites?.size);
  // A non-null pendingChanges means the previous request never settled
  // (aborted attempt, replaced observer). Its changes still decide whether
  // a declaration label is safe, but they are not reported as drop
  // changes: reporting them would reclassify an otherwise unattributed
  // partial drop as tracked-input-change and promote it from debug to
  // warn, undoing #219137 (only complete loss after a cold write warns;
  // other unattributed drops stay at debug). The one pre-existing
  // exception is aggregateToolResultTruncation, which base already
  // carried into the reported list.
  const unsettledChanges = previous
    ? [
        ...new Map(
          [...(previous.unsettledChanges ?? []), ...(previous.pendingChanges ?? [])].map(
            (change) => [change.code, change],
          ),
        ).values(),
      ]
    : [];
  const carriedChanges = previous
    ? [...(previous.unmeasuredChanges ?? []), ...unsettledChanges]
    : [];
  const changes = previous
    ? [
        ...(previous.unmeasuredChanges?.filter(
          (change) => !declaredRewrite || change.code !== "historyRewrite",
        ) ?? []),
        ...(previous.pendingChanges?.filter(
          (change) => change.code === "aggregateToolResultTruncation",
        ) ?? []),
        ...immediate,
      ]
    : [];
  for (const code of previous?.declaredRewrites ?? []) {
    changes.push({ code, detail: `${code} changed provider history` });
  }
  const restarted = immediate.some(
    ({ code }) => code === "model" || code === "transport" || code === "cacheRetention",
  );
  const divergence = previous
    ? previous.history.findIndex((message, index) => message !== history[index])
    : -1;
  const violation =
    previous && divergence >= 0 && !restarted && !declaredRewrite
      ? findHistoryRewrite(previous, history, divergence)
      : undefined;
  if (violation) {
    changes.push(violation);
  }
  const pendingChanges = [...new Map(changes.map((change) => [change.code, change])).values()];
  const declaredOnly = (
    codes: readonly string[],
    declaredNow: boolean | undefined,
    carriedDeclared: boolean | undefined,
  ): boolean => {
    const immediateChange = immediate.some((change) => codes.includes(change.code));
    const carriedChange = carriedChanges.some((change) => codes.includes(change.code));
    if (immediateChange) {
      return Boolean(declaredNow) && (!carriedChange || Boolean(carriedDeclared));
    }
    return carriedChange && Boolean(carriedDeclared);
  };
  const declaredToolsChange = declaredOnly(
    ["tools"],
    previous?.toolPinChanged,
    previous?.declaredToolsChange,
  );
  const declaredSystemPromptChange = declaredOnly(
    ["systemPrompt", "systemPromptSuffix"],
    previous?.systemPromptRebuilt,
    previous?.declaredSystemPromptChange,
  );
  const prefixUnchanged =
    previous !== undefined &&
    divergence < 0 &&
    immediate.length === 0 &&
    !previous.declaredRewrites?.has("compaction");
  const tracker: PromptCacheTracker = {
    sessionId: params.sessionId,
    minimumAnchorIndex: prefixUnchanged ? previous.minimumAnchorIndex : history.length,
    sessionKey: params.sessionKey?.trim(),
    history,
    historyBytes,
    snapshot,
    lastCacheRead: previous?.lastCacheRead ?? null,
    lastCacheWrite: previous?.lastCacheWrite ?? 0,
    lastReusable: previous?.lastReusable ?? null,
    lastCacheReadSnapshot: previous?.lastCacheReadSnapshot,
    lastProviderPrompt: previous?.lastProviderPrompt,
    requestedAt,
    lastMeasuredRequestedAt: previous?.lastMeasuredRequestedAt,
    declaredToolsChange,
    declaredSystemPromptChange,
    pendingChanges: pendingChanges.length > 0 ? pendingChanges : null,
    unsettledChanges: unsettledChanges.length > 0 ? unsettledChanges : null,
  };
  trackers.delete(key);
  trackers.set(key, tracker);
  retainedHistoryBytes += historyBytes - (previous?.historyBytes ?? 0);
  for (const [oldestKey, oldest] of trackers) {
    if (trackers.size <= MAX_TRACKERS && retainedHistoryBytes <= MAX_HISTORY_BYTES) {
      break;
    }
    trackers.delete(oldestKey);
    retainedHistoryBytes -= oldest.historyBytes;
  }
  const prefixChanges = restarted
    ? []
    : immediate.filter(({ code }) =>
        code === "tools"
          ? !previous?.toolPinChanged
          : (code === "systemPrompt" || code === "systemPromptSuffix") &&
            !previous?.systemPromptRebuilt,
      );
  if (process.env.OPENCLAW_PROMPT_CACHE_ASSERT === "1" && (violation || prefixChanges.length)) {
    const detail = [violation, ...prefixChanges]
      .filter((change) => change !== undefined)
      .map((change) => `${change.code}(${change.detail})`)
      .join(", ");
    throw new Error(`[prompt-cache] prefix changed within session: ${detail} ${params.turn ?? ""}`);
  }
  const warningSession = params.sessionKey?.trim() || params.sessionId;
  if (violation) {
    if (!historyRewriteWarnings.check(warningSession)) {
      log.warn(`[prompt-cache] ${violation.detail} sessionKey=${params.sessionKey ?? key}`);
    }
  }
  for (const change of prefixChanges) {
    if (!prefixChangeWarnings.check(`${warningSession}\0${change.code}`)) {
      log.warn(
        `[prompt-cache] prefix changed within session outside a rebuild point: ${change.code}(${change.detail}) sessionKey=${params.sessionKey ?? key}`,
      );
    }
  }
  return {
    snapshot,
    prefixUnchanged,
    minimumAnchorIndex: tracker.minimumAnchorIndex,
    changes: tracker.pendingChanges,
    previousCacheRead: previous?.lastCacheRead ?? null,
    previousCacheWrite: previous?.lastCacheWrite,
    requestGapMs: previous ? Math.max(0, requestedAt - previous.requestedAt) : undefined,
    baselineGapMs:
      previous?.lastMeasuredRequestedAt !== undefined &&
      previous.snapshot !== previous.lastCacheReadSnapshot
        ? Math.max(0, requestedAt - previous.lastMeasuredRequestedAt)
        : undefined,
  };
}

function markSessionTrackers(
  params: PromptCacheIdentity,
  mark: (tracker: PromptCacheTracker) => void,
): void {
  for (const tracker of trackers.values()) {
    if (
      tracker.sessionId === params.sessionId &&
      tracker.sessionKey === params.sessionKey?.trim()
    ) {
      mark(tracker);
    }
  }
}

export function declarePromptHistoryRewrite(
  params: PromptCacheIdentity & { reason: PromptHistoryRewriteReason },
): void {
  markSessionTrackers(params, (tracker) => {
    (tracker.declaredRewrites ??= new Set()).add(params.reason);
  });
}

export function declarePromptToolPin(params: PromptCacheIdentity): void {
  markSessionTrackers(params, (tracker) => {
    tracker.toolPinChanged = true;
  });
}

export function declarePromptSystemPromptRebuild(params: PromptCacheIdentity): void {
  markSessionTrackers(params, (tracker) => {
    tracker.systemPromptRebuilt = true;
  });
}

export function recordAggregateTruncation(params: PromptCacheIdentity): void {
  const tracker = trackers.get(buildTrackerKey(params));
  const changes = tracker?.pendingChanges ?? [];
  if (!tracker || changes.some((change) => change.code === "aggregateToolResultTruncation")) {
    return;
  }
  changes.push({
    code: "aggregateToolResultTruncation",
    detail: "aggregate tool-result truncation changed provider prompt",
  });
  tracker.pendingChanges = changes;
}

function describeDropFacts(
  changes: PromptCacheChange[] | null,
  previous: PromptCacheSnapshot | undefined,
  next: PromptCacheSnapshot,
): PromptCacheChange[] | null {
  if (!previous || !changes) {
    return changes;
  }
  return changes.map((change) => {
    const facts: string[] = [];
    if (change.code === "systemPromptSuffix") {
      const beforeSource = promptFactSources.get(previous);
      const afterSource = promptFactSources.get(next);
      if (beforeSource === undefined || afterSource === undefined) {
        return { ...change, detail: `${change.detail}; facts: unavailable (source size bound)` };
      }
      facts.push(...describePromptCacheSectionChanges(beforeSource, afterSource));
    } else if (change.code === "tools") {
      for (const [index, tool] of next.tools.entries()) {
        const prior = previous.tools.find((candidate) => candidate.name === tool.name);
        if (!prior || prior.descriptionDigest === tool.descriptionDigest) {
          continue;
        }
        const before =
          prior.descriptionDigest === undefined
            ? ""
            : toolFactSources.get(previous.tools)?.get(prior);
        const after =
          tool.descriptionDigest === undefined ? "" : toolFactSources.get(next.tools)?.get(tool);
        const label = tool.name === "computer" ? "computer" : `tool[${index + 1}]`;
        facts.push(
          ...(before === undefined || after === undefined
            ? ["unavailable (source size bound)"]
            : describePromptCacheFactChanges(
                before,
                after,
                tool.name === "computer" ? "computer" : "description",
              )
          ).map((fact) => `${label}.description.${fact} changed`),
        );
        if (facts.length > MAX_NAMED_SECTION_CHANGES) {
          break;
        }
      }
    }
    return facts.length
      ? {
          ...change,
          detail: `${change.detail}; facts: ${facts.slice(0, MAX_NAMED_SECTION_CHANGES).join(", ")}${facts.length > MAX_NAMED_SECTION_CHANGES ? ", remaining" : ""}`,
        }
      : change;
  });
}

function markDeclaredDropChanges(
  changes: PromptCacheChange[] | null,
  declaredToolsChange: boolean | undefined,
  declaredSystemPromptChange: boolean | undefined,
): PromptCacheChange[] | null {
  if (!changes || (!declaredToolsChange && !declaredSystemPromptChange)) {
    return changes;
  }
  return changes.map((change) => {
    const mark =
      change.code === "tools" && declaredToolsChange
        ? " (declared repin)"
        : (change.code === "systemPrompt" || change.code === "systemPromptSuffix") &&
            declaredSystemPromptChange
          ? " (declared rebuild)"
          : "";
    return mark ? { ...change, detail: `${change.detail}${mark}` } : change;
  });
}

export function completePromptCacheObservation(
  params: PromptCacheIdentity & {
    usage?: NormalizedUsage;
    providerPrompt?: ProviderPromptState["lastAttempt"];
  },
) {
  const key = buildTrackerKey(params);
  const tracker = trackers.get(key);
  if (!tracker) {
    return null;
  }
  tracker.requestCacheKeyPresent = params.providerPrompt?.wire?.cacheKeyPresent;
  const changes = tracker.pendingChanges;
  tracker.pendingChanges = null;

  const cacheRead = params.usage?.cacheRead;
  if (
    params.usage?.cacheTelemetry?.state === "unavailable" ||
    cacheRead === undefined ||
    ((params.usage?.input ?? 0) + cacheRead + (params.usage?.cacheWrite ?? 0) === 0 &&
      !(
        params.usage?.contextUsage?.state === "available" &&
        params.usage.contextUsage.promptTokens > 0
      ))
  ) {
    tracker.unmeasuredChanges = changes;
    return null;
  }
  tracker.unmeasuredChanges = null;
  tracker.unsettledChanges = null;
  const previousCacheRead = tracker.lastCacheRead;
  const previousReusable = tracker.lastReusable;
  const previousSnapshot = tracker.lastCacheReadSnapshot;
  const previousProviderPrompt = tracker.lastProviderPrompt;
  tracker.lastCacheRead = cacheRead;
  tracker.lastCacheWrite = params.usage?.cacheWrite ?? 0;
  const contextUsage = params.usage?.contextUsage;
  const reusable = cacheRead + tracker.lastCacheWrite;
  tracker.lastReusable =
    (contextUsage?.state === "unavailable" &&
      params.usage?.cacheTelemetry?.state !== "available") ||
    (contextUsage?.state === "available" &&
      contextUsage.promptTokens < (params.usage?.input ?? 0) + reusable)
      ? null
      : reusable;
  tracker.lastCacheReadSnapshot = tracker.snapshot;
  tracker.lastProviderPrompt = params.providerPrompt;
  tracker.lastMeasuredRequestedAt = tracker.requestedAt;
  const declaredToolsChange = tracker.declaredToolsChange;
  const declaredSystemPromptChange = tracker.declaredSystemPromptChange;
  tracker.declaredToolsChange = undefined;
  tracker.declaredSystemPromptChange = undefined;

  if (previousReusable == null || previousReusable <= 0) {
    return null;
  }

  const tokenDrop = previousReusable - cacheRead;
  const hasMeaningfulDrop =
    cacheRead < previousReusable * MAX_STABLE_CACHE_READ_RATIO &&
    tokenDrop >= MIN_CACHE_BREAK_TOKEN_DROP;
  const completeMiss =
    cacheRead === 0 &&
    previousSnapshot !== undefined &&
    diffSnapshots(previousSnapshot, tracker.snapshot) === null;
  return hasMeaningfulDrop || completeMiss
    ? {
        previousCacheRead,
        previousReusable,
        cacheRead,
        changes: markDeclaredDropChanges(
          describeDropFacts(changes, previousSnapshot, tracker.snapshot),
          declaredToolsChange,
          declaredSystemPromptChange,
        ),
        ...(previousProviderPrompt?.wire || params.providerPrompt?.wire
          ? {
              requests: {
                previous: previousProviderPrompt?.wire,
                current: params.providerPrompt?.wire,
              },
            }
          : {}),
        ...(params.providerPrompt
          ? {
              providerPrefix: describeProviderPrefix(previousProviderPrompt, params.providerPrompt),
            }
          : {}),
      }
    : null;
}
