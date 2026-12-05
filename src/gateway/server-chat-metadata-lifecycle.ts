import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionCostUsageNotifications } from "../infra/session-cost-usage-events.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isSessionStoreTopologyChange, sessionChanges } from "../sessions/session-row-changes.js";
import type { SessionCostUsagePublication } from "../shared/usage-types.js";
import { modelSelectionPoliciesMatch } from "./operator-model-presentation.js";
import { onOperatorRolePolicyChanged } from "./operator-role-policy.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import type { GatewaySidecarStopOwner } from "./server-sidecar-owners.js";
import { invalidateSharedReadResponses } from "./shared-read-responses.js";

type GatewayLogger = ReturnType<typeof createSubsystemLogger>;

const USAGE_NOTIFICATION_INTERVAL_MS = 500;
const AVAILABILITY_REFRESH_INTERVAL_MS = 500;

/** A committed auth change remains successful even if its best-effort UI notification fails. */
export function broadcastChatMetadataChanged(
  context: Pick<GatewayRequestContext, "broadcast" | "logGateway">,
  payload: Partial<SessionCostUsagePublication> & {
    modelSelectionChanged?: boolean;
    modelCatalogChanged?: boolean;
    modelCatalogStatusChanged?: true;
    authChanged?: boolean;
    commandsChanged?: false;
  } = {},
): void {
  try {
    context.broadcast("chat.metadata.changed", payload, { dropIfSlow: true });
  } catch {
    context.logGateway.warn("chat metadata change notification failed");
  }
}

export async function createGatewayChatMetadataLifecycle(params: {
  getConfig: () => OpenClawConfig;
  log: GatewayLogger;
  getPluginMetadataSnapshot?: () => PluginMetadataSnapshot | undefined;
}) {
  let context: GatewayRequestContext | undefined;
  let preparedModelRuntimeState: "unobserved" | "available" | "unavailable" = "unobserved";
  let availabilityTimer: ReturnType<typeof setTimeout> | undefined;
  const { createGatewayChatMetadataRuntime } =
    await import("./server-methods/chat-metadata-runtime.js");
  const { ChatMetadataSnapshotUnavailableError } =
    await import("./server-methods/chat-metadata-facts.js");
  const runtime = createGatewayChatMetadataRuntime({
    getConfig: params.getConfig,
    getContext: () => {
      if (!context) {
        throw new Error("gateway request context is unavailable during chat metadata preparation");
      }
      return context;
    },
    onChanged: (change) => {
      if (context) {
        broadcastChatMetadataChanged(context, change);
      }
    },
    log: params.log,
  });
  const refreshLogged = (notifyIfUnchanged = false) => {
    void runtime.refresh({ notifyIfUnchanged }).catch((error: unknown) => {
      params.log.warn(`chat metadata refresh failed: ${String(error)}`);
    });
  };
  const refreshForSubordinateChange = (notifyIfUnchanged = false, availabilityOnly = false) => {
    if (context) {
      invalidateSharedReadResponses(context.broadcast, "chat.metadata.changed");
    }
    // Config, auth and skill facts follow the prepared model owner. During replacement the
    // publication event owns the one catch-up refresh after every related fact is committed.
    if (preparedModelRuntimeState === "available") {
      if (availabilityOnly) {
        // Reads observe the current auth revision immediately; notification bursts share a window.
        availabilityTimer ??= setTimeout(() => {
          availabilityTimer = undefined;
          // A replacement or failure owns the next publication once availability was revoked.
          if (preparedModelRuntimeState === "available") {
            refreshLogged();
          }
        }, AVAILABILITY_REFRESH_INTERVAL_MS).unref();
        return;
      }
      clearTimeout(availabilityTimer);
      availabilityTimer = undefined;
      // The metadata owner compares captured facts before fencing changed generations.
      // Unrelated workspace events and repeated catalog statuses must not discard its cache.
      refreshLogged(notifyIfUnchanged);
    }
  };
  const registerRefreshListeners = async (): Promise<() => void> => {
    const [
      { registerRuntimeAuthProfileStoreMutationListener },
      { registerPreparedModelRuntimePublicationListener },
      { registerSkillsChangeListener },
      { isOpenClawAgentDatabaseRegistryChange },
    ] = await Promise.all([
      import("../agents/auth-profiles/runtime-snapshots.js"),
      import("../agents/prepared-model-runtime.js"),
      import("../skills/runtime/refresh.js"),
      import("../state/openclaw-agent-db-registry-listing.js"),
    ]);
    const unregisterPreparedModelRuntimePublication =
      registerPreparedModelRuntimePublicationListener((event) => {
        if (event.phase === "catalog-observation") {
          if (context) {
            invalidateSharedReadResponses(context.broadcast, "chat.metadata.changed");
            broadcastChatMetadataChanged(context, {
              agentId: event.agentId,
              modelCatalogChanged: true,
              authChanged: false,
              commandsChanged: false,
            });
          }
          return;
        }
        if (
          event.phase === "catalog-status" ||
          (event.phase === "catalog-published" &&
            event.modelFactsChanged === false &&
            !event.refreshStatusChanged)
        ) {
          if (context) {
            invalidateSharedReadResponses(context.broadcast, "chat.metadata.changed");
          }
          return;
        }
        if (event.phase === "catalog-published" || event.phase === "catalog-failed") {
          refreshForSubordinateChange(
            event.phase === "catalog-published" && event.refreshStatusChanged === true,
          );
          return;
        }
        if (context) {
          invalidateSharedReadResponses(context.broadcast, "chat.metadata.changed");
        }
        if (event.phase === "invalidated") {
          // Initial catch-up may already be building an owner published before attachment.
          // Later invalidations preserve the existing replacement wait or terminal failure.
          if (preparedModelRuntimeState !== "unavailable") {
            runtime.invalidate();
          }
          preparedModelRuntimeState = "unavailable";
          return;
        }
        if (event.phase === "failed") {
          preparedModelRuntimeState = "unavailable";
          runtime.fail(event.error);
          return;
        }
        preparedModelRuntimeState = "available";
        refreshLogged();
      });
    const unregisterSkillsChange = registerSkillsChangeListener((event) => {
      if (event.reason !== "watch-available") {
        refreshForSubordinateChange();
      }
    });
    const unregisterRuntimeAuthProfileStoreMutation =
      registerRuntimeAuthProfileStoreMutationListener((event) => {
        refreshForSubordinateChange(false, event.availabilityOnly);
      });
    const unregisterTopology = sessionChanges.subscribeProjection((change) => {
      // Metadata follows read admission, not registration of physical stores. The
      // projection receives the original commit; display notifications omit its provenance.
      if (isSessionStoreTopologyChange(change) && !isOpenClawAgentDatabaseRegistryChange(change)) {
        refreshForSubordinateChange();
      }
    });
    return () => {
      clearTimeout(availabilityTimer);
      availabilityTimer = undefined;
      unregisterTopology();
      unregisterRuntimeAuthProfileStoreMutation();
      unregisterPreparedModelRuntimePublication();
      unregisterSkillsChange();
    };
  };

  return {
    attachContext: async (
      next: GatewayRequestContext,
      publishSidecars: GatewaySidecarStopOwner["publish"],
    ) => {
      context = next;
      let selectionConfig = next.getCommittedRuntimeConfig?.() ?? params.getConfig();
      const unregister = await registerRefreshListeners();
      const pendingUsage = new Map<string, SessionCostUsagePublication>();
      let usageTimer: ReturnType<typeof setTimeout> | undefined;
      const broadcastUsage = (publication: SessionCostUsagePublication) => {
        broadcastChatMetadataChanged(next, {
          ...publication,
          modelCatalogChanged: false,
          authChanged: false,
          commandsChanged: false,
        });
      };
      const flushUsage = () => {
        clearTimeout(usageTimer);
        usageTimer = undefined;
        for (const publication of pendingUsage.values()) {
          broadcastUsage(publication);
        }
        pendingUsage.clear();
      };
      sessionCostUsageNotifications.onUpdated = (publication) => {
        if (publication.usageRefreshFailed) {
          // Clients retain the last successful commit separately from the latest failure.
          const pending = pendingUsage.get(publication.agentId);
          if (pending) {
            pendingUsage.delete(publication.agentId);
            broadcastUsage(pending);
          }
          broadcastUsage(publication);
          return;
        }
        pendingUsage.set(publication.agentId, publication);
        // Worker batches settle on different ticks. Keep one bounded window, never a debounce.
        usageTimer ??= setTimeout(flushUsage, USAGE_NOTIFICATION_INTERVAL_MS).unref();
      };
      const unregisterRolePolicy = onOperatorRolePolicyChanged((change) => {
        if (change.kind === "config" && change.context === next && context === next) {
          const config = next.getCommittedRuntimeConfig?.() ?? params.getConfig();
          const unchanged = modelSelectionPoliciesMatch(
            selectionConfig,
            config,
            params.getPluginMetadataSnapshot?.(),
          );
          selectionConfig = config;
          if (!unchanged) {
            broadcastChatMetadataChanged(next, {
              modelSelectionChanged: true,
              commandsChanged: false,
            });
          }
          refreshForSubordinateChange();
        }
      });
      publishSidecars({
        name: "chat-metadata",
        stop: async () => {
          sessionCostUsageNotifications.onUpdated = () => {};
          clearTimeout(usageTimer);
          pendingUsage.clear();
          unregisterRolePolicy();
          unregister();
          await runtime.stop();
        },
      });
      // Publications that complete before listener registration would otherwise be missed.
      // During ordinary startup the owner is published after attachment, so an unavailable
      // snapshot here is expected and the publication listener performs the first refresh.
      await runtime.refresh().then(
        () => {
          if (preparedModelRuntimeState === "unobserved") {
            preparedModelRuntimeState = "available";
          }
        },
        (error: unknown) => {
          if (!(error instanceof ChatMetadataSnapshotUnavailableError)) {
            if (preparedModelRuntimeState === "unobserved") {
              preparedModelRuntimeState = "available";
            }
            params.log.warn(`chat metadata catch-up refresh failed: ${String(error)}`);
          }
        },
      );
    },
    read: async (readParams: Parameters<typeof runtime.read>[0]) => {
      const { ensureGatewayPreparedModelRuntimeReady } =
        await import("../agents/prepared-model-runtime.js");
      readParams.assertCurrent?.();
      await ensureGatewayPreparedModelRuntimeReady({ agentId: readParams.agentId });
      readParams.assertCurrent?.();
      return await runtime.read(readParams);
    },
    readModelsList: runtime.readModelsList,
    readStartup: runtime.readStartup,
    refresh: runtime.refresh,
  };
}
