import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import type {
  WebPushDevicePreferences,
  WebPushNotificationPreferences,
} from "../../../packages/gateway-protocol/src/schema/push.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { readErrorDisplayOverride, UserFacingError } from "../lib/connection-error.ts";
import { t } from "../lib/local-error-catalog.ts";
import { listen } from "../lib/reactive/listener.ts";
import { showToast } from "../lib/toast.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { openClawIdDocumentConfig } from "./openclaw-id-document.ts";
import { requestQuestionGateway } from "./question-prompt-client.ts";
import { isQuestionNotFoundError } from "./question-prompt.ts";
import { readWebPushAccess, type WebPushAccess } from "./web-push-access.ts";

const SW_READY_TIMEOUT = 10_000;

const WEB_PUSH_USER_PREFERENCES_KEY = "notifications.web.v1";

type WebPushReconcileResult =
  | { state: "missing" }
  | { state: "registered"; subscription: PushSubscription }
  | { state: "vapid-mismatch"; error: string };

export type WebPushSubscriptionState = WebPushReconcileResult["state"] | "unknown" | "local";

export type WebPushPreferencesResult = {
  durableIdentity: boolean;
  vapidPublicKey?: string;
  user: WebPushNotificationPreferences;
  device: WebPushDevicePreferences;
  effective: WebPushNotificationPreferences & { enabled: boolean; label: string };
};

export type WebPushAgentSelection = { state: "pending" | "failed"; agentIds?: string[] };
type PreferenceScope = "user" | "device";

export type WebPushCapabilityAction =
  | { kind: "enable"; origin?: "composer" }
  | { kind: "disable" | "test" }
  | {
      kind: "set";
      scope: PreferenceScope;
      field?: "agentIds";
      preferences: WebPushNotificationPreferences | WebPushDevicePreferences;
    };

export type WebPushCapabilityPatch = Partial<WebPushAccess> & {
  agentSelections?: Partial<Record<PreferenceScope, WebPushAgentSelection>>;
  error?: string | null;
  read?: Promise<unknown>;
  permission?: NotificationPermission | "unsupported";
  supported?: boolean;
  subscription?: WebPushSubscriptionState;
  preferences?: WebPushPreferencesResult | null;
};

export type WebPushCapabilityRuntime = {
  readonly pending: boolean;
  run: (action: WebPushCapabilityAction) => Promise<void>;
  dispose: () => void;
};

type WebPushClient = Pick<GatewayBrowserClient, "request"> & {
  canReadPreferences: () => boolean;
  assertCanManage: () => void;
};

function webPushClient(
  gateway: ApplicationGateway,
  client: GatewayBrowserClient,
  onWrite?: () => void,
): WebPushClient {
  const profileId = gateway.snapshot.selfUser?.id;
  const access = () => {
    if (
      gateway.snapshot.phase !== "connected" ||
      gateway.snapshot.client !== client ||
      gateway.snapshot.selfUser?.id !== profileId
    ) {
      throw new UserFacingError(t("notificationErrors.gatewayChanged"));
    }
    return readWebPushAccess(gateway.snapshot);
  };
  const assertCanManage = () => {
    if (!access().canManage) {
      throw new UserFacingError(t("notificationErrors.manageDenied"));
    }
  };
  return {
    assertCanManage,
    canReadPreferences: () => access().canReadPreferences,
    request(...args) {
      const [method] = args;
      if (method === "push.web.preferences.get") {
        if (!access().canReadPreferences) {
          throw new UserFacingError(t("notificationErrors.readDenied"));
        }
      } else {
        assertCanManage();
      }
      if (
        method === "push.web.subscribe" ||
        method === "push.web.unsubscribe" ||
        method === "push.web.preferences.set"
      ) {
        onWrite?.();
      }
      return client.request(...args);
    },
  };
}

export async function getExistingSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

async function resolveGatewayVapidPublicKey(
  client: Pick<GatewayBrowserClient, "request">,
): Promise<Uint8Array> {
  const { vapidPublicKey } = await client.request<{ vapidPublicKey: string }>(
    "push.web.vapidPublicKey",
    {},
  );
  if (!vapidPublicKey) {
    throw new UserFacingError(t("notificationErrors.vapidKey"));
  }
  const padding = "=".repeat((4 - (vapidPublicKey.length % 4)) % 4);
  const base64 = (vapidPublicKey + padding).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

async function registerPushSubscription(
  client: Pick<GatewayBrowserClient, "request">,
  subscription: PushSubscription,
  vapidPublicKey: Uint8Array,
): Promise<WebPushReconcileResult> {
  const applicationServerKey = subscription.options.applicationServerKey;
  const currentKey = applicationServerKey ? new Uint8Array(applicationServerKey) : null;
  if (
    !currentKey ||
    currentKey.length !== vapidPublicKey.length ||
    !currentKey.every((value, index) => value === vapidPublicKey[index])
  ) {
    await client
      .request("push.web.unsubscribe", { endpoint: subscription.endpoint })
      .catch(() => undefined);
    return { state: "vapid-mismatch", error: t("notificationErrors.vapidMismatch") };
  }
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    throw new Error("Invalid push subscription from browser");
  }
  await client.request("push.web.subscribe", {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  });
  return { state: "registered", subscription };
}

async function resolveWebPushCapabilityPatch(
  client: WebPushClient,
  result: WebPushReconcileResult,
): Promise<WebPushCapabilityPatch> {
  return {
    subscription: result.state,
    preferences:
      result.state === "registered" && client.canReadPreferences()
        ? await getWebPushPreferences(client, result.subscription)
        : null,
    error: result.state === "vapid-mismatch" ? result.error : null,
  };
}

async function reconcileWebPushCapability(
  client: WebPushClient,
  canManage: boolean,
  publish: (patch: WebPushCapabilityPatch) => void,
): Promise<WebPushCapabilityPatch> {
  const subscription =
    openClawIdDocumentConfig() && Notification.permission !== "granted"
      ? null
      : await getExistingSubscription();
  if (subscription && !canManage) {
    publish({ subscription: "local" });
    return {
      subscription: "local",
      preferences: client.canReadPreferences()
        ? await getWebPushPreferences(client, subscription)
        : null,
      error: null,
    };
  }
  const result = subscription
    ? await registerPushSubscription(
        client,
        subscription,
        await resolveGatewayVapidPublicKey(client),
      )
    : ({ state: "missing" } as const);
  return await resolveWebPushCapabilityPatch(client, result);
}

export function createWebPushCapabilityRuntime(params: {
  connectionBootstrap?: ConnectionBootstrapCoordinator;
  gateway: ApplicationGateway;
  publish: (patch: WebPushCapabilityPatch) => void;
}): WebPushCapabilityRuntime {
  let operation: Promise<void> | null = null;
  let connectedClient: GatewayBrowserClient | null = null;
  let profileId: string | undefined;
  let lastAccess: WebPushAccess | null = null;
  let disposed = false;
  let pendingRead: PromiseWithResolvers<void> | undefined;
  let scope = Promise.withResolvers<void>();
  let agentSelections: WebPushCapabilityPatch["agentSelections"];
  const reconcileQuestionNotifications = (resolvedId?: string) => {
    const client = params.gateway.snapshot.client;
    if (!client || params.gateway.snapshot.phase !== "connected") {
      return;
    }
    const admitted = scope;
    void (async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      const notifications = ((await registration?.getNotifications()) ?? []).flatMap(
        (notification) => {
          const data = notification.data;
          if (
            !isRecord(data) ||
            data.ordinaryQuestion !== true ||
            typeof data.url !== "string" ||
            typeof data.vapidPublicKey !== "string" ||
            !data.vapidPublicKey
          ) {
            return [];
          }
          const encodedId = /^ask\/([^/?#]+)(?:#.*)?$/u.exec(data.url)?.[1];
          if (!encodedId) {
            return [];
          }
          try {
            const id = decodeURIComponent(encodedId);
            return resolvedId !== undefined && resolvedId !== id
              ? []
              : [{ notification, id, vapidPublicKey: data.vapidPublicKey }];
          } catch {
            return [];
          }
        },
      );
      if (notifications.length === 0) {
        return;
      }
      const subscription = await registration?.pushManager?.getSubscription();
      if (!subscription) {
        return;
      }
      const owner = await getWebPushPreferences(client, subscription);
      await Promise.all(
        notifications.map(async ({ notification, id, vapidPublicKey }) => {
          if (owner.vapidPublicKey !== vapidPublicKey) {
            return;
          }
          const resolved =
            resolvedId !== undefined ||
            (await requestQuestionGateway(client, "question.get", { id }).then(
              (result) => result.question.status !== "pending",
              isQuestionNotFoundError,
            ));
          if (resolved && !disposed && admitted === scope) {
            notification.close();
          }
        }),
      );
    })().catch(() => {});
  };
  const onQuestionNotification = (event: MessageEvent<unknown>) => {
    if (isRecord(event.data) && event.data.type === "openclaw:question-notification") {
      reconcileQuestionNotifications();
    }
  };
  const stopQuestionNotifications = listen(
    navigator.serviceWorker,
    "message",
    onQuestionNotification,
  );
  const retire = () => {
    pendingRead?.resolve();
    pendingRead = undefined;
  };
  const reconcile = (client: GatewayBrowserClient, queued = false) => {
    retire();
    const completion = (pendingRead = Promise.withResolvers<void>());
    const current = () => pendingRead === completion;
    const publish = (patch: WebPushCapabilityPatch) => {
      if (current()) {
        params.publish(patch);
      }
    };
    const run = () => {
      if (!current()) {
        return Promise.resolve();
      }
      return reconcileWebPushCapability(
        webPushClient(params.gateway, client),
        readWebPushAccess(params.gateway.snapshot).canManage,
        publish,
      )
        .then(publish)
        .then(completion.resolve, completion.reject);
    };
    void completion.promise.catch(() => {});
    publish({ read: completion.promise });
    void (queued && params.connectionBootstrap
      ? params.connectionBootstrap.run("web-push-reconcile", run)
      : run());
  };
  const handleGateway = (snapshot: ApplicationGateway["snapshot"]) => {
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    const access = readWebPushAccess(snapshot);
    if (
      client === connectedClient &&
      snapshot.selfUser?.id === profileId &&
      access.canManage === lastAccess?.canManage &&
      access.canReadPreferences === lastAccess?.canReadPreferences
    ) {
      return;
    }
    const clientChanged = client !== connectedClient;
    connectedClient = client;
    profileId = snapshot.selfUser?.id;
    lastAccess = access;
    scope.resolve();
    scope = Promise.withResolvers<void>();
    retire();
    agentSelections = undefined;
    params.publish({
      agentSelections,
      subscription: "unknown",
      preferences: null,
      error: null,
      read: undefined,
    });
    if (client) {
      reconcileQuestionNotifications();
      reconcile(client, clientChanged);
    }
  };
  const stopGateway = params.gateway.subscribe(handleGateway);
  const stopEvents = params.gateway.subscribeEvents((event) => {
    const payload = event.payload;
    const client = params.gateway.snapshot.client;
    if (
      event.event === "question.resolved" &&
      isRecord(payload) &&
      typeof payload.id === "string"
    ) {
      reconcileQuestionNotifications(payload.id);
      return;
    }
    if (
      event.event !== "users.prefs.changed" ||
      !client ||
      !readWebPushAccess(params.gateway.snapshot).canReadPreferences ||
      !payload ||
      typeof payload !== "object" ||
      !params.gateway.snapshot.selfUser?.id ||
      !("keys" in payload) ||
      !Array.isArray(payload.keys) ||
      !payload.keys.includes(WEB_PUSH_USER_PREFERENCES_KEY)
    ) {
      return;
    }
    reconcile(client);
  });
  handleGateway(params.gateway.snapshot);
  return {
    get pending() {
      return operation !== null;
    },
    run(action) {
      const client = params.gateway.snapshot.client;
      if (!client || disposed) {
        return Promise.resolve();
      }
      const admitted = scope;
      const isCurrent = () => !disposed && admitted === scope;
      const selection =
        action.kind === "set" && action.field === "agentIds"
          ? {
              scope: action.scope,
              attempt: { state: "pending" as const, agentIds: action.preferences.agentIds },
            }
          : undefined;
      if (selection) {
        agentSelections = { ...agentSelections, [selection.scope]: selection.attempt };
      }
      const settleSelection = (state: "accepted" | "failed") => {
        if (selection && agentSelections?.[selection.scope] === selection.attempt) {
          agentSelections = {
            ...agentSelections,
            [selection.scope]: state === "failed" ? { ...selection.attempt, state } : undefined,
          };
        }
      };
      retire();
      let writeAttempted = false;
      const noteWrite = () => {
        writeAttempted = true;
      };
      const next = (operation?.catch(() => {}) ?? Promise.resolve())
        .then(async () => {
          if (!isCurrent()) {
            return;
          }
          const patch = await runWebPushCapabilityAction(
            webPushClient(params.gateway, client, noteWrite),
            action,
            noteWrite,
          );
          if (isCurrent()) {
            settleSelection("accepted");
            if (action.kind === "disable") {
              agentSelections = undefined;
            }
            params.publish({ ...patch, agentSelections });
          }
        })
        .finally(() => {
          if (operation === next) {
            operation = null;
            params.publish({
              permission: Notification.permission,
            });
          }
        });
      operation = next;
      params.publish({ read: undefined, error: null, agentSelections });
      const completion = Promise.race([next, admitted.promise]);
      void completion.catch((error: unknown) => {
        if (!isCurrent() || (action.kind === "enable" && action.origin === "composer")) {
          return;
        }
        if (selection) {
          settleSelection("failed");
          params.publish({ agentSelections });
        }
        const fallback = t(
          writeAttempted
            ? "notificationErrors.changeUnconfirmed"
            : action.kind === "test"
              ? "notificationErrors.testFailed"
              : "notificationErrors.changeFailed",
        );
        const message =
          !writeAttempted && error instanceof UserFacingError
            ? (readErrorDisplayOverride(error, fallback) ?? fallback)
            : fallback;
        showToast({ severity: "error", message });
      });
      return completion;
    },
    dispose() {
      disposed = true;
      scope.resolve();
      retire();
      stopGateway();
      stopEvents();
      stopQuestionNotifications();
    },
  };
}

export async function subscribeToWebPush(
  client: Pick<GatewayBrowserClient, "request">,
  assertCanManage: () => void,
  onWrite?: () => void,
): Promise<WebPushReconcileResult> {
  assertCanManage();
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new UserFacingError(
      permission === "denied"
        ? t("notificationErrors.permissionDenied")
        : t("notificationErrors.permission", { permission }),
    );
  }

  const registration = await raceWithTimeout(
    () => navigator.serviceWorker.ready,
    SW_READY_TIMEOUT,
    () => {
      throw new UserFacingError(t("notificationErrors.serviceWorkerTimeout"));
    },
  );
  const pushManager = registration.pushManager;
  if (!pushManager) {
    throw new UserFacingError(t("notificationErrors.unavailable"));
  }
  const vapidPublicKey = await resolveGatewayVapidPublicKey(client);
  const existingSubscription = await pushManager.getSubscription();
  if (existingSubscription) {
    return await registerPushSubscription(client, existingSubscription, vapidPublicKey);
  }
  assertCanManage();
  onWrite?.();
  const pushSubscription = await pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: vapidPublicKey.buffer as ArrayBuffer,
  });

  try {
    return await registerPushSubscription(client, pushSubscription, vapidPublicKey);
  } catch (error) {
    try {
      await pushSubscription.unsubscribe();
    } catch {}
    throw error;
  }
}

export async function unsubscribeFromWebPush(
  client: Pick<GatewayBrowserClient, "request">,
): Promise<void> {
  const subscription = await getExistingSubscription();
  if (!subscription) {
    return;
  }
  try {
    await client.request("push.web.unsubscribe", {
      endpoint: subscription.endpoint,
    });
  } catch {}
  await subscription.unsubscribe();
}

function getWebPushPreferences(
  client: Pick<WebPushClient, "request">,
  subscription: PushSubscription,
): Promise<WebPushPreferencesResult> {
  return client.request<WebPushPreferencesResult>("push.web.preferences.get", {
    endpoint: subscription.endpoint,
  });
}

async function runWebPushCapabilityAction(
  client: WebPushClient,
  action: WebPushCapabilityAction,
  onWrite: () => void,
): Promise<WebPushCapabilityPatch> {
  switch (action.kind) {
    case "enable":
      return await resolveWebPushCapabilityPatch(
        client,
        await subscribeToWebPush(client, client.assertCanManage, onWrite),
      );
    case "disable":
      await unsubscribeFromWebPush(client);
      return { subscription: "missing", preferences: null };
    case "test":
      await client.request("push.web.test", {});
      return {};
    case "set": {
      client.assertCanManage();
      const subscription = await getExistingSubscription();
      if (!subscription) {
        throw new UserFacingError(t("notificationErrors.enableFirst"));
      }
      await client.request("push.web.preferences.set", {
        endpoint: subscription.endpoint,
        scope: action.scope,
        preferences: action.preferences,
      });
      return { preferences: await getWebPushPreferences(client, subscription) };
    }
    default:
      return action satisfies never;
  }
}
