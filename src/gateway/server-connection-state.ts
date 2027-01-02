import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getCurrentPluginMetadataSnapshotState } from "../plugins/current-plugin-metadata-state.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createChannelNotificationDestination } from "./channel-notification-destination.js";
import { isControlUiPluginAllowed } from "./control-ui-plugin-policy.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { createIosCompletionDestination } from "./ios-completion-push.js";
import { createMentionInbox } from "./mention-inbox.js";
import { authorizeOperatorScopesForRequiredScope } from "./method-scopes.js";
import { isProfileInvolvedInSession, isSameNotificationSession } from "./notification-authority.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { pluginNotificationIntent } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";
import { createPluginNotices, PLUGIN_SETUP_NOTICE_KEY } from "./plugin-notices.js";
import { createPluginNotifications } from "./plugin-notifications.js";
import { createPresenceRecipientProjection } from "./presence-projection.js";
import { hasEventScope, resolveBroadcastSessionScope } from "./server-broadcast-scopes.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import {
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} from "./server-chat-state.js";
import { GatewayConnectionWork } from "./server-connection-work.js";
import { WEBSOCKET_OPEN_READY_STATE } from "./server-constants.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import type { NodeSessionReadPrincipal } from "./server-node-session-runtime.js";
import { GatewayClientRegistry } from "./server/client-registry.js";
import { ConnectionSessionRows } from "./session-ancestor-references.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import { resolveSessionEventAgentScope } from "./session-request-agent.js";
import { prepareSessionRowSharing } from "./session-row-prepared-read.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { canReceiveSessionEvent } from "./session-sharing.js";
import type { SessionViewerPresenceDeclarations } from "./session-viewer-presence.js";

export function createGatewayConnectionState(params: {
  scheduler: GatewayScheduler;
  bootId: string;
  resolveGatewayContext?: GatewayContextResolver;
  cfg: import("../config/config.js").OpenClawConfig;
  getRuntimeConfig?: () => import("../config/config.js").OpenClawConfig;
}) {
  const loadRuntimeConfig = params.getRuntimeConfig ?? (() => params.cfg);
  let sessionRowProjection: SessionRowProjection | undefined;
  const connectionRows = new WeakMap<GatewayClient, ConnectionSessionRows>();
  const clients = new GatewayClientRegistry(undefined, (client) => {
    connectionRows.get(client)?.clear("close");
    connectionRows.delete(client);
    client.presenceSnapshot = undefined;
  });
  const forgetConnectionAncestors = (connId: string) => {
    const client = clients.getByConnectionId(connId);
    if (client) {
      connectionRows.get(client)?.clearAncestors();
    }
  };
  const clearConnectionRows = () => {
    const histories = new Map<object, object>();
    for (const client of clients) {
      connectionRows.get(client)?.clear("projection", histories);
    }
  };
  const clearAncestors = () => {
    const histories = new Map<object, object>();
    for (const client of clients) {
      connectionRows.get(client)?.clearAncestors(histories);
    }
  };
  const forgetAncestor = (key: string) => {
    const histories = new Map<object, object>();
    for (const client of clients) {
      connectionRows.get(client)?.forget(key, histories);
    }
  };
  const isConnectionActive = (connId: string, expectedClient?: GatewayClient) => {
    const client = clients.getByConnectionId(connId);
    return Boolean(
      client &&
      (!expectedClient || client === expectedClient) &&
      !client.invalidated &&
      !client.connectionSignal?.aborted,
    );
  };
  const sessionEventSubscribers = createSessionEventSubscriberRegistry(
    isConnectionActive,
    forgetConnectionAncestors,
  );
  const sessionMessageSubscribers = createSessionMessageSubscriberRegistry(
    isConnectionActive,
    forgetConnectionAncestors,
  );
  sessionMessageSubscribers.onChange((key, connId) => {
    if (
      sessionEventSubscribers.getAll().has(connId) ||
      sessionMessageSubscribers.get(key).has(connId)
    ) {
      return;
    }
    const client = clients.getByConnectionId(connId);
    const references = client && connectionRows.get(client);
    if (references) {
      const agentId = resolveSessionEventAgentScope(loadRuntimeConfig(), key)?.[1];
      references.retire(key, agentId);
      if (agentId && key === `agent:${agentId}:global`) {
        references.retire("global", agentId);
      }
    }
  });
  let sessionViewers: SessionViewerPresenceDeclarations | undefined;
  const isSessionViewedByProfile = (profileId: string, sessionKey: string) =>
    sessionViewers?.isViewedByProfile(profileId, sessionKey) === true;
  const notifications = createNotificationDelivery(
    [
      createChannelNotificationDestination({
        getRuntimeConfig: loadRuntimeConfig,
        isViewedByProfile: isSessionViewedByProfile,
        getSessionRowProjection: () => sessionRowProjection,
      }),
      createIosCompletionDestination(
        loadRuntimeConfig,
        (deviceId, sessionKey) => sessionViewers?.isViewedOnDevice(deviceId, sessionKey) === true,
      ),
      createWebPushNotificationDestination(
        loadRuntimeConfig,
        {
          isViewedOnDevice: (deviceId, sessionKey) =>
            sessionViewers?.isViewedOnDevice(deviceId, sessionKey) === true,
        },
        () => sessionRowProjection,
      ),
    ],
    createNotificationSummarizer({ getRuntimeConfig: loadRuntimeConfig }),
  );
  const canReceiveProjectedSessionEvent = (
    client: GatewayClient,
    sessionKeys: readonly string[],
    agentId?: string,
    event?: string,
    payload?: unknown,
  ): boolean => {
    if (
      event === "chat.send_timing" &&
      !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.CHAT_SEND_TIMING)
    ) {
      return false;
    }
    try {
      const projection = sessionRowProjection;
      if (!projection) {
        return false;
      }
      const cfg = loadRuntimeConfig();
      const policyConfig = projection.getPolicyConfig();
      return canReceiveSessionEvent({
        cfg,
        policyConfig,
        client,
        sessionKeys,
        agentId,
        event,
        payload,
        prepared: {
          sharing: () => prepareSessionRowSharing(policyConfig, client),
          target: (key, owner) => {
            const scope = resolveSessionEventAgentScope(cfg, key, owner);
            return scope?.[1] ? projection.sharingTarget({ key, agentId: scope[1] }) : null;
          },
        },
      });
    } catch {
      return false;
    }
  };
  const gatewayBroadcaster = createGatewayBroadcaster({
    clients,
    preparePresenceProjection: (presence) =>
      createPresenceRecipientProjection({
        cfg: loadRuntimeConfig(),
        presence,
        projection: sessionRowProjection,
      }),
    sessionMessageSubscribers,
    onSessionDeliveryLost: (client) => {
      if (hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS)) {
        connectionRows.get(client)?.clear("delivery-lost");
      }
    },
    canReceiveSessionEvent: canReceiveProjectedSessionEvent,
    prepareSessionEventProjection(event, payload, eventScope) {
      const projection = sessionRowProjection;
      if (!projection) {
        return undefined;
      }
      return (
        eventScope.prepareSessionProjection ??
        prepareSessionEventProjection(projection, undefined, { reuseEnvelope: true })
      )(event, payload, eventScope, {
        isCurrentProjection: (owner) => owner === sessionRowProjection,
        resolveAgentScope: (key, agentId) =>
          resolveSessionEventAgentScope(loadRuntimeConfig(), key, agentId),
        forgetAncestors: (key) => {
          if (key !== undefined) {
            forgetAncestor(key);
          } else {
            clearAncestors();
          }
        },
        references: (client) => {
          let references = connectionRows.get(client);
          if (!references) {
            references = new ConnectionSessionRows();
            connectionRows.set(client, references);
          }
          return references;
        },
        createRunProjector: () =>
          createVisibleActiveSessionRunProjector(
            projection.state.rowContext.projectedAgentRuns,
            undefined,
            params.resolveGatewayContext,
            projection.physicalPaths,
          ),
      });
    },
    onBroadcast: (event, payload, opts) => {
      if (event === "plugins.changed" || event === "plugins.controlUi.changed") {
        pluginNotifications.refreshViews();
        void pluginNotices.announce();
      }
      return notifications.handleEvent(
        event,
        payload,
        opts
          ? {
              agentId: opts.agentId,
              sessionKeys: opts.sessionKeys,
              notificationRun: opts.notificationRun,
              questionPending: opts.questionPending,
              ordinaryQuestionNotice: opts.ordinaryQuestionNotice,
            }
          : undefined,
      );
    },
  });
  const mentionInbox = createMentionInbox({
    scheduler: params.scheduler,
    gatewayInstanceId: params.bootId,
    getRuntimeConfig: loadRuntimeConfig,
    *getClients() {
      for (const client of clients) {
        if (
          !client.invalidated &&
          client.socket.readyState === WEBSOCKET_OPEN_READY_STATE &&
          (client.connect.role ?? "operator") === "operator"
        ) {
          yield client;
        }
      }
    },
    broadcastToConnIds: gatewayBroadcaster.broadcastToConnIds,
    onMentionCreated: notifications.deliverMention,
  });
  const pluginNotifications = createPluginNotifications({
    gatewayInstanceId: params.bootId,
    getClients: () => clients,
    broadcastToConnIds: gatewayBroadcaster.broadcastToConnIds,
    readPluginName: (pluginId) => {
      const plugin = getActivePluginRegistry()?.plugins.find((entry) => entry.id === pluginId);
      return plugin?.enabled && plugin.status === "loaded" && isControlUiPluginAllowed(plugin)
        ? plugin.name || plugin.id
        : undefined;
    },
    hasScopes: (client, scopes) =>
      scopes.every(
        (scope) =>
          authorizeOperatorScopesForRequiredScope(scope, client.connect.scopes ?? []).allowed,
      ),
    canSeeSession: (client, sessionKey, agentId) =>
      canReceiveProjectedSessionEvent(
        client,
        [sessionKey],
        agentId,
        "pluginNotifications.changed",
        undefined,
      ),
    isInvolved: (profileId, sessionKey, agentId) => {
      const cfg = loadRuntimeConfig();
      const scope = resolveSessionEventAgentScope(cfg, sessionKey, agentId);
      const entry = scope?.[1]
        ? sessionRowProjection?.sharingTarget({ key: sessionKey, agentId: scope[1] })?.entry
        : undefined;
      return Boolean(
        entry &&
        isProfileInvolvedInSession(entry, cfg, profileId, (id) => {
          const profile = resolveCurrentUserProfileDisplay(id);
          return profile.kind === "resolved" ? profile.profileId : undefined;
        }),
      );
    },
    canonicalProfileId: (profileId) => {
      const profile = resolveCurrentUserProfileDisplay(profileId);
      return profile.kind === "resolved" ? profile.profileId : profileId;
    },
    isSameSession: (audience, changed) =>
      isSameNotificationSession(loadRuntimeConfig(), audience, changed),
    resolveAgentId: ({ sessionKey, agentId }) =>
      resolveSessionEventAgentScope(loadRuntimeConfig(), sessionKey, agentId)?.[1] ?? agentId,
    onAlert: (alert) => notifications.deliver(pluginNotificationIntent(alert)),
    onClearMissing: (pluginId, key) => {
      if (key === PLUGIN_SETUP_NOTICE_KEY) {
        pluginNotices.setupCleared(pluginId);
      }
    },
  });
  const pluginNotices = createPluginNotices({
    readSources: () => {
      const manifests = getCurrentPluginMetadataSnapshotState().snapshot?.byPluginId;
      const registry = getActivePluginRegistry();
      if (!manifests || !registry) {
        return undefined;
      }
      const active = new Set(
        registry.plugins.flatMap((plugin) =>
          plugin.enabled && plugin.status === "loaded" ? [plugin.id] : [],
        ),
      );
      return [...manifests.values()].map((manifest) => ({
        id: manifest.id,
        version: manifest.packageVersion ?? manifest.version ?? "",
        bundled: manifest.origin === "bundled",
        active: active.has(manifest.id),
        notices: manifest.notices,
      }));
    },
    publish: pluginNotifications.publish,
  });
  const agentRunSeq = new Map<string, number>();
  const dedupe = new Map<string, import("./server-shared.js").DedupeEntry>();
  const chatRunState = createChatRunState(isConnectionActive);
  const chatRunRegistry = chatRunState.registry;
  const addChatRun = chatRunRegistry.add;
  const removeChatRun = chatRunRegistry.remove;
  const toolEventRecipients = chatRunState.toolEventRecipients;

  return {
    getSessionRowProjection: () => sessionRowProjection,
    attachSessionRowProjection(this: void, projection: SessionRowProjection) {
      sessionRowProjection = projection;
      clearConnectionRows();
      const unsubscribe = sessionChanges.subscribeFacts((change) => {
        if (!("all" in change) && change.scope === "acp") {
          return;
        }
        if ("all" in change) {
          clearAncestors();
        } else if (change.facts?.kind === "removed") {
          const key = change.sessionKey;
          const agentId = resolveSessionEventAgentScope(
            loadRuntimeConfig(),
            key,
            change.agentId,
          )?.[1];
          const histories = new Map<object, object>();
          for (const client of clients) {
            connectionRows.get(client)?.retire(key, agentId, histories);
          }
        } else if (change.factsInvalidated || (change.facts && change.facts.kind !== "unchanged")) {
          forgetAncestor(change.sessionKey);
        }
      });
      return () => {
        unsubscribe();
        if (sessionRowProjection === projection) {
          sessionRowProjection = undefined;
          clearConnectionRows();
        }
      };
    },
    attachSessionViewerPresence(this: void, declarations: SessionViewerPresenceDeclarations) {
      sessionViewers = declarations;
    },
    clients,
    captureNodeSessionRead: (
      nodeId: string,
      sessionKey: string,
    ): NodeSessionReadPrincipal | undefined => {
      for (const client of clients) {
        if (client.connect.role !== "operator" || client.connect.device?.id !== nodeId) {
          continue;
        }
        const canReceive: NodeSessionReadPrincipal = (event, payload, opts) => {
          const { sessionKeys, agentId } = resolveBroadcastSessionScope(
            payload,
            opts?.sessionKeys,
            opts?.agentId,
          );
          return (
            isConnectionActive(client.connId, client) &&
            client.socket.readyState === WEBSOCKET_OPEN_READY_STATE &&
            hasEventScope(client, event, undefined, {
              hasSessionReadContext: () => sessionKeys.length > 0,
            }) &&
            canReceiveProjectedSessionEvent(client, sessionKeys, agentId, event, payload)
          );
        };
        if (canReceive("chat", { sessionKey })) {
          return canReceive;
        }
      }
      return undefined;
    },
    deliverNotification: notifications.deliver,
    deliverConfirmedNotification: notifications.deliverConfirmed,
    isSessionViewedByProfile,
    forgetConnectionAncestors,
    connectionWork: new GatewayConnectionWork(),
    mentionInbox,
    pluginNotifications: {
      ...pluginNotifications,
      dispose: async () => {
        await Promise.all([pluginNotices.dispose(), pluginNotifications.dispose()]);
      },
    },
    isConnectionActive,
    ...gatewayBroadcaster,
    agentRunSeq,
    dedupe,
    chatRunState,
    addChatRun,
    removeChatRun,
    toolEventRecipients,
    sessionEventSubscribers,
    sessionMessageSubscribers,
  };
}
