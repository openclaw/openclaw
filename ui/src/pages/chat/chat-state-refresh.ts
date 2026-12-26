import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelCatalogResult } from "../../api/types.ts";
import {
  pendingForegroundReply,
  pendingInitialTranscript,
  pendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import type {
  ChatMetadataResult,
  ChatMetadataRefresh,
} from "../../lib/chat/chat-metadata-cache.ts";
import {
  peekChatMetadata,
  beginChatMetadataPublication,
  publishChatWorkerProfile,
  subscribeChatMetadata,
  loadChatMetadataRefresh,
  retireChatMetadataRefresh,
} from "../../lib/chat/chat-metadata-store.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { skillReferenceCandidates } from "../../lib/chat/skill-references.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import { loadModelAuthStatus } from "../../lib/model-auth.ts";
import { hasUnrestrictedModelCatalogSnapshot } from "../../lib/model-catalog-cache.ts";
import {
  loadModelCatalog,
  peekModelCatalog,
  resolveModelCatalogState,
} from "../../lib/model-catalog-store.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { reconcileSessionHistory } from "../../lib/sessions/reconcile.ts";
import {
  isUiSelectedGlobalSessionKey,
  parseAgentSessionKey,
  createUiSessionRowMatcher,
} from "../../lib/sessions/session-key.ts";
import { isPersistedSessionRow } from "../../lib/sessions/session-row-reconcile.ts";
import { refreshChatAvatar, resolveAgentIdForSession } from "./chat-avatar.ts";
import { cacheChatComposerSnapshot } from "./chat-composer-snapshot.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import type { ChatHistoryResult, ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { displayChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import { flushChatQueueAfterIdleSessionReconciliation } from "./chat-queue-reconnect.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { flushChatQueueForEvent } from "./chat-send-actions.ts";
import { setSelectedChatSessionArchived } from "./chat-session-archive.ts";
import { applyChatMetadataCommands, readChatSessionCatalog } from "./chat-session-commands.ts";
import {
  refreshCurrentChatSessionList,
  retireChatModelSelectionOwnership,
} from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import {
  chatFailureRunId,
  reconcileChatRunFromCurrentSessionRow,
  reconcileChatRunFromSessionRow,
} from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";
import {
  cacheChatSessionSnapshot,
  readChatHistoryCursor,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";

type ChatRefreshOptions = {
  deferBranches?: boolean;
  historyLoad?: Promise<ObservedChatHistoryResult | undefined>;
  scheduleScroll?: boolean;
  awaitHistory?: boolean;
  startup?: boolean;
};

type ChatMetadataBinding = {
  client: GatewayBrowserClient;
  sessions: ChatPageHost["sessions"];
  scope: { agentId?: string; sessionKey: string };
  version: number;
  commandsOnDemand: () => boolean | null;
  sessionFactsInvalidated: boolean;
  catalogResult?: ModelCatalogResult;
  requiredWorkerInferenceProfileId?: string;
  workerProfileInvalidated?: boolean;
  workerProfileRequest?: { controller: AbortController; promise: Promise<void> };
  sessionRefreshPending?: boolean;
  sessionFactsRetryPending?: boolean;
  sessionFactsRequest?: { version: number; promise: Promise<void> };
  refreshPending?: { refresh: ChatMetadataRefresh; promise: Promise<void> };
  catalogRequest?: { controller: AbortController; promise: Promise<boolean> };
  isCurrent: () => boolean;
  unsubscribe: () => void;
  skillWatch?: { stop: () => void; stopQueue: () => void; check: (retry?: boolean) => void };
};
const metadataBindings = new WeakMap<ChatPageHost, ChatMetadataBinding>();

export function isChatModelSettingsReady(host: ChatPageHost) {
  return metadataBindings.get(host)?.isCurrent() === true;
}

export function readChatRequiredWorkerInferenceProfileId(host: ChatPageHost): string | undefined {
  const binding = metadataBindings.get(host);
  return binding?.isCurrent() ? binding.requiredWorkerInferenceProfileId : undefined;
}

export function disposeChatMetadataBinding(host: ChatPageHost): void {
  const binding = metadataBindings.get(host);
  metadataBindings.delete(host);
  binding?.unsubscribe();
  binding?.skillWatch?.stop();
  binding?.skillWatch?.stopQueue();
  binding?.catalogRequest?.controller.abort();
  binding?.workerProfileRequest?.controller.abort();
}

export function retireChatMetadataRequests(
  host: ChatPageHost,
  options?: { keepPresentation?: boolean },
): void {
  disposeChatMetadataBinding(host);
  host.modelAuthStatusRequestVersion += 1;
  host.modelAuthStatusResult = null;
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
  void refreshChatMetadata(host);
  void refreshChatModelAuthStatus(host);
  void host.loadAssistantIdentity();
}

function retainHistoryCommands(host: ChatPageHost, { commands, revision }: ChatMetadataResult) {
  if (!revision || !host.currentSessionId) {
    return;
  }
  const cache = host.chatMessagesBySession;
  const target = { sessionKey: host.sessionKey };
  const snapshot = readChatSessionSnapshot(cache, host, target);
  if (
    !snapshot?.historyState ||
    snapshot.sessionId !== host.currentSessionId ||
    !snapshot.deltaCursor ||
    snapshot.deltaCursor !== readChatHistoryCursor(host) ||
    snapshot.historyState.stateRevision.commands === revision
  ) {
    return;
  }
  const history = snapshot.historyState;
  cacheChatSessionSnapshot(cache, host, target, {
    ...snapshot,
    historyState: {
      ...history,
      commands,
      stateRevision: { ...history.stateRevision, commands: revision },
    },
  });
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
    commandsOnDemand: () =>
      isGatewayCapabilityAdvertised(client, "chat-startup-commands-on-demand"),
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
        if (update.type === "worker-profile") {
          binding.workerProfileInvalidated = false;
          binding.requiredWorkerInferenceProfileId = update.profileId;
          return;
        }
        if (update.type === "worker-profile-failed") {
          if (binding.commandsOnDemand()) {
            binding.workerProfileInvalidated = true;
            void refreshChatMetadata(host, { startup: true });
          }
          return;
        }
        if (update.type === "result" || (update.type === "loading" && update.startup)) {
          binding.skillWatch?.stop();
          binding.skillWatch?.stopQueue();
          binding.skillWatch = undefined;
        }
        const invalidated = update.type === "invalidated";
        if (invalidated || update.type === "loading") {
          if (invalidated || update.startup) {
            binding.workerProfileRequest?.controller.abort();
            binding.workerProfileRequest = undefined;
            binding.workerProfileInvalidated = invalidated;
            binding.requiredWorkerInferenceProfileId = undefined;
          }
          binding.sessionRefreshPending = invalidated && update.scope === "session";
          if (!invalidated || update.refreshSessionFacts) {
            binding.version += 1;
            if (binding.sessionFactsRequest) {
              binding.sessionFactsInvalidated = true;
              binding.sessionFactsRetryPending = true;
            }
          }
          if (!invalidated) {
            return;
          }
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
          void refreshChatMetadata(host);
          return;
        }
        if (!binding.commandsOnDemand()) {
          binding.requiredWorkerInferenceProfileId =
            update.type === "result"
              ? (update.result.requiredWorkerInferenceProfileId ??
                binding.requiredWorkerInferenceProfileId)
              : undefined;
        }
        if (update.type === "result") {
          applyChatMetadataCommands(host, update.result);
          retainHistoryCommands(host, update.result);
        }
        if (binding.sessionFactsRetryPending) {
          binding.sessionFactsRetryPending = false;
          applyChatModelCatalogSnapshot(host);
        }
      },
      () => binding.isCurrent() && host.chatMetadataIsPresented?.() !== false,
    ),
  };
  projectChatFields(binding, ["requiredWorkerInferenceProfileId"]);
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
  options?: { startup?: boolean },
): Promise<void> {
  const binding = bindChatMetadata(host);
  if (!binding) {
    return;
  }
  if (host.chatMetadataIsPresented?.() === false) {
    return;
  }
  const reply = pendingForegroundReply(binding.client);
  if (
    reply &&
    (!(await reply) || !binding.isCurrent() || host.chatMetadataIsPresented?.() === false)
  ) {
    return;
  }
  binding.skillWatch?.check(true);
  const commandsOnDemand = binding.commandsOnDemand();
  const commandsDeferred = commandsOnDemand && !readChatSessionCatalog(host)?.commands;
  await Promise.allSettled([
    refreshChatCatalog(host, binding, options?.startup || commandsDeferred === true),
    commandsOnDemand && binding.workerProfileInvalidated && refreshWorkerProfile(binding),
  ]);
}

function refreshChatCatalog(host: ChatPageHost, binding: ChatMetadataBinding, startup: boolean) {
  if (binding.sessionRefreshPending && binding.catalogRequest) {
    return undefined;
  }
  const refresh = loadChatMetadataRefresh(binding.client, binding.scope, {
    kind: startup ? "startup" : undefined,
  });
  const freshCatalog = applyChatModelCatalogSnapshot(host);
  if (binding.refreshPending?.refresh === refresh) {
    return binding.refreshPending.promise;
  }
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

function refreshWorkerProfile(binding: ChatMetadataBinding) {
  if (binding.workerProfileRequest) {
    return binding.workerProfileRequest.promise;
  }
  const controller = new AbortController();
  const isCurrent = () =>
    !controller.signal.aborted && binding.isCurrent() && binding.workerProfileInvalidated === true;
  const promise = retryChatHistoryRead({
    method: "chat.startup",
    controller,
    isCurrent,
    request: (signal) =>
      binding.client.request<ChatHistoryResult>(
        "chat.startup",
        {
          ...binding.scope,
          knownState: {},
          limit: 1,
          maxBytes: 1024,
          maxChars: 1,
          toolResultMaxChars: 1,
        },
        { signal },
      ),
  })
    .then(({ metadata }) => {
      if (metadata && isCurrent()) {
        publishChatWorkerProfile(
          binding.client,
          binding.scope,
          metadata.requiredWorkerInferenceProfileId,
        );
      }
    })
    .finally(() => {
      if (binding.workerProfileRequest?.controller === controller) {
        binding.workerProfileRequest = undefined;
      }
    });
  binding.workerProfileRequest = { controller, promise };
  return promise;
}

function refreshChatSessionFacts(host: ChatPageHost, binding: ChatMetadataBinding): Promise<void> {
  binding.sessionFactsRetryPending = false;
  const version = binding.version;
  if (binding.sessionFactsRequest?.version === version) {
    return binding.sessionFactsRequest.promise;
  }
  const agentId = binding.scope.agentId;
  if (!agentId || !binding.isCurrent()) {
    return Promise.resolve();
  }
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
  const binding = metadataBindings.get(host);
  const ownsRequest = () =>
    connectionIsCurrent() &&
    (!binding || binding.isCurrent()) &&
    host.modelAuthStatusRequestVersion === requestVersion &&
    host.sessionKey === sessionKey &&
    resolveChatAgentId(host) === agentId;
  try {
    const startup = !runId && pendingInitialTranscript(client);
    if (
      startup &&
      !chatFailureRunId(host.chatRunError, selectedChatSessionRow(host)) &&
      (!(await startup) || !ownsRequest())
    ) {
      return;
    }
    const reply = pendingReconnectReply(client);
    if (reply && (!(await reply) || !ownsRequest())) {
      return;
    }
    const result = await loadModelAuthStatus(client, { agentId, refreshUsage: Boolean(runId) });
    if (!ownsRequest()) {
      return;
    }
    host.modelAuthStatusResult = result;
  } catch {
    if (!ownsRequest()) {
      return;
    }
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
      recording: host.chatModelRecording,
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
  host.chatModelRecording = result?.recording;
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
    await refreshChatSessionFacts(host, binding);
  }
}

export async function refreshPageChat(host: ChatPageHost, opts?: ChatRefreshOptions) {
  const binding = opts?.startup ? bindChatMetadata(host) : undefined;
  const publication = binding
    ? beginChatMetadataPublication(binding.client, binding.scope)
    : undefined;
  if (binding) {
    void refreshChatMetadata(host, { startup: true });
  }
  const refreshOptions = { ...opts };
  const revalidateCommands =
    binding && pendingReconnectReply(binding.client) && !binding.commandsOnDemand();
  const onStartupMetadata = async (metadata: Partial<ChatMetadataResult> | undefined) => {
    if (!binding?.isCurrent() || !publication) {
      return;
    }
    if (metadata) {
      publication.publishWorkerProfile(metadata.requiredWorkerInferenceProfileId);
    } else {
      publication.failWorkerProfile();
    }
    if (!publication.isCurrent()) {
      return;
    }
    if (metadata?.commands !== undefined) {
      publication.publish(metadata);
      return;
    }
    const deferred = metadata && !revalidateCommands;
    if (
      deferred &&
      (!binding.commandsOnDemand() || peekChatMetadata(binding.client, binding.scope))
    ) {
      return;
    }
    let scanned: unknown[] = [];
    let pending = false;
    let historyReferenced = false;
    const hasSkill = (message: unknown) =>
      isRealUserInput(message, "transcript") &&
      skillReferenceCandidates(extractTextCached(message)).length;
    const isCurrent = () =>
      binding.isCurrent() &&
      (deferred ? binding.skillWatch?.check === check : publication.isCurrent());
    const request = async (retry?: boolean) => {
      const reply = pendingReconnectReply(binding.client);
      if (reply) {
        pending = true;
        const ready = await reply;
        pending = false;
        if (!ready) {
          return;
        }
      }
      if (!isCurrent()) {
        return;
      }
      if (deferred) {
        if (host.chatMetadataIsPresented?.() === false || readChatSessionCatalog(host)?.commands) {
          return;
        }
        const { chatMessages, chatQueue } = host;
        const next: unknown[] = [chatMessages];
        const inputs = displayChatPendingInputs(getChatPendingInputs(host)) ?? [];
        if (inputs.length || chatQueue.length) {
          const { pendingInputs, queue } = selectChatInputDisplay(chatMessages, chatQueue, inputs);
          for (const input of pendingInputs) {
            if (
              (input.state === "queued" ||
                (input.state === "cancelled" && input.endCause !== "revoked")) &&
              hasSkill(input.message)
            ) {
              next.push(input.message);
            }
          }
          for (const item of queue) {
            if (
              shouldRenderQueuedSendInThread(item) &&
              skillReferenceCandidates(item.text).length
            ) {
              next.push(item.text);
            }
          }
        }
        if (
          !retry &&
          next.length === scanned.length &&
          !next.some((value, index) => scanned[index] !== value)
        ) {
          return;
        }
        if (scanned[0] !== chatMessages) {
          historyReferenced = chatMessages.some(hasSkill);
        }
        scanned = next;
        if (!historyReferenced && next.length === 1) {
          return;
        }
      }
      pending = true;
      const refresh = loadChatMetadataRefresh(binding.client, binding.scope, {
        kind: "metadata",
        revalidateMetadata: isCurrent,
      });
      if (!deferred) {
        return refresh.completed;
      }
      await refresh.commandsSettled;
      pending = false;
      check(refresh.commandsRetired);
    };
    const check = (retry?: boolean) => {
      if (!pending) {
        void request(retry).catch(() => {
          pending = false;
        });
      }
    };
    if (!deferred) {
      return request();
    }
    binding.skillWatch = {
      check,
      stop: chatRunPresentation(host).subscribeNonText(check),
      stopQueue: subscribeChatOutboxQueue(host, check),
    };
    check();
  };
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
  const historyLoad =
    refreshOptions.historyLoad ??
    loadChatHistory(host, {
      deferBranches: refreshOptions.deferBranches === true,
      startup: refreshOptions.startup === true,
    });
  const historyRefresh = historyLoad.finally(() => {
    if (refreshOptions.scheduleScroll !== false) {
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
      archivedFilter: history.sessionInfo.archived === true ? "all" : host.sessionsArchivedFilter,
    });
    if (!admitted || !ownsRefresh()) {
      return;
    }
    const presentation = host.sessions.presentation;
    const scopedHistory =
      host.sessions.state.agentId !== refreshedAgentId &&
      (isUiSelectedGlobalSessionKey(host, refreshedSessionKey) ||
        isPersistedSessionRow(history.sessionInfo));
    const matchesSession = createUiSessionRowMatcher(host, refreshedSessionKey);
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
          admitted === "defaults-only" ||
            (host.sessionsResultAgentId === refreshedAgentId &&
              host.sessionsResult !== previousSessionsResult),
        )
      : retainObserved
        ? host.sessionsResult
        : presentation.result;
    host.sessionsResultAgentId =
      scopedHistory || retainObserved ? refreshedAgentId : presentation.agentId;
    const currentBinding = metadataBindings.get(host);
    if (currentBinding) {
      applyCachedChatModelCatalog(host, currentBinding);
    }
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
  const startupMetadataRefresh =
    binding &&
    historyLoad.then(
      (history) => onStartupMetadata(history?.metadata),
      () => onStartupMetadata(undefined),
    );
  flushChatQueueAfterIdleSessionReconciliation(
    host,
    refreshedSessionKey,
    historyRefresh,
    sessionsRefresh,
    previousSessionsResult,
    () => void flushChatQueueForEvent(host),
  );
  void Promise.allSettled([sessionsRefresh, startupMetadataRefresh]);

  scheduleChatMetadataRefresh(() => {
    if (!refreshConnectionIsCurrent() || host.sessionKey !== refreshedSessionKey) {
      return;
    }
    void Promise.allSettled([
      refreshChatAvatar(host),
      ...(!opts?.startup ? [refreshChatMetadata(host)] : []),
    ]);
  });
  if (refreshOptions.awaitHistory === true) {
    await historyRefresh;
  }
}
