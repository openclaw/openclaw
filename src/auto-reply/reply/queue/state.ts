import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { findModelInCatalog } from "../../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../../agents/model-catalog.types.js";
import type { ModelFallbackRouteResolution } from "../../../agents/model-fallback.types.js";
import {
  resolveConfiguredThinkingDefault,
  resolveThinkingSelection,
} from "../../../agents/model-thinking-default.js";
import type { ChatAbortDiagnosticReason } from "../../../agents/run-termination.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { normalizeAgentId } from "../../../routing/session-key.js";
import {
  getSessionControllerMailbox,
  getExistingSessionControllerMailbox,
  sessionControllerMailboxes,
  clearSessionControllerMailbox,
  type SessionControllerMailbox,
} from "../../../sessions/session-controller.mailbox.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../../sessions/session-controller.target.js";
import type { PendingGroupHistoryEdit } from "../../get-reply-options.types.js";
import { normalizeThinkLevel } from "../../thinking.js";
import { attachPendingGroupHistory } from "./ambient-context.js";
import { completeFollowupRunLifecycle } from "./lifecycle.js";
import {
  isFollowupRunAborted,
  type FollowupRun,
  type InternalFollowupRun,
  type QueueDropPolicy,
  type QueueSettings,
} from "./types.js";

export const DEFAULT_QUEUE_DEBOUNCE_MS = 500;
export const DEFAULT_QUEUE_CAP = 20;
export const DEFAULT_QUEUE_DROP: QueueDropPolicy = "summarize";

// Retries and compacted sources retain their input and its original dispatch scope.
export const followupSourceRunners = new WeakMap<
  NonNullable<FollowupRun["controllerInput"]>,
  (run: FollowupRun) => Promise<void>
>();

export function* followupQueueSources(
  queue: Pick<SessionControllerMailbox, "items" | "summarySources">,
): Generator<FollowupRun> {
  yield* queue.items;
  yield* queue.summarySources;
}

export function updateQueuedGroupHistory(
  owner: symbol,
  key: string,
  edit: PendingGroupHistoryEdit,
): boolean {
  let matched = false;
  for (const queue of sessionControllerMailboxes()) {
    for (const source of followupQueueSources(queue)) {
      const run: InternalFollowupRun = source;
      const history = run.pendingGroupHistory;
      const input = run.controllerInput;
      if (
        !history ||
        history.owner !== owner ||
        history.key !== key ||
        input?.retirementRequested ||
        input?.custody.adopted ||
        input?.custody.completed ||
        input?.claim?.custody.adopted ||
        input?.claim?.custody.completed ||
        isFollowupRunAborted(run)
      ) {
        continue;
      }
      let changed = false;
      for (const row of [...history.own, ...history.carried]) {
        changed = row.edit?.(edit) || changed;
      }
      if (changed) {
        attachPendingGroupHistory(run);
        matched = true;
      }
    }
  }
  return matched;
}

export function getExistingFollowupQueue(
  key: string,
  target?: SessionTarget,
): SessionControllerMailbox | undefined {
  const cleaned = key.trim();
  if (!cleaned) {
    return undefined;
  }
  const mailbox = getExistingSessionControllerMailbox(cleaned, target);
  return mailbox && (mailbox.entries.length || mailbox.claim || mailbox.droppedCount)
    ? mailbox
    : undefined;
}

export function hasPendingFollowupQueueWork(
  keys: Iterable<string | undefined>,
  scope?: Pick<SessionTarget, "storeScope" | "agentId">,
): boolean {
  const seen = new Set<string>();
  for (const key of keys) {
    const cleaned = normalizeOptionalString(key);
    if (!cleaned || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    // Keep candidates separate: an alias union can hide multiple queued owners.
    const queue = getExistingFollowupQueue(
      cleaned,
      scope
        ? captureSessionTarget({
            storeScope: scope.storeScope,
            sessionKey: cleaned,
            agentId: scope.agentId,
          })
        : undefined,
    );
    if (queue && (queue.items.length > 0 || queue.inFlight.size > 0 || queue.droppedCount > 0)) {
      return true;
    }
  }
  return false;
}

export function getFollowupQueue(
  key: string,
  settings: QueueSettings,
  target?: SessionTarget,
): SessionControllerMailbox {
  const mailbox = getSessionControllerMailbox(key, target);
  mailbox.mode = settings.mode;
  mailbox.debounceMs =
    typeof settings.debounceMs === "number" ? Math.max(0, settings.debounceMs) : mailbox.debounceMs;
  mailbox.cap =
    typeof settings.cap === "number" && settings.cap > 0 ? Math.floor(settings.cap) : mailbox.cap;
  mailbox.dropPolicy = settings.dropPolicy ?? mailbox.dropPolicy;
  return mailbox;
}

/** @internal Exposed for unit tests only. */
export function clearFollowupQueue(
  key: string,
  cause: ChatAbortDiagnosticReason,
  captured?: SessionControllerMailbox,
): number {
  const queue = captured ?? getExistingSessionControllerMailbox(key.trim());
  return queue ? clearSessionControllerMailbox(queue, completeFollowupRunLifecycle, cause) : 0;
}

export function clearRemovedQueuedAuthProfiles(params: {
  removedByAgent: ReadonlyMap<string, ReadonlySet<string>>;
  rewriteConfig: (cfg: OpenClawConfig) => OpenClawConfig;
}): void {
  const clearRun = (run: FollowupRun["run"]) => {
    const removed = params.removedByAgent.get(normalizeAgentId(run.agentId));
    if (!removed?.size) {
      return;
    }
    // Pending work retains config as well as a selected account. Clear both sources
    // so a later model switch cannot restore the deleted account from its snapshot.
    run.config = params.rewriteConfig(run.config);
    if (run.authProfileId && removed.has(run.authProfileId)) {
      delete run.authProfileId;
      delete run.authProfileIdSource;
    }
    const probe = run.autoFallbackPrimaryProbe;
    if (probe?.fallbackAuthProfileId && removed.has(probe.fallbackAuthProfileId)) {
      delete probe.fallbackAuthProfileId;
      delete probe.fallbackAuthProfileIdSource;
    }
  };
  for (const queue of sessionControllerMailboxes()) {
    if (queue.lastRun) {
      clearRun(queue.lastRun);
    }
    for (const item of followupQueueSources(queue)) {
      clearRun(item.run);
    }
  }
}

export function refreshQueuedFollowupSession(params: {
  key: string;
  previousSessionId?: string;
  nextSessionId?: string;
  nextSessionFile?: string;
  nextProvider?: string;
  nextModel?: string;
  nextRouteResolution?: ModelFallbackRouteResolution;
  nextModelOverrideSource?: "auto" | "user";
  nextAuthProfileId?: string;
  nextAuthProfileIdSource?: "auto" | "user";
  nextCyberAccessProgram?: FollowupRun["run"]["cyberAccessProgram"] | null;
  nextThinking?: {
    level?: string;
    catalog?: ModelCatalogEntry[];
    agentRuntime?: string | null;
  };
}): void {
  const queue = getExistingFollowupQueue(params.key);
  if (!queue) {
    return;
  }
  const shouldRewriteSession =
    Boolean(params.previousSessionId) &&
    Boolean(params.nextSessionId) &&
    params.previousSessionId !== params.nextSessionId;
  const hasNextModelRoute = params.nextProvider !== undefined || params.nextModel !== undefined;
  const shouldRewriteModelSelection =
    hasNextModelRoute || Object.hasOwn(params, "nextModelOverrideSource");
  const shouldRewriteSelection =
    shouldRewriteModelSelection ||
    Object.hasOwn(params, "nextAuthProfileId") ||
    Object.hasOwn(params, "nextAuthProfileIdSource") ||
    params.nextCyberAccessProgram !== undefined ||
    params.nextThinking !== undefined;
  if (!shouldRewriteSession && !shouldRewriteSelection) {
    return;
  }

  const rewriteRun = (run: InternalFollowupRun["run"]) => {
    if (shouldRewriteSession && run.sessionId === params.previousSessionId) {
      run.sessionId = params.nextSessionId!;
      const nextSessionFile = normalizeOptionalString(params.nextSessionFile);
      if (nextSessionFile) {
        run.sessionFile = nextSessionFile;
      }
    }
    if (shouldRewriteSelection) {
      if (params.nextProvider !== undefined) {
        run.provider = params.nextProvider;
      }
      if (params.nextModel !== undefined) {
        run.model = params.nextModel;
      }
      if (hasNextModelRoute) {
        run.requestedRouteResolution = params.nextRouteResolution ?? "raw";
      }
      if (shouldRewriteModelSelection) {
        delete run.hasAutoFallbackProvenance;
        delete run.autoFallbackPrimaryProbe;
      }
      if (Object.hasOwn(params, "nextModelOverrideSource")) {
        run.hasSessionModelOverride =
          params.nextModelOverrideSource !== undefined && Boolean(run.provider || run.model);
        run.modelOverrideSource = params.nextModelOverrideSource;
        const scheduledAutomation = run.scheduledAutomation;
        if (scheduledAutomation?.modelFallbackPolicy) {
          // Queued scheduled work now runs the retargeted session selection, not the admitted one.
          run.scheduledAutomation = {
            ...scheduledAutomation,
            modelFallbackPolicy: {
              ...scheduledAutomation.modelFallbackPolicy,
              sessionModelOverrideSource: run.hasSessionModelOverride
                ? params.nextModelOverrideSource
                : undefined,
            },
          };
        }
      }
      if (Object.hasOwn(params, "nextAuthProfileId")) {
        run.authProfileId = normalizeOptionalString(params.nextAuthProfileId);
      }
      if (Object.hasOwn(params, "nextAuthProfileIdSource")) {
        run.authProfileIdSource = run.authProfileId ? params.nextAuthProfileIdSource : undefined;
      }
      if (params.nextCyberAccessProgram !== undefined) {
        run.cyberAccessProgram = params.nextCyberAccessProgram ?? undefined;
      }
      const prepared = run.preparedModelProfile;
      const profileContext = prepared?.modelProfile.resolved.context;
      const nextRuntime = params.nextThinking?.agentRuntime;
      const nextThinkingModel =
        prepared && params.nextThinking
          ? findModelInCatalog(params.nextThinking.catalog ?? [], run.provider, run.model)
          : undefined;
      if (
        profileContext &&
        (profileContext.providerId !== run.provider ||
          profileContext.canonicalModelId !== run.model ||
          (nextRuntime !== undefined &&
            profileContext.runtime !== (nextRuntime === "openclaw" ? "embedded" : nextRuntime)) ||
          (params.nextThinking &&
            (profileContext.wireModelId !== nextThinkingModel?.id ||
              prepared?.catalogCanonicalModelId !==
                readStringValue(nextThinkingModel?.params?.canonicalModelId))))
      ) {
        // The writer updates queued facts, not the provider generation. Rebuild
        // under the actual candidate owner instead of retaining stale callbacks.
        delete run.preparedModelProfile;
      }
      if (params.nextThinking) {
        run.thinkingCatalog = params.nextThinking.catalog;
        const explicitLevel =
          run.thinkLevelOverride === "default"
            ? undefined
            : (run.thinkLevelOverride ?? normalizeThinkLevel(params.nextThinking.level));
        run.thinkingExplicit =
          explicitLevel !== undefined ||
          resolveConfiguredThinkingDefault({
            cfg: run.config,
            agentId: run.agentId,
            provider: run.provider,
            model: run.model,
          }) !== undefined;
        // The first admitted candidate resolves an implicit default under its provider policy.
        run.thinkLevel = run.thinkingExplicit
          ? resolveThinkingSelection({
              cfg: run.config,
              agentId: run.agentId,
              provider: run.provider,
              model: run.model,
              catalog: params.nextThinking.catalog,
              agentRuntime: params.nextThinking.agentRuntime,
              level: explicitLevel,
            }).requestedLevel
          : undefined;
      }
    }
  };

  if (queue.lastRun) {
    rewriteRun(queue.lastRun);
  }
  for (const item of followupQueueSources(queue)) {
    rewriteRun(item.run);
  }
}
