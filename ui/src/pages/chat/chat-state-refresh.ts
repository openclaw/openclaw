import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelCatalogResult } from "../../api/types.ts";
import type { ChatMetadataRefresh } from "../../lib/chat/chat-metadata-cache.ts";
import {
  peekChatMetadata,
  beginChatMetadataPublication,
  subscribeChatMetadata,
  loadChatMetadataRefresh,
  retireChatMetadataRefresh,
} from "../../lib/chat/chat-metadata-store.ts";
import {
  observeChatTraffic,
  prioritizeChatWork,
  scheduleChatOptionalRead,
  waitForChatCriticalWork,
  whenChatTrafficIdle,
} from "../../lib/chat/chat-read-scheduling.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { loadModelAuthStatus } from "../../lib/model-auth.ts";
import {
  hasUnrestrictedModelCatalogSnapshot,
  startDeferredModelCatalogSnapshot,
} from "../../lib/model-catalog-cache.ts";
import {
  loadModelCatalog,
  peekModelCatalog,
  resolveModelCatalogState,
} from "../../lib/model-catalog-store.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { reconcileSessionHistory } from "../../lib/sessions/reconcile.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiConversationIdentity,
  parseAgentSessionKey,
  createUiSessionRowMatcher,
} from "../../lib/sessions/session-key.ts";
import { isPersistedSessionRow } from "../../lib/sessions/session-row-reconcile.ts";
import { refreshChatAvatar, resolveAgentIdForSession } from "./chat-avatar.ts";
import { cacheChatComposerSnapshot } from "./chat-composer-snapshot.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import type { ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { flushChatQueueAfterIdleSessionReconciliation } from "./chat-queue-reconnect.ts";
import { flushChatQueueForEvent } from "./chat-send-actions.ts";
import { setSelectedChatSessionArchived } from "./chat-session-archive.ts";
import { applyChatMetadataCommands } from "./chat-session-commands.ts";
import {
  refreshCurrentChatSessionList,
  retireChatModelSelectionOwnership,
} from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import {
  reconcileChatRunFromCurrentSessionRow,
  reconcileChatRunFromSessionRow,
} from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";

type ChatRefreshOptions = {
  deferBranches?: boolean;
  historyLoad?: Promise<ObservedChatHistoryResult | undefined>;
  scheduleScroll?: boolean;
  awaitHistory?: boolean;
  startup?: boolean;
  resumeOutboxes?: () => Promise<void>;
};

type ChatMetadataBinding = {
  client: GatewayBrowserClient;
  sessions: ChatPageHost["sessions"];
  scope: { agentId?: string; sessionKey: string };
  version: number;
  sessionFactsInvalidated: boolean;
  catalogResult?: ModelCatalogResult;
  // Only a reply received by this pane binding can suppress the informational hint.
  requiredWorkerInferenceProfileId?: string;
  sessionRefreshPending?: boolean;
  sessionFactsRetryPending?: boolean;
  sessionFactsRequest?: { version: number; promise: Promise<void> };
  refreshPending?: { refresh: ChatMetadataRefresh; promise: Promise<void> };
  catalogRequest?: { controller: AbortController; promise: Promise<boolean> };
  isCurrent: () => boolean;
  unsubscribe: () => void;
};
const metadataBindings = new WeakMap<ChatPageHost, ChatMetadataBinding>();

export function readChatRequiredWorkerInferenceProfileId(host: ChatPageHost): string | undefined {
  const binding = metadataBindings.get(host);
  return binding?.isCurrent() ? binding.requiredWorkerInferenceProfileId : undefined;
}

export function retireChatMetadataRequests(
  host: ChatPageHost,
  options?: { keepPresentation?: boolean },
): void {
  metadataBindings.get(host)?.catalogRequest?.controller.abort();
  metadataBindings.get(host)?.unsubscribe();
  metadataBindings.delete(host);
  if (!options?.keepPresentation) {
    applyChatModelCatalog(host);
    host.chatModelCatalogInitialized = false;
  }
  host.chatModelsLoading = false;
}

function scheduleChatMetadataRefresh(callback: () => void) {
  const requestIdleCallback =
    typeof globalThis.requestIdleCallback === "function" ? globalThis.requestIdleCallback : null;
  if (requestIdleCallback) {
    requestIdleCallback(callback, { timeout: 750 });
    return;
  }
  globalThis.setTimeout(callback, 50);
}

export function applySelectedChatAgent(
  host: ChatPageHost | null | undefined,
  selectedAgentId: string | null,
): void {
  if (
    !host ||
    !isUiSelectedGlobalSessionKey(host, host.sessionKey) ||
    parseAgentSessionKey(host.sessionKey)?.agentId ||
    (host.assistantAgentId ?? null) === selectedAgentId
  ) {
    return;
  }
  applyChatAgentOwnerTransition(host, selectedAgentId);
  void refreshCurrentChatSessionList(host);
}

export function applyChatAgentOwnerTransition(
  host: ChatPageHost,
  selectedAgentId: string | null,
): void {
  if ((host.assistantAgentId ?? null) === selectedAgentId) {
    return;
  }
  retireChatModelSelectionOwnership(host);
  host.assistantIdentityRequestVersion += 1;
  host.assistantAgentId = selectedAgentId;
  host.chatSessionApprovalQueue = [];
  host.assistantName = "";
  host.assistantAvatar = null;
  host.assistantAvatarStatus = null;
  host.assistantAvatarReason = null;
  host.chatAvatarUrl = null;
  host.chatAvatarStatus = null;
  host.chatAvatarReason = null;
  host.modelAuthStatusResult = null;
  // Global chats retain their session key across agent selection. Replace agent-owned
  // bindings now so their old fences reject later publications.
  void refreshChatMetadata(host);
  if (host.chatModelPickerOpenSessionKey === host.sessionKey) {
    void refreshChatModelAuthStatus(host);
  }
  void host.loadAssistantIdentity();
}

function bindChatMetadata(host: ChatPageHost): ChatMetadataBinding | undefined {
  const previous = metadataBindings.get(host);
  const client = host.client;
  if (client?.offlineRecoveryRetired) {
    retireChatMetadataRequests(host);
    return undefined;
  }
  if (previous?.isCurrent()) {
    return previous;
  }
  if (previous) {
    retireChatMetadataRequests(host, {
      keepPresentation:
        previous.client === client &&
        previous.sessions === host.sessions &&
        previous.scope.sessionKey === host.sessionKey &&
        previous.scope.agentId === (resolveChatAgentId(host) ?? undefined),
    });
  }
  if (!client || !host.connected) {
    return undefined;
  }
  const scope = { agentId: resolveChatAgentId(host) ?? undefined, sessionKey: host.sessionKey };
  const epoch = host.connectionEpoch;
  const binding: ChatMetadataBinding = {
    client,
    sessions: host.sessions,
    scope,
    version: 0,
    sessionFactsInvalidated: false,
    requiredWorkerInferenceProfileId: undefined,
    isCurrent: () =>
      metadataBindings.get(host) === binding &&
      host.connected &&
      host.client === client &&
      host.sessions === binding.sessions &&
      host.connectionEpoch === epoch &&
      host.sessionKey === scope.sessionKey &&
      (resolveChatAgentId(host) ?? undefined) === scope.agentId,
    unsubscribe: subscribeChatMetadata(
      client,
      scope,
      (update) => {
        if (!binding.isCurrent()) {
          return;
        }
        binding.requiredWorkerInferenceProfileId =
          update.type === "result" ? update.result.requiredWorkerInferenceProfileId : undefined;
        if (update.type === "invalidated" || update.type === "loading") {
          binding.sessionRefreshPending =
            update.type === "invalidated" && update.scope === "session";
          if (update.type === "loading" || update.refreshSessionFacts) {
            binding.version += 1;
            if (binding.sessionFactsRequest) {
              binding.sessionFactsInvalidated = true;
              binding.sessionFactsRetryPending = true;
            }
          }
        }
        if (update.type === "invalidated") {
          if (update.scope === "full") {
            binding.catalogRequest?.controller.abort();
            binding.catalogRequest = undefined;
            host.chatModelsLoading = false;
            if (update.retireCatalog) {
              binding.catalogResult = undefined;
              applyChatModelCatalog(host);
              host.chatModelCatalogRetired = true;
            }
            applyCachedChatModelCatalog(host, binding);
          }
          binding.sessionFactsInvalidated ||= update.refreshSessionFacts;
          if (update.scope === "session" && binding.catalogRequest) {
            // The foreground picker already owns replacement of its retired catalog read.
            return;
          }
          // Connection publications can invalidate the catalog before pane startup
          // has registered its history reconciliation on this same turn.
          queueMicrotask(() => {
            if (binding.isCurrent()) {
              void refreshChatMetadata(host);
            }
          });
          return;
        }
        if (update.type !== "loading") {
          if (update.type === "result") {
            applyChatMetadataCommands(host, update.result);
          }
          if (binding.sessionFactsRetryPending) {
            binding.sessionFactsRetryPending = false;
            applyChatModelCatalogSnapshot(host);
          }
        }
      },
      () => binding.isCurrent() && host.chatMetadataIsPresented?.() !== false,
    ),
  };
  projectChatFields(binding, ["requiredWorkerInferenceProfileId"]);
  const stopObserving = observeChatTraffic(
    client,
    () =>
      binding.isCurrent() && Boolean(host.chatSending || host.chatRunId || host.chatStream != null),
  );
  const unsubscribe = binding.unsubscribe;
  binding.unsubscribe = () => {
    stopObserving();
    unsubscribe();
  };
  metadataBindings.set(host, binding);
  host.chatModelCatalogInitialized ||= hasUnrestrictedModelCatalogSnapshot(client);
  const cached = peekChatMetadata(client, scope);
  if (cached) {
    applyChatMetadataCommands(host, cached);
  }
  return binding;
}

export async function refreshChatMetadata(
  host: ChatPageHost,
  options?: { startup?: boolean; revalidateMetadata?: () => boolean },
): Promise<void> {
  const binding = bindChatMetadata(host);
  if (!binding) {
    return;
  }
  if (host.chatMetadataIsPresented?.() === false) {
    return;
  }
  applyCachedChatModelCatalog(host, binding);
  if (host.chatCatalogsOnDemand) {
    if (binding.sessionFactsInvalidated) {
      await refreshChatSessionFacts(host, binding);
    }
    return;
  }
  return scheduleChatOptionalRead(binding.client, async () => {
    if (binding.isCurrent() && host.chatMetadataIsPresented?.() !== false) {
      await readChatMetadata(host, binding, options);
    }
  });
}

async function readChatMetadata(
  host: ChatPageHost,
  binding: ChatMetadataBinding,
  options?: { startup?: boolean; revalidateMetadata?: () => boolean },
) {
  const refresh = loadChatMetadataRefresh(binding.client, binding.scope, {
    kind: options?.revalidateMetadata ? "metadata" : options?.startup ? "startup" : undefined,
    revalidateMetadata: options?.revalidateMetadata,
    beforeCatalog:
      options?.startup && host.scheduleChatStartupMetadata
        ? () => new Promise<void>((resolve) => scheduleChatMetadataRefresh(resolve))
        : undefined,
  });
  const freshCatalog = applyChatModelCatalogSnapshot(host);
  if (binding.refreshPending?.refresh === refresh) {
    return binding.refreshPending.promise;
  }
  // Presentation changes owners; the model cache still owns the direct transport.
  binding.catalogRequest = undefined;
  host.chatModelsLoading =
    !freshCatalog &&
    (Boolean(host.chatModelCatalogError) ||
      host.chatModelsLoading ||
      host.chatModelCatalog.length === 0);
  host.chatModelCatalogError = null;
  const ownsRefresh = () =>
    binding.isCurrent() && refresh.isCurrent() && binding.refreshPending?.refresh === refresh;
  const catalog = refresh.catalog
    .then(
      async (result) => {
        if (!result || !binding.isCurrent() || binding.refreshPending?.refresh !== refresh) {
          return;
        }
        // The receipt signals completion; the model owner supplies current or stale display data.
        applyCachedChatModelCatalog(host, binding);
        if (!ownsRefresh()) {
          return;
        }
        host.chatModelsLoading = false;
        if (binding.sessionFactsInvalidated && host.chatMetadataIsPresented?.() !== false) {
          await refreshChatSessionFacts(host, binding);
        }
      },
      (error: unknown) => {
        if (ownsRefresh() && !applyChatModelCatalogSnapshot(host) && ownsRefresh()) {
          host.chatModelCatalogError = formatUiError(error);
          host.chatModelsLoading = false;
        }
      },
    )
    .finally(() => {
      if (binding.isCurrent() && binding.refreshPending?.refresh === refresh) {
        host.chatModelsLoading = false;
      }
    });
  const promise = Promise.allSettled([refresh.completed, catalog]).then(() => {
    if (binding.refreshPending?.refresh === refresh) {
      binding.refreshPending = undefined;
    }
  });
  binding.refreshPending = { refresh, promise };
  return promise;
}

function refreshChatSessionFacts(host: ChatPageHost, binding: ChatMetadataBinding): Promise<void> {
  binding.sessionFactsRetryPending = false;
  // The presented conversation observes its own row. Model-catalog invalidations
  // must not start an explicit fresh descriptor for every session event.
  if (host.chatCatalogsOnDemand) {
    binding.sessionFactsInvalidated = false;
    return Promise.resolve();
  }
  const version = binding.version;
  if (binding.sessionFactsRequest?.version === version) {
    return binding.sessionFactsRequest.promise;
  }
  const agentId = binding.scope.agentId;
  if (!agentId || !binding.isCurrent()) {
    return Promise.resolve();
  }
  // A catalog changes descriptor facts, not roster membership. The row owner
  // projects the accepted read into held windows without issuing new list queries.
  const observation = binding.sessions.observeRow(
    { key: binding.scope.sessionKey, agentId },
    () => {},
  );
  const reconcile = observation.captureReconcile();
  binding.sessionFactsInvalidated = false;
  const promise = binding.sessions
    .describe({ key: binding.scope.sessionKey, agentId }, { client: binding.client, refresh: true })
    .then((result) => {
      if (!binding.isCurrent() || binding.version !== version) {
        return;
      }
      const outcome = reconcile(result.session ?? undefined);
      if (!binding.isCurrent() || binding.version !== version) {
        return;
      }
      if (outcome.status === "current" && host.sessionsResult) {
        host.sessionsResult = {
          ...host.sessionsResult,
          sessions: binding.sessions.projectRows(host.sessionsResult.sessions),
        };
        applyCachedChatModelCatalog(host, binding);
      }
    })
    .catch(() => {
      if (binding.isCurrent() && binding.version === version) {
        binding.sessionFactsInvalidated = true;
        binding.sessionFactsRequest = undefined;
      }
    })
    .finally(() => {
      observation.dispose();
      if (binding.sessionFactsRequest?.promise === promise) {
        binding.sessionFactsRequest = undefined;
      }
    });
  binding.sessionFactsRequest = { version, promise };
  return promise;
}

export async function refreshChatModelAuthStatus(host: ChatPageHost, runId?: string) {
  if (!host.client || !host.connected) {
    return;
  }
  const client = host.client;
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const agentId = resolveChatAgentId(host);
  const sessionKey = host.sessionKey;
  const requestVersion = ++host.modelAuthStatusRequestVersion;
  const ownsRequest = () =>
    connectionIsCurrent() &&
    host.modelAuthStatusRequestVersion === requestVersion &&
    host.sessionKey === sessionKey &&
    resolveChatAgentId(host) === agentId;
  try {
    const result = runId
      ? await loadModelAuthStatus(client, { agentId, refreshUsage: true })
      : await scheduleChatOptionalRead(client, async () =>
          ownsRequest() ? loadModelAuthStatus(client, { agentId }) : null,
        );
    if (!result || !ownsRequest()) {
      return;
    }
    host.modelAuthStatusResult = result;
  } catch {
    if (!ownsRequest()) {
      return;
    }
    // Auxiliary post-run failures must not erase the last displayed usage.
    if (!runId) {
      host.modelAuthStatusResult = { ts: 0, providers: [] };
    }
  }
}

async function loadChatModelCatalog(
  host: ChatPageHost,
  binding: ChatMetadataBinding,
): Promise<boolean> {
  if (applyCachedChatModelCatalog(host, binding)) {
    return true;
  }
  if (binding.catalogRequest) {
    return binding.catalogRequest.promise;
  }
  const controller = new AbortController();
  const ownsRequest = () =>
    binding.isCurrent() && binding.catalogRequest?.controller === controller;
  host.chatModelsLoading =
    Boolean(host.chatModelCatalogError) ||
    host.chatModelsLoading ||
    host.chatModelCatalog.length === 0;
  host.chatModelCatalogError = null;
  const promise = loadModelCatalog(binding.client, { ...binding.scope, signal: controller.signal })
    .then(
      (result) => {
        if (!binding.isCurrent()) {
          return false;
        }
        const fresh = peekModelCatalog(binding.client, binding.scope);
        if (fresh || ownsRequest()) {
          applyCachedChatModelCatalog(host, binding);
          return (
            Boolean(fresh) ||
            peekModelCatalog(binding.client, binding.scope, { allowStale: true }) === result
          );
        }
        return false;
      },
      (error: unknown) => {
        if (ownsRequest()) {
          host.chatModelCatalogError = formatUiError(error);
        }
        return false;
      },
    )
    .finally(() => {
      if (ownsRequest()) {
        binding.catalogRequest = undefined;
        host.chatModelsLoading = false;
      }
    });
  binding.catalogRequest = { controller, promise };
  return promise;
}

export function readChatModelCatalogState(host: ChatPageHost) {
  return resolveModelCatalogState(
    {
      models: host.chatModelCatalog,
      refreshFailed: host.chatModelCatalogRefreshFailed,
      pendingProviders: host.chatModelCatalogPendingProviders,
      modelSelectionPolicy: host.chatModelSelectionPolicy,
    },
    {
      connected: host.connected,
      loading: host.chatModelsLoading,
      error: host.chatModelCatalogError,
      retired: host.chatModelCatalogRetired,
      initialized: host.chatModelCatalogInitialized,
    },
  );
}

function applyChatModelCatalog(host: ChatPageHost, result?: ModelCatalogResult) {
  host.chatModelCatalog = result?.models ?? [];
  host.chatModelCatalogInitialized =
    result !== undefined || hasUnrestrictedModelCatalogSnapshot(host.client);
  host.chatModelSelectionPolicy = result?.modelSelectionPolicy;
  host.chatModelCatalogRetired = false;
  host.chatAccountSelection = result?.accountSelection ?? null;
  host.chatModelCatalogError = null;
  host.chatModelCatalogRefreshFailed = result?.refreshFailed;
  host.chatModelCatalogPendingProviders = result?.pendingProviders;
}

function applyCachedChatModelCatalog(host: ChatPageHost, binding: ChatMetadataBinding): boolean {
  const fresh = peekModelCatalog(binding.client, binding.scope);
  const result = fresh ?? peekModelCatalog(binding.client, binding.scope, { allowStale: true });
  if (!result || !binding.isCurrent()) {
    return false;
  }
  if (fresh) {
    binding.catalogRequest?.controller.abort();
    binding.catalogRequest = undefined;
  }
  if (binding.catalogResult === result && !host.chatModelsLoading && !host.chatModelCatalogError) {
    if (fresh) {
      cacheChatComposerSnapshot(host, result);
    }
    return Boolean(fresh);
  }
  binding.catalogResult = result;
  const previousError = host.chatModelCatalogError;
  const previousLoading = host.chatModelsLoading;
  applyChatModelCatalog(host, result);
  if (fresh) {
    cacheChatComposerSnapshot(host, result);
  }
  // A stale display receipt cannot settle this pane's newer failed or pending read.
  if (!fresh) {
    host.chatModelCatalogError = previousError;
  }
  host.chatModelsLoading = !fresh && previousLoading;
  return Boolean(fresh);
}

export function applyChatModelCatalogSnapshot(host: ChatPageHost): boolean {
  const binding = metadataBindings.get(host);
  const fresh = Boolean(binding && applyCachedChatModelCatalog(host, binding));
  if (
    binding &&
    fresh &&
    !binding.sessionRefreshPending &&
    binding.sessionFactsInvalidated &&
    host.chatMetadataIsPresented?.() !== false
  ) {
    void refreshChatSessionFacts(host, binding);
  }
  return fresh;
}

export async function refreshChatModelCatalogOnDemand(host: ChatPageHost): Promise<void> {
  const binding = bindChatMetadata(host);
  if (binding && applyCachedChatModelCatalog(host, binding)) {
    return;
  }
  if (binding) {
    binding.refreshPending = undefined;
    retireChatMetadataRefresh(binding.client, binding.scope);
  }
  if (binding && (await loadChatModelCatalog(host, binding)) && binding.isCurrent()) {
    // Session-owned thinking/context facts must converge with the published model catalog.
    await refreshChatSessionFacts(host, binding);
  }
}

export function releaseChatStartupModelCatalog(host: ChatPageHost): void {
  const { client, hello, sessionKey } = host;
  if (host.chatCatalogsOnDemand || !client?.defersModelCatalog || !client.recoveryScopeReady) {
    return;
  }
  const isCurrent = captureChatConnectionOwner(host);
  const agentId = resolveAgentIdForSession(host);
  void waitForChatCriticalWork(client).then(() =>
    whenChatTrafficIdle(client, () => {
      if (
        isCurrent() &&
        host.hello === hello &&
        host.sessionKey === sessionKey &&
        resolveAgentIdForSession(host) === agentId
      ) {
        startDeferredModelCatalogSnapshot(
          client,
          resolveUiConversationIdentity(host, sessionKey, agentId),
        );
      }
    }),
  );
}

export async function refreshPageChat(host: ChatPageHost, opts?: ChatRefreshOptions) {
  const binding = opts?.startup ? bindChatMetadata(host) : undefined;
  const publication = binding
    ? beginChatMetadataPublication(binding.client, binding.scope)
    : undefined;
  const refreshOptions = { ...opts };
  if (binding) {
    applyCachedChatModelCatalog(host, binding);
  }
  const client = host.client;
  const refreshedSessions = host.sessions;
  const refreshConnectionIsCurrent = captureChatConnectionOwner(host);
  const refreshedSessionKey = host.sessionKey;
  const refreshedAgentId = resolveAgentIdForSession(host);
  const ownsRefresh = () =>
    refreshConnectionIsCurrent() &&
    host.sessions === refreshedSessions &&
    host.sessionKey === refreshedSessionKey &&
    resolveAgentIdForSession(host) === refreshedAgentId;
  const previousSessionsResult = host.sessionsResult;
  // Register before history publishes its loading state: that publication can
  // synchronously release the shell's foreground bootstrap gate.
  const { promise: chatFirst, resolve: releaseChatFirst } = Promise.withResolvers<void>();
  if (client) {
    prioritizeChatWork(client, chatFirst, refreshOptions.startup ? 8_000 : undefined);
  }
  const historyLoad =
    refreshOptions?.historyLoad ??
    loadChatHistory(host, {
      deferBranches: refreshOptions?.deferBranches === true,
      startup: refreshOptions?.startup === true,
    });
  // The outbox obtains its own scoped readiness/custody evidence. It must not
  // borrow the (possibly large) transcript response as a prerequisite.
  const outboxRefresh = Promise.resolve().then(() => {
    return ownsRefresh() ? refreshOptions.resumeOutboxes?.() : undefined;
  });
  const historyRefresh = historyLoad.finally(() => {
    if (refreshOptions?.scheduleScroll !== false) {
      scheduleChatScroll(host);
    }
  });
  const sessionsRefresh = historyLoad.then((history) => {
    if (
      !history?.sessionInfo ||
      !ownsRefresh() ||
      history.observation.owner !== refreshedSessions
    ) {
      return;
    }
    const admitted = history.observation.reconcile(history.sessionInfo, history.defaults, {
      resultAgentId: host.sessions.state.agentId ?? refreshedAgentId,
      selectedGlobalAgentId: refreshedAgentId,
      // The routed chat remains visible after archive even though the active
      // roster excludes it. Keep its descriptor in shared session state until
      // navigation changes; otherwise the pane briefly falls back to the raw
      // key while the sidebar lineage reload catches up.
      archivedFilter: history.sessionInfo.archived === true ? "all" : host.sessionsArchivedFilter,
    });
    if (!admitted || !ownsRefresh()) {
      return;
    }
    const presentation = host.sessions.presentation;
    // The shared roster may belong to another agent. Keep this pane's accepted
    // history separate rather than relabeling or borrowing that roster.
    const scopedHistory =
      host.sessions.state.agentId !== refreshedAgentId &&
      (isUiSelectedGlobalSessionKey(host, refreshedSessionKey) ||
        isPersistedSessionRow(history.sessionInfo));
    const matchesSession = createUiSessionRowMatcher(host, refreshedSessionKey);
    // Reconciliation already projected the observed row into this pane. A bounded
    // roster can omit it; retain that projection without overriding roster metadata.
    const retainObserved =
      !scopedHistory &&
      selectedChatSessionRow(host) &&
      !presentation.result?.sessions.some((row) => matchesSession(row.key, row.agentId));
    host.sessionsResult = scopedHistory
      ? reconcileSessionHistory(
          host.sessionsResultAgentId === refreshedAgentId ? host.sessionsResult : null,
          admitted === "defaults-only" ? selectedChatSessionRow(host) : history.sessionInfo,
          history.defaults,
          {
            resultAgentId: refreshedAgentId,
            selectedGlobalAgentId: refreshedAgentId,
            archivedFilter: "all",
          },
          // Defaults-only admission preserves the current descriptor even when history
          // began before this refresh captured the pane's projection.
          admitted === "defaults-only" ||
            (host.sessionsResultAgentId === refreshedAgentId &&
              host.sessionsResult !== previousSessionsResult),
        )
      : retainObserved
        ? host.sessionsResult
        : presentation.result;
    host.sessionsResultAgentId =
      scopedHistory || retainObserved ? refreshedAgentId : presentation.agentId;
    // Catalog and history arrive independently; persist the selection once both owners know it.
    const currentBinding = metadataBindings.get(host);
    if (currentBinding) {
      applyCachedChatModelCatalog(host, currentBinding);
    }
    // Defaults-only admission cannot update descriptor flags or run state from stale history.
    if (admitted === "defaults-only") {
      return;
    }
    const sessionInfo = selectedChatSessionRow(host);
    if (sessionInfo) {
      setSelectedChatSessionArchived(host, sessionInfo.archived === true);
      host.selectedChatSessionIncognito = sessionInfo.incognito === true;
    }
    const snapshotRunId = history.inFlightRun?.runId?.trim();
    const activeRunIds = history.sessionInfo.activeRunIds;
    const snapshotConfirmsCurrentRun = Boolean(
      snapshotRunId &&
      host.chatRunId === snapshotRunId &&
      isSessionRunStateActive(history.sessionInfo) &&
      (!Array.isArray(activeRunIds) || activeRunIds.includes(snapshotRunId)),
    );
    if (snapshotConfirmsCurrentRun) {
      // History just adopted this authoritative active run. A newer catalog
      // timestamp may still describe its prior terminal state during remount.
      return;
    }
    if (!sessionInfo) {
      return;
    }
    const runReconciled = reconcileChatRunFromSessionRow(host, sessionInfo, {
      publishRunStatus: true,
      historyRun:
        history.observation.run &&
        history.sessionInfo.hasActiveRun === false &&
        !isSessionRunStateActive(history.sessionInfo) &&
        !history.inFlightRun &&
        history.sessionInfo.sessionId === history.observation.run.sessionId
          ? history.observation.run
          : null,
    });
    if (!runReconciled && !host.chatRunId && host.chatStream == null) {
      reconcileChatRunFromCurrentSessionRow(host, { publishRunStatus: true });
    }
  });
  const flush = flushChatQueueAfterIdleSessionReconciliation(
    host,
    refreshedSessionKey,
    historyRefresh,
    sessionsRefresh,
    previousSessionsResult,
    async () => {
      if (ownsRefresh()) {
        await flushChatQueueForEvent(host);
      }
    },
  );
  const critical = Promise.allSettled([flush, outboxRefresh]);
  void critical.then(() => releaseChatFirst());
  if (refreshOptions.startup) {
    releaseChatStartupModelCatalog(host);
  }
  const publishStartupMetadata = (history?: ObservedChatHistoryResult) => {
    if (!publication?.isCurrent()) {
      return;
    }
    if (history?.metadata) {
      publication.publish(history.metadata);
    }
    const read = async () => {
      if (ownsRefresh() && publication.isCurrent()) {
        await refreshChatMetadata(host, {
          startup: true,
          revalidateMetadata:
            history?.metadata || (binding && peekChatMetadata(binding.client, binding.scope))
              ? undefined
              : () => publication.isCurrent(),
        });
      }
    };
    if (host.scheduleChatStartupMetadata) {
      void host.scheduleChatStartupMetadata(read);
    } else {
      void read();
    }
  };
  if (refreshOptions.startup) {
    void historyLoad.then(
      (history) => scheduleChatMetadataRefresh(() => publishStartupMetadata(history)),
      () => scheduleChatMetadataRefresh(() => publishStartupMetadata()),
    );
  }
  void critical.then(
    () => {
      scheduleChatMetadataRefresh(() => {
        if (ownsRefresh()) {
          void refreshChatAvatar(host);
          if (!refreshOptions.startup) {
            void refreshChatMetadata(host);
          }
        }
      });
    },
    () => {},
  );
  if (refreshOptions.awaitHistory === true) {
    await historyRefresh;
  }
}
