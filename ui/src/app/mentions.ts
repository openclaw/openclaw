import { ConnectErrorDetailCodes } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import type {
  MentionInboxItem,
  PluginNotificationItem,
} from "../../../packages/gateway-protocol/src/index.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import {
  GatewayRequestError,
  resolveGatewayErrorDetailCode,
} from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient, GatewayHelloOk } from "../api/gateway.ts";
import { formatUiError } from "../lib/format-error.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { showToast } from "../lib/toast.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";

type PersonalInboxSnapshot<Item> = {
  phase: "unavailable" | "loading" | "ready" | "error";
  items: readonly Item[];
  mutedPlugins: readonly { id: string; name: string }[];
  dismissing: readonly string[];
  error: string | null;
};

type PersonalInboxListResult<Item> = {
  gatewayInstanceId: string;
  revision: number;
  items: Item[];
  mutedPlugins?: { id: string; name: string }[];
};

type PersonalInboxSource = {
  list: "mentions.list" | "pluginNotifications.list";
  dismiss: "mentions.dismiss" | "pluginNotifications.dismiss";
  changed: "mentions.changed" | "pluginNotifications.changed";
  failed?: "mentions.failed";
  refreshOn?: readonly string[];
};

type PersonalInboxOptions = { connectionBootstrap?: ConnectionBootstrapCoordinator };

export function createMentionsCapability(
  gateway: ApplicationGateway,
  options?: PersonalInboxOptions,
) {
  return createPersonalInbox<MentionInboxItem>(
    gateway,
    {
      list: "mentions.list",
      dismiss: "mentions.dismiss",
      changed: "mentions.changed",
      failed: "mentions.failed",
    },
    options,
  );
}

export function createPluginNotificationsCapability(
  gateway: ApplicationGateway,
  options?: PersonalInboxOptions,
) {
  return createPersonalInbox<PluginNotificationItem>(
    gateway,
    {
      list: "pluginNotifications.list",
      dismiss: "pluginNotifications.dismiss",
      changed: "pluginNotifications.changed",
      refreshOn: ["plugins.changed", "plugins.controlUi.changed"],
    },
    options,
  );
}

export type MentionsCapability = ReturnType<typeof createMentionsCapability>;
export type PluginNotificationsCapability = ReturnType<typeof createPluginNotificationsCapability>;

type MentionConnection = {
  retired: boolean;
  client: GatewayBrowserClient;
  hello: GatewayHelloOk;
  connectionRevision: number;
  profileId: string;
  gatewayInstanceId: string;
  revision: number;
  requestedRevision: number;
  dismissing: Set<string>;
  refreshRequested: boolean;
  refreshPromise: Promise<void> | null;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryAttempt: number;
};

function createPersonalInbox<Item extends { id: string }>(
  gateway: ApplicationGateway,
  source: PersonalInboxSource,
  options: PersonalInboxOptions = {},
) {
  let snapshot: PersonalInboxSnapshot<Item> = {
    phase: "unavailable",
    items: [],
    mutedPlugins: [],
    dismissing: [],
    error: null,
  };
  let connection: MentionConnection | null = null;
  let disposed = false;
  const listeners = createChangeListeners();
  const publish = (patch: Partial<PersonalInboxSnapshot<Item>>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.publish();
  };
  const isCurrent = (owner: MentionConnection) =>
    !disposed &&
    connection === owner &&
    !owner.retired &&
    canCallGatewayMethod(gateway.snapshot, source.list, "operator.read") &&
    gateway.snapshot.client === owner.client &&
    gateway.snapshot.hello === owner.hello &&
    gateway.connectionRevision === owner.connectionRevision &&
    gateway.snapshot.selfUser?.identity?.id === owner.profileId;

  const requestSnapshot = async (
    owner: MentionConnection,
    method: PersonalInboxSource["list" | "dismiss"] | "pluginNotifications.mute",
    params: { ids?: readonly string[]; pluginId?: string; muted?: boolean },
  ) => {
    if (!isCurrent(owner)) {
      return;
    }
    try {
      const result = await owner.client.request<PersonalInboxListResult<Item>>(method, params);
      if (
        !isCurrent(owner) ||
        result.gatewayInstanceId !== owner.gatewayInstanceId ||
        result.revision < owner.revision
      ) {
        return;
      }
      owner.revision = result.revision;
      owner.refreshRequested &&= owner.requestedRevision > result.revision;
      owner.retryAttempt = 0;
      publish({
        phase: "ready",
        items: result.items,
        mutedPlugins: result.mutedPlugins ?? [],
        error: null,
      });
    } catch (error) {
      if (!isCurrent(owner)) {
        return;
      }
      const accessLost =
        error instanceof GatewayRequestError &&
        (error.gatewayCode === "FORBIDDEN" ||
          resolveGatewayErrorDetailCode(error) ===
            ConnectErrorDetailCodes.AUTHENTICATED_PROFILE_UNAVAILABLE);
      if (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE") {
        owner.refreshRequested = true;
        if (owner.retryTimer === undefined) {
          owner.retryTimer = setTimeout(
            () => {
              owner.retryTimer = undefined;
              void refreshAutomatically(owner);
            },
            resolveGatewayReadRetryDelayMs(error, owner.retryAttempt++),
          );
        }
      } else if (accessLost) {
        clearTimeout(owner.retryTimer);
        connection = null;
      }
      publish({
        phase: "error",
        error: formatUiError(error),
        ...(accessLost ? { items: [], mutedPlugins: [], dismissing: [] } : {}),
      });
    }
  };

  const refreshOwner = (owner: MentionConnection): Promise<void> => {
    if (!isCurrent(owner) || owner.retryTimer !== undefined) {
      return Promise.resolve();
    }
    if (owner.refreshPromise) {
      return owner.refreshPromise;
    }
    owner.refreshRequested = true;
    owner.refreshPromise = Promise.resolve().then(async () => {
      try {
        while (isCurrent(owner) && owner.retryTimer === undefined && owner.refreshRequested) {
          owner.refreshRequested = false;
          if (snapshot.phase !== "ready") {
            publish({ phase: "loading", error: null });
          }
          await requestSnapshot(owner, source.list, {});
        }
      } finally {
        owner.refreshPromise = null;
      }
    });
    return owner.refreshPromise;
  };

  const refreshAutomatically = (owner: MentionConnection): Promise<void> => {
    const hydrate = () => {
      if (!isCurrent(owner)) {
        return Promise.resolve();
      }
      if (owner.refreshPromise) {
        return owner.refreshPromise;
      }
      if (owner.revision >= 0 && !owner.refreshRequested) {
        return Promise.resolve();
      }
      return refreshOwner(owner);
    };
    return options.connectionBootstrap?.run(owner, hydrate, { background: true }) ?? hydrate();
  };

  const synchronize = () => {
    const next = gateway.snapshot;
    const profileId = next.selfUser?.identity?.id;
    const gatewayInstanceId = next.hello?.server?.bootId;
    if (connection && isCurrent(connection)) {
      return;
    }
    clearTimeout(connection?.retryTimer);
    if (connection) {
      connection.retired = true;
    }
    const sameIdentity =
      connection?.client === next.client &&
      connection?.connectionRevision === gateway.connectionRevision &&
      (!profileId || connection.profileId === profileId) &&
      (!gatewayInstanceId || connection.gatewayInstanceId === gatewayInstanceId);
    if (!disposed && next.phase !== "connected" && sameIdentity) {
      publish({ phase: "unavailable", dismissing: [], error: null });
      return;
    }
    if (
      !disposed &&
      sameIdentity &&
      next.selfUser === undefined &&
      canCallGatewayMethod(next, source.list, "operator.read")
    ) {
      publish({ phase: "loading", dismissing: [], error: null });
      return;
    }
    if (
      disposed ||
      next.phase !== "connected" ||
      !next.client ||
      !next.hello ||
      !profileId ||
      !gatewayInstanceId ||
      !canCallGatewayMethod(next, source.list, "operator.read")
    ) {
      connection = null;
      publish({
        phase: "unavailable",
        items: [],
        mutedPlugins: [],
        dismissing: [],
        error: null,
      });
      return;
    }
    const owner: MentionConnection = {
      retired: false,
      client: next.client,
      hello: next.hello,
      connectionRevision: gateway.connectionRevision,
      profileId,
      gatewayInstanceId,
      revision: -1,
      requestedRevision: -1,
      dismissing: new Set(),
      refreshRequested: false,
      refreshPromise: null,
      retryAttempt: 0,
    };
    connection = owner;
    publish({
      phase: "loading",
      ...(!sameIdentity ? { items: [], mutedPlugins: [] } : {}),
      dismissing: [],
      error: null,
    });
    if (!isCurrent(owner)) {
      return;
    }
    void refreshAutomatically(owner);
  };

  const stopEvents = gateway.subscribeEvents((event) => {
    const owner = connection;
    if (owner && isCurrent(owner) && source.refreshOn?.includes(event.event)) {
      owner.refreshRequested = true;
      void refreshAutomatically(owner);
      return;
    }
    const payload = asOptionalRecord(event.payload);
    if (!owner || !isCurrent(owner) || payload?.gatewayInstanceId !== owner.gatewayInstanceId) {
      return;
    }
    const message = readStringValue(payload.errorMessage);
    if (source.failed && event.event === source.failed && message && message.length <= 512) {
      showToast({ message, severity: "warning" });
    }
    const revision = payload.revision;
    if (
      event.event !== source.changed ||
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision <= Math.max(owner.revision, owner.requestedRevision)
    ) {
      return;
    }
    owner.requestedRevision = revision;
    owner.refreshRequested = true;
    void refreshAutomatically(owner);
  });
  const stopGateway = gateway.subscribe(synchronize);
  synchronize();

  return {
    get snapshot() {
      return snapshot;
    },
    refresh: () => {
      if (!connection) {
        synchronize();
      }
      return connection ? refreshOwner(connection) : Promise.resolve();
    },
    async dismiss(this: void, ids: readonly string[]) {
      const owner = connection;
      if (
        !owner ||
        !isCurrent(owner) ||
        !canCallGatewayMethod(gateway.snapshot, source.dismiss, "operator.read")
      ) {
        return;
      }
      const visibleIds = new Set(snapshot.items.map((item) => item.id));
      const pendingIds = [...new Set(ids)].filter(
        (id) => visibleIds.has(id) && !owner.dismissing.has(id),
      );
      if (!pendingIds.length) {
        return;
      }
      for (const id of pendingIds) {
        owner.dismissing.add(id);
      }
      publish({ dismissing: [...owner.dismissing], error: null });
      try {
        await requestSnapshot(owner, source.dismiss, { ids: pendingIds });
      } finally {
        for (const id of pendingIds) {
          owner.dismissing.delete(id);
        }
        if (isCurrent(owner)) {
          publish({ dismissing: [...owner.dismissing] });
        }
      }
    },
    async mutePlugin(this: void, pluginId: string, muted: boolean) {
      const owner = connection;
      if (owner) {
        await requestSnapshot(owner, "pluginNotifications.mute", { pluginId, muted });
      }
    },
    subscribe: listeners.subscribe,
    dispose() {
      disposed = true;
      clearTimeout(connection?.retryTimer);
      connection = null;
      stopGateway();
      stopEvents();
      listeners.clear();
    },
  };
}
