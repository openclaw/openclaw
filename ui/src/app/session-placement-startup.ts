import { registerListener } from "../../../src/shared/listeners.js";
import { t } from "../i18n/index.ts";
import type { ChatAttachment, ChatQueueItem } from "../lib/chat/chat-types.ts";
import { formatUiError } from "../lib/format-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { areStoredUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import {
  sessionPlacementRecoveryExactStorageKeys,
  sessionPlacementRecoveryStoredKeyMatches,
} from "../lib/sessions/session-placement-recovery-storage-key.ts";
import {
  claimSessionPlacementRecoveries,
  listSessionPlacementRecoveryStorageKeys,
  listSharedSessionPlacementRecoveryKeys,
  releaseSessionPlacementRow,
  sessionPlacementRowWaitsForClick,
} from "../lib/sessions/session-placement-recovery-storage-scope.ts";
import type {
  SessionPlacementRecovery,
  SessionPlacementStartMode,
  SessionPlacementTarget,
} from "../lib/sessions/session-placement-recovery.ts";
import { showToast } from "../lib/toast.ts";
import { restoreChatApiAttachments } from "../pages/chat/attachment-restoration.ts";
import type { ApplicationChatSubmissions } from "./chat-submissions.ts";
import {
  canReloadControlUiDocument,
  registerControlUiReloadGuard,
} from "./document-reload-guard.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { buildPlacementStartupInitialTurn } from "./session-placement-initial-turn.ts";
import {
  isStaleChunkImportError,
  reloadControlUiDocument,
  retryStaleChunkReloadWhenReachable,
} from "./stale-chunk-reload.ts";

export type ApplicationPlacementStartupStatus = {
  readonly startStatus?: import("../../../packages/gateway-protocol/src/schema/environments.js").WorkerEnvironmentStartStatus;
  readonly sessionKey: string;
  readonly targetKind?: SessionPlacementTarget["kind"];
  readonly phase:
    | "pending"
    | "requested"
    | "provisioning"
    | "syncing"
    | "starting"
    | "active"
    | "sending"
    | "reconnecting"
    | "cancelled"
    | "failed";
  readonly startedAt: number;
  readonly error?: string;
  readonly retryable?: boolean;
  readonly discardAndReload?: () => void;
  readonly initialTurn?: ChatQueueItem;
  readonly action?: "retry";
};

type PlacementStartupInput = {
  readonly recovery: SessionPlacementRecovery;
  readonly persistRecovery: boolean;
  readonly mode: SessionPlacementStartMode;
  readonly createdAt: number;
  readonly displayAttachments?: ChatAttachment[];
};

export type ApplicationPlacementStartupDependencies = {
  gateway: ApplicationGateway;
  sessions: SessionCapability;
  chatSubmissions: ApplicationChatSubmissions;
};

type PlacementStartupRecoveryAccess = Pick<
  typeof import("../lib/sessions/session-placement-recovery.ts"),
  "readSessionPlacementRecovery" | "pauseSessionPlacementRecovery"
>;

export type ApplicationPlacementStartup = {
  get: (sessionKey: string) => ApplicationPlacementStartupStatus | null;
  hasPendingTurn: (sessionKey: string) => boolean;
  hasPendingStoredTurn: (sessionKey: string) => boolean;
  resumeRecovery: () => void;
  start: (input: PlacementStartupInput) => void;
  retry: (sessionKey: string) => void;
  discard: (sessionKey: string) => void;
  pause: (sessionKey: string, error: string, recovery: PlacementStartupRecoveryAccess) => void;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
};

export type ApplicationPlacementStartupRuntime = Omit<ApplicationPlacementStartup, "subscribe">;

export function capturePlacementStartupConnection(
  gateway: ApplicationGateway,
  { gatewayUrl, recoveryScope }: { gatewayUrl: string; recoveryScope?: string },
): () => boolean {
  const revision = gateway.connectionRevision;
  const presentationScope = gatewayPresentationScope(gateway);
  return () => {
    const client = gateway.snapshot.client;
    const currentScope =
      gateway.snapshot.hello?.auth?.recoveryScope ??
      (client?.recoveryScopeReady ? client.recoveryScope : undefined);
    return (
      gateway.connectionRevision === revision &&
      gatewayPresentationScope(gateway) === presentationScope &&
      gateway.connection.gatewayUrl === gatewayUrl &&
      (recoveryScope === undefined || !currentScope || currentScope === recoveryScope)
    );
  };
}

type PlacementStartupRuntimeModule = typeof import("./session-placement-startup.runtime.ts");
type PlacementStartupRuntimeLoader = () => Promise<PlacementStartupRuntimeModule>;

export function createApplicationPlacementStartup(
  dependencies: ApplicationPlacementStartupDependencies,
  loadRuntime: PlacementStartupRuntimeLoader = () =>
    import("./session-placement-startup.runtime.ts"),
): ApplicationPlacementStartup {
  type PendingInput = { input: PlacementStartupInput; persisted: boolean };
  type PreparedPendingInput = PendingInput & {
    input: PlacementStartupInput & { displayAttachments: ChatAttachment[] };
  };
  const preRuntimeEntries = new Map<string, () => PreparedPendingInput | undefined>();
  const { gateway } = dependencies;
  let disposed = false;
  let runtime: ApplicationPlacementStartupRuntime | undefined;
  let runtimeLoad: { error?: Error } | undefined;
  const listeners = new Set<() => void>();
  let stopGateway: (() => void) | undefined;
  let pendingStoredRecovery:
    | {
        current: () => boolean;
        refresh: () => boolean;
        read: (sessionKey: string) => { startedAt: number } | undefined;
        hasStored: (sessionKey: string) => boolean;
      }
    | undefined;

  const openedChats = new Set<string>();
  let pendingInOtherTab = (_sessionKey: string, _stored: boolean): boolean => false;

  const publish = () => listeners.forEach((listener) => listener());
  const readyClient = () => {
    const { client, phase } = gateway.snapshot;
    return phase === "connected" && client?.recoveryScopeReady ? client : null;
  };
  const pendingInputs = () =>
    [...preRuntimeEntries.values()]
      .map((readInput) => readInput())
      .filter((entry) => entry !== undefined);
  const canReload = () => pendingInputs().every((entry) => entry.persisted);
  const captureDiscardAndReload = () => {
    const pending = pendingInputs();
    const first = pending[0];
    if (!first) {
      return undefined;
    }
    const loading = runtimeLoad;
    const sameConnection = capturePlacementStartupConnection(gateway, first.input.recovery);
    const current = () => !disposed && runtimeLoad === loading && sameConnection();
    return () => {
      const remaining = pendingInputs();
      if (
        !current() ||
        pending.length !== remaining.length ||
        pending.some((entry, index) => entry !== remaining[index])
      ) {
        return;
      }
      for (const { input, persisted } of pending) {
        if (!persisted) {
          preRuntimeEntries.delete(input.recovery.sessionKey);
        }
      }
      publish();
      if (current() && canReloadControlUiDocument(true)) {
        reloadControlUiDocument();
      }
    };
  };
  const stopReloadGuard = registerControlUiReloadGuard(canReload, () =>
    showToast({
      severity: "error",
      message: t("newSession.placementReloadBlocked"),
      actionLabel: t("newSession.discardUnsavedAndReload"),
      onAction: captureDiscardAndReload(),
    }),
  );

  const resumeRecovery = (pending?: PendingInput, retry = false) => {
    if (disposed) {
      return;
    }
    stopGateway ??= gateway.subscribe(() => resumeRecovery());
    if ((pending || retry) && runtimeLoad?.error) {
      runtimeLoad = undefined;
      if (!pending) {
        publish();
      }
    }
    if (pending) {
      const { input } = pending;
      if (runtime) {
        runtime.start(input);
        return;
      }
      const sessionKey = input.recovery.sessionKey;
      preRuntimeEntries.delete(sessionKey);
      const current = capturePlacementStartupConnection(gateway, input.recovery);
      const prepared: PreparedPendingInput = {
        ...pending,
        input: {
          ...input,
          displayAttachments:
            input.displayAttachments ?? restoreChatApiAttachments(input.recovery.attachments),
        },
      };
      preRuntimeEntries.set(sessionKey, () => (current() ? prepared : undefined));
      if (preRuntimeEntries.size > 32) {
        preRuntimeEntries.delete(preRuntimeEntries.keys().next().value!);
      }
      publish();
    }
    const client = readyClient();
    if (client && !pending) {
      const { gatewayUrl } = gateway.connection;
      const { recoveryScope: scope } = client;
      const current = capturePlacementStartupConnection(gateway, {
        gatewayUrl,
        recoveryScope: scope,
      });
      pendingInOtherTab = (sessionKey, stored) =>
        current() &&
        listSharedSessionPlacementRecoveryKeys(gatewayUrl, scope).some((key) =>
          stored
            ? sessionPlacementRecoveryStoredKeyMatches(key, gatewayUrl, scope, sessionKey)
            : sessionPlacementRecoveryExactStorageKeys(gatewayUrl, scope, sessionKey).includes(key),
        );
      const opened = (key: string) =>
        [...openedChats].some((chat) =>
          sessionPlacementRecoveryExactStorageKeys(gatewayUrl, scope, chat).includes(key),
        );
      claimSessionPlacementRecoveries(
        gatewayUrl,
        scope,
        (key, row, creating) =>
          current() && !creating && (!sessionPlacementRowWaitsForClick(row) || opened(key)),
        () => resumeRecovery(),
        opened,
      );
    }
    if (runtime) {
      if (client) {
        for (const [sessionKey, readInput] of preRuntimeEntries) {
          const retainedInput = readInput()?.input;
          preRuntimeEntries.delete(sessionKey);
          if (retainedInput) {
            runtime.start(retainedInput);
          }
        }
      }
      runtime?.resumeRecovery();
      if (client && pendingStoredRecovery) {
        pendingStoredRecovery = undefined;
        publish();
      }
      return;
    }
    let hasStoredRecovery = false;
    if (client && !pending) {
      if (!pendingStoredRecovery?.current()) {
        const owner = {
          gatewayUrl: gateway.connection.gatewayUrl,
          recoveryScope: client.recoveryScope,
        };
        const current = capturePlacementStartupConnection(gateway, owner);
        let keys: string[] = [];
        const restored = { startedAt: Date.now() };
        pendingStoredRecovery = {
          current,
          refresh: () => {
            keys = listSessionPlacementRecoveryStorageKeys(owner.gatewayUrl, owner.recoveryScope);
            return keys.length > 0;
          },
          hasStored: (key) =>
            current() &&
            keys.some((storageKey) =>
              sessionPlacementRecoveryStoredKeyMatches(
                storageKey,
                owner.gatewayUrl,
                owner.recoveryScope,
                key,
              ),
            ),
          read: (key) =>
            current() &&
            sessionPlacementRecoveryExactStorageKeys(
              owner.gatewayUrl,
              owner.recoveryScope,
              key,
            ).some((storageKey) => keys.includes(storageKey))
              ? restored
              : undefined,
        };
      }
      hasStoredRecovery = pendingStoredRecovery.refresh();
    }
    if (!hasStoredRecovery && pendingInputs().length === 0) {
      return;
    }
    if (runtimeLoad) {
      return;
    }
    const loading: { error?: Error } = {};
    runtimeLoad = loading;
    void loadRuntime().then(
      ({ default: createApplicationPlacementStartupRuntime }) => {
        if (disposed) {
          return;
        }
        runtime = createApplicationPlacementStartupRuntime(
          dependencies,
          publish,
          ({ gatewayUrl, recoveryScope, sessionKey }) =>
            !openedChats.has(sessionKey) &&
            sessionPlacementRecoveryExactStorageKeys(gatewayUrl, recoveryScope, sessionKey)
              .map(releaseSessionPlacementRow)
              .includes(true),
        );
        resumeRecovery();
      },
      (error: unknown) => {
        loading.error = new Error(formatUiError(error));
        publish();
      },
    );
  };

  const recheckSharedRecoveries = (event: Event) => {
    if (!(event instanceof StorageEvent) || event.key?.includes("placement-recovery")) {
      resumeRecovery();
      publish();
    }
  };
  const stopRechecks =
    typeof globalThis.addEventListener === "function"
      ? ["focus", "storage"].map((type) => listen(globalThis, type, recheckSharedRecoveries))
      : [];

  return {
    get(sessionKey) {
      if (!openedChats.has(sessionKey)) {
        openedChats.add(sessionKey);
        if (pendingInOtherTab(sessionKey, false)) {
          queueMicrotask(() => resumeRecovery());
        }
      }
      const input = preRuntimeEntries.get(sessionKey)?.()?.input;
      const pending = input
        ? { targetKind: input.recovery.target.kind, startedAt: input.createdAt }
        : pendingStoredRecovery?.read(sessionKey);
      if (!pending) {
        return runtime?.get(sessionKey) ?? null;
      }
      const error = runtimeLoad?.error;
      const reloadBlocked = isStaleChunkImportError(error) && !canReload();
      const displayError = reloadBlocked ? t("newSession.placementReloadBlocked") : error?.message;
      const reconnecting = !readyClient();
      return !reconnecting || input
        ? {
            sessionKey,
            ...pending,
            phase: reconnecting ? "reconnecting" : error ? "failed" : "pending",
            error: displayError,
            retryable: !reconnecting && Boolean(error) && !reloadBlocked,
            ...(input
              ? {
                  initialTurn: buildPlacementStartupInitialTurn({
                    recovery: input.recovery,
                    attachments: input.displayAttachments,
                    createdAt: input.createdAt,
                    error: displayError,
                    reconnecting,
                  }),
                }
              : {}),
            ...(reloadBlocked && !reconnecting
              ? { discardAndReload: captureDiscardAndReload() }
              : {}),
          }
        : null;
    },
    hasPendingTurn(sessionKey) {
      return Boolean(
        preRuntimeEntries.get(sessionKey)?.() ||
        runtime?.hasPendingTurn(sessionKey) ||
        pendingStoredRecovery?.read(sessionKey) ||
        pendingInOtherTab(sessionKey, false),
      );
    },
    hasPendingStoredTurn(sessionKey) {
      return (
        [...preRuntimeEntries].some(
          ([key, read]) => areStoredUiSessionKeysEquivalent(key, sessionKey) && read(),
        ) ||
        runtime?.hasPendingStoredTurn(sessionKey) ||
        pendingStoredRecovery?.hasStored(sessionKey) ||
        pendingInOtherTab(sessionKey, true)
      );
    },
    start: (input) => resumeRecovery({ input, persisted: input.persistRecovery }),
    discard(sessionKey) {
      if (runtime) {
        runtime.discard(sessionKey);
        return;
      }
      const pending = preRuntimeEntries.get(sessionKey)?.();
      if (!pending) {
        return;
      }
      const current = capturePlacementStartupConnection(gateway, pending.input.recovery);
      const discardPending = async () => {
        try {
          const { clearSessionPlacementRecovery } =
            await import("../lib/sessions/session-placement-recovery.ts");
          if (disposed || !current()) {
            return;
          }
          if (runtime) {
            if (
              runtime.get(sessionKey)?.initialTurn?.sendRunId === pending.input.recovery.messageId
            ) {
              runtime.discard(sessionKey);
            }
            return;
          }
          if (preRuntimeEntries.get(sessionKey)?.() !== pending) {
            return;
          }
          clearSessionPlacementRecovery(
            gateway.connection.gatewayUrl,
            pending.input.recovery.recoveryScope,
            sessionKey,
            pending.input.recovery.messageId,
          );
          preRuntimeEntries.delete(sessionKey);
          pendingStoredRecovery?.refresh();
          publish();
        } catch (error) {
          if (!disposed && current()) {
            showToast({ severity: "error", message: formatUiError(error) });
          }
        }
      };
      void discardPending();
    },
    pause(sessionKey, error, recoveryAccess) {
      const client = readyClient();
      if (disposed || !client) {
        return;
      }
      if (runtime) {
        runtime.pause(sessionKey, error, recoveryAccess);
        return;
      }
      const pending = preRuntimeEntries.get(sessionKey)?.()?.input;
      const recovery =
        pending?.recovery ??
        recoveryAccess.readSessionPlacementRecovery(
          gateway.connection.gatewayUrl,
          client.recoveryScope,
          sessionKey,
        );
      if (!recovery) {
        return;
      }
      const { recovery: paused, persisted } = recoveryAccess.pauseSessionPlacementRecovery(
        recovery,
        error,
        pending?.persistRecovery ?? true,
      );
      resumeRecovery({
        input: {
          recovery: paused,
          persistRecovery: pending?.persistRecovery ?? true,
          mode: "recover",
          createdAt: pending?.createdAt ?? Date.now(),
          displayAttachments: pending?.displayAttachments,
        },
        persisted,
      });
    },
    retry(sessionKey) {
      if (!readyClient()) {
        return;
      }
      const pending = preRuntimeEntries.get(sessionKey)?.();
      if (pending || pendingStoredRecovery?.read(sessionKey)) {
        const loading = runtimeLoad;
        const error = loading?.error;
        if (isStaleChunkImportError(error)) {
          resumeRecovery();
          const stored = pendingStoredRecovery;
          if (!stored?.read(sessionKey)) {
            return;
          }
          void retryStaleChunkReloadWhenReachable({
            canReload: () => {
              stored.refresh();
              return (
                !disposed &&
                runtimeLoad === loading &&
                pendingStoredRecovery === stored &&
                Boolean(stored.read(sessionKey)) &&
                canReload()
              );
            },
          });
          return;
        }
        return resumeRecovery(pending, true);
      }
      runtime?.retry(sessionKey);
    },
    resumeRecovery,
    subscribe: (listener) => registerListener(listeners, listener),
    dispose() {
      stopGateway?.();
      stopRechecks.forEach((stop) => stop());
      stopReloadGuard();
      disposed = true;
      runtime?.dispose();
      runtime = undefined;
      preRuntimeEntries.clear();
      pendingStoredRecovery = undefined;
      listeners.clear();
    },
  };
}
