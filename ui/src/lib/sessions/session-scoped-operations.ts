import {
  GatewayProtocolRequestTimeoutError,
  type GatewaySessionMessageSubscriptionOptions,
} from "@openclaw/gateway-client/browser";
import { sleepWithAbort } from "@openclaw/retry";
import { getEarlyGateway, takeEarlyGatewaySubscription } from "../../api/gateway-boot.ts";
import { GatewayRequestError as GatewayError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  SessionsBranchesListResult,
  SessionsBranchesSwitchResult,
  SessionsForkResult,
  SessionsRewindResult,
  SessionWorkspaceGetResult,
  SessionWorkspaceListResult,
  SessionWorkspaceSetResult,
  SessionWorkspaceStatResult,
} from "../../api/types.ts";
import { isGatewayAvailable as available } from "../gateway-availability.ts";
import { areUiSessionKeysEquivalent, normalizeAgentId } from "./session-key.ts";
import { buildSessionRequestParams } from "./session-requests.ts";
import type {
  SessionCompactResult,
  SessionConnectionOwner,
  SessionGateway,
  SessionMessageSubscription,
  SessionRefreshOutcome,
} from "./session-types.ts";

type SessionScopedOperationsHost = {
  connection: SessionConnectionOwner;
  gateway: SessionGateway;
  reconcileMutation: (agentId?: string | null) => Promise<SessionRefreshOutcome>;
};

function buildTranscriptMutationParams(sessionKey: string, agentId?: string | null) {
  const { key, ...owner } = buildSessionRequestParams(sessionKey, agentId);
  return { sessionKey: key, ...owner };
}

type SubscriptionRuntime = typeof import("./session-message-subscriptions.runtime.ts");
let subscriptionRuntime: SubscriptionRuntime | undefined;
let subscriptionRuntimeLoading: Promise<SubscriptionRuntime> | undefined;

export function preloadSessionMessageSubscriptions(): Promise<SubscriptionRuntime> {
  return (subscriptionRuntimeLoading ??= import("./session-message-subscriptions.runtime.ts").then(
    (runtime) => (subscriptionRuntime = runtime),
    (error: unknown) => {
      subscriptionRuntimeLoading = undefined;
      throw error;
    },
  ));
}

export function createSessionScopedOperations(host: SessionScopedOperationsHost) {
  const ownedSubscriptions = new Set<SessionMessageSubscription>();
  const cleanupRetries = new Set<() => Promise<void>>();
  let disposed = false;

  const retainFailedCleanup = (retry: () => Promise<void>) => {
    cleanupRetries.add(retry);
    if (disposed) {
      void retry().catch(() => undefined);
    }
    return () => cleanupRetries.delete(retry);
  };

  const releaseWithRecovery = (isCurrent: () => boolean) => {
    const drop = (run: () => Promise<void>, retry = true): Promise<void> =>
      run().catch(async (error: unknown) => {
        const busy = error instanceof GatewayError && error.code === "UNAVAILABLE";
        if (!busy || !error.retryable) {
          if (error instanceof GatewayProtocolRequestTimeoutError && error.requestSent) {
            retainFailedCleanup(run);
          }
          throw error;
        }
        const forget = retainFailedCleanup(run);
        if (!retry && available(host.gateway.snapshot)) {
          throw error;
        }
        await sleepWithAbort(error.retryAfterMs ?? 300);
        if (isCurrent() && !available(host.gateway.snapshot)) {
          const { promise, resolve } = Promise.withResolvers<void>();
          const cancel = retainFailedCleanup(async () => resolve());
          const off = host.gateway.subscribe((s) => (available(s) || !isCurrent()) && resolve());
          await promise.finally(off).finally(cancel);
        }
        forget();
        return isCurrent() ? drop(run, false) : Promise.reject(error);
      });
    return drop;
  };

  const openingRelease = (client: GatewayBrowserClient) => {
    const dispatch = client.connectSent;
    return releaseWithRecovery(
      () => !disposed && host.gateway.snapshot.client === client && client.connectSent === dispatch,
    );
  };

  const requestCurrent = async <T>(method: string, params: unknown): Promise<T | null> => {
    const scope = host.connection.capture();
    if (!scope) {
      return null;
    }
    const result = await scope.client.request<T>(method, params);
    return host.connection.isCurrent(scope) ? result : null;
  };

  const listFiles = (
    key: string,
    options: { agentId?: string | null; path?: string; search?: string } = {},
  ) =>
    requestCurrent<SessionWorkspaceListResult>("sessions.files.list", {
      sessionKey: key,
      path: options.path ?? "",
      search: options.search ?? "",
      ...(options.agentId?.trim() ? { agentId: options.agentId.trim() } : {}),
    });

  const getFile = (
    key: string,
    path: string,
    options: { agentId?: string | null; messageEntryId?: string } = {},
  ) =>
    requestCurrent<SessionWorkspaceGetResult>("sessions.files.get", {
      sessionKey: key,
      path,
      ...(options.messageEntryId ? { messageEntryId: options.messageEntryId } : {}),
      ...(options.agentId?.trim() ? { agentId: options.agentId.trim() } : {}),
    });

  const statFiles = (
    key: string,
    files: { path: string; messageEntryId?: string }[],
    options: { agentId?: string | null } = {},
  ) =>
    requestCurrent<SessionWorkspaceStatResult>("sessions.files.stat", {
      sessionKey: key,
      files,
      ...(options.agentId?.trim() ? { agentId: options.agentId.trim() } : {}),
    });

  const setFile = (
    key: string,
    path: string,
    content: string,
    options: {
      agentId?: string | null;
      expectedHash: string;
      expectedSource?: SessionWorkspaceGetResult["source"];
    },
  ) =>
    requestCurrent<SessionWorkspaceSetResult>("sessions.files.set", {
      sessionKey: key,
      path,
      content,
      expectedHash: options.expectedHash,
      ...(options.expectedSource !== undefined ? { expectedSource: options.expectedSource } : {}),
      ...(options.agentId?.trim() ? { agentId: options.agentId.trim() } : {}),
    });

  const unsubscribeMessages = async (subscription: SessionMessageSubscription): Promise<void> => {
    const runtime = subscriptionRuntime ?? (await preloadSessionMessageSubscriptions());
    await runtime.releaseGatewaySessionMessageSubscription(subscription);
    ownedSubscriptions.delete(subscription);
  };

  const requestCommittedMutation = async <T>(
    disconnectedError: string,
    method: string,
    params: unknown,
    agentId?: string | null,
  ): Promise<T> => {
    const scope = host.connection.capture();
    if (!scope) {
      throw new Error(disconnectedError);
    }
    const result = await scope.client.request<T>(method, params);
    if (host.connection.isCurrent(scope)) {
      await host.reconcileMutation(agentId).catch(() => {});
    }
    return result;
  };

  const rewind = (key: string, entryId: string, options: { agentId?: string | null } = {}) =>
    requestCommittedMutation<SessionsRewindResult>(
      "Session rewind requires an active Gateway connection",
      "sessions.rewind",
      { ...buildTranscriptMutationParams(key, options.agentId), entryId },
      options.agentId,
    );

  const forkAtMessage = (key: string, entryId: string, options: { agentId?: string | null } = {}) =>
    requestCommittedMutation<SessionsForkResult>(
      "Session fork requires an active Gateway connection",
      "sessions.fork",
      { ...buildTranscriptMutationParams(key, options.agentId), entryId },
      options.agentId,
    );

  const listBranches = async (key: string, options: { agentId?: string | null } = {}) =>
    (
      await requestCurrent<SessionsBranchesListResult>(
        "sessions.branches.list",
        buildTranscriptMutationParams(key, options.agentId),
      )
    )?.branches ?? [];

  const switchBranch = (
    key: string,
    leafEntryId: string,
    options: { agentId?: string | null } = {},
  ) =>
    requestCommittedMutation<SessionsBranchesSwitchResult>(
      "Session branch switch requires an active Gateway connection",
      "sessions.branches.switch",
      { ...buildTranscriptMutationParams(key, options.agentId), leafEntryId },
      options.agentId,
    );

  return {
    async compact(
      key: string,
      options: { agentId?: string | null } = {},
    ): Promise<SessionCompactResult> {
      const scope = host.connection.capture();
      if (!scope) {
        throw new Error("Session compaction requires an active Gateway connection");
      }
      const result = await scope.client.request<SessionCompactResult>(
        "sessions.compact",
        buildSessionRequestParams(key, options.agentId),
      );
      if (!host.connection.isCurrent(scope)) {
        throw new Error("Session compaction completed on a replaced Gateway connection");
      }
      return result;
    },
    forkAtMessage,
    getFile,
    listBranches,
    listFiles,
    rewind,
    setFile,
    statFiles,
    bindOpeningPane(key: string) {
      const early = getEarlyGateway(host.gateway.snapshot.client);
      return early?.bindPane(key, openingRelease(early.client));
    },
    reconcileOpeningLayout(owns: (key: string) => boolean) {
      const early = getEarlyGateway(host.gateway.snapshot.client);
      early?.reconcileLayout(owns, openingRelease(early.client));
    },
    async subscribeMessages(
      key: string,
      options: GatewaySessionMessageSubscriptionOptions = {},
      startup?: { beforeHello?: true },
    ): Promise<SessionMessageSubscription> {
      const scope = host.connection.capture();
      const beforeHello =
        startup?.beforeHello === true && host.gateway.snapshot.phase !== "connected";
      const client = beforeHello ? host.gateway.snapshot.client : scope?.client;
      if (!client || disposed) {
        throw new Error("Session message subscription requires an active Gateway connection");
      }
      const replaced = "Session message subscription completed on a replaced Gateway connection";
      const dispatch = client.connectSent;
      const isCurrent = () =>
        !disposed &&
        (beforeHello
          ? host.gateway.snapshot.client === client && client.connectSent === dispatch
          : scope !== null && host.connection.isCurrent(scope));
      if (beforeHello && (!(await dispatch) || !isCurrent())) {
        throw new Error(replaced);
      }
      const normalizedKey = key.trim();
      const agentId = options.agentId?.trim() ? normalizeAgentId(options.agentId) : null;
      const { mode, includeApprovals, includeLiveToolOutput, initialHistory, signal } = options;
      const runtime = subscriptionRuntime ?? (await preloadSessionMessageSubscriptions());
      if (!isCurrent()) {
        throw new Error(replaced);
      }
      const drop = releaseWithRecovery(isCurrent);
      const early = takeEarlyGatewaySubscription(client, normalizedKey, options, isCurrent, drop);
      const subscription =
        (early ? await early : null) ??
        (await runtime
          .getGatewaySessionMessageSubscriptionCoordinator(client, {
            keysEquivalent: areUiSessionKeysEquivalent,
          })
          .acquire(normalizedKey, {
            agentId,
            includeApprovals,
            includeLiveToolOutput,
            mode,
            initialHistory,
            signal,
            retainFailedCleanup,
            releaseOnTimeout: initialHistory && drop,
          }));
      ownedSubscriptions.add(subscription);
      if (!isCurrent() || (beforeHello && host.gateway.snapshot.phase !== "connected")) {
        void unsubscribeMessages(subscription).catch(() => undefined);
        throw new Error(replaced);
      }
      return subscription;
    },
    switchBranch,
    unsubscribeMessages,
    retireConnection: (previousClient: GatewayBrowserClient | null) => {
      if (previousClient) {
        getEarlyGateway(previousClient)?.retire();
        subscriptionRuntime?.resetGatewaySessionMessageSubscriptionCoordinator(previousClient);
      }
      ownedSubscriptions.clear();
      cleanupRetries.clear();
    },
    dispose: () => {
      disposed = true;
      for (const retry of cleanupRetries) {
        void retry().catch(() => undefined);
      }
      for (const subscription of ownedSubscriptions) {
        void unsubscribeMessages(subscription).catch(() => undefined);
      }
    },
  };
}
