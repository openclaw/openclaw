import { randomUUID } from "node:crypto";
import https from "node:https";
import type { LookupFunction } from "node:net";
import path from "node:path";
import { expectDefined, normalizeOptionalString } from "@openclaw/normalization-core";
import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { shouldUseEnvHttpProxyForUrl } from "./net/proxy-env.js";
import {
  assertHostnameAllowedWithPolicy,
  resolvePinnedHostnameWithPolicy,
  SsrFBlockedError,
  type SsrFPolicy,
} from "./net/ssrf.js";
import { pathMayExistSync } from "./path-existence.js";
import {
  WebPushSubscriptionBindingError,
  deleteBoundWebPushSubscription,
  deleteWebPushSubscriptionIfCurrent,
  hashWebPushEndpoint,
  hasBoundWebPushSubscriptions,
  insertVapidKeyPairIfAbsent,
  isValidWebPushEndpoint,
  isValidWebPushKey,
  readPersistedVapidKeyPair,
  upsertWebPushSubscription,
  setWebPushSubscriptionPreferences,
  DEFAULT_WEB_PUSH_VAPID_SUBJECT,
  type VapidKeyPair,
  type WebPushSubscription,
  type WebPushMutationGuard,
  withBoundWebPushSubscriptions,
} from "./push-web-store.js";

export type WebPushSendResult = {
  ok: boolean;
  subscriptionId: string;
  statusCode?: number;
  error?: string;
};

const log = createSubsystemLogger("gateway/web-push");
const vapidHeaders = new Map<string, { Authorization: string }>();

const LEGACY_WEB_PUSH_PATHS = ["push/web-push-subscriptions.json", "push/vapid-keys.json"] as const;

type WebPushRuntime = typeof import("web-push");
type WebPushRuntimeModule = WebPushRuntime & { default?: WebPushRuntime };
type WebPushDeliveryOptions = Pick<
  NonNullable<Parameters<WebPushRuntime["sendNotification"]>[2]>,
  "TTL" | "timeout" | "topic" | "urgency"
>;

export {
  WebPushSubscriptionBindingError,
  hasBoundWebPushSubscriptions,
  setWebPushSubscriptionPreferences,
};
export type { BoundWebPushSubscription } from "./push-web-store.js";
export {
  getWebPushEventBindings,
  deleteWebPushApprovalDeliveryTargets,
  listTerminalWebPushApprovalDeliveryIds,
  listWebPushApprovalDeliveryTargets,
  prepareWebPushApprovalDeliveries,
  withBoundWebPushSubscriptions,
  withBoundWebPushSubscriptionByEndpoint,
} from "./push-web-store.js";

const loadWebPushRuntime = createLazyRuntimeModule(() =>
  import("web-push").then((mod: WebPushRuntimeModule) => mod.default ?? mod),
);

const WEB_PUSH_ENDPOINT_POLICY: SsrFPolicy = { allowRfc2544BenchmarkRange: true };

const WEB_PUSH_ENDPOINT_HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/u;

function assertWebPushEndpointAllowed(endpoint: string): void {
  const { hostname } = new URL(endpoint);
  if (!WEB_PUSH_ENDPOINT_HOST.test(hostname)) {
    throw new SsrFBlockedError(`Invalid push endpoint host: ${hostname}`);
  }
  assertHostnameAllowedWithPolicy(hostname, WEB_PUSH_ENDPOINT_POLICY);
}

const lookupWebPushEndpoint: LookupFunction = (hostname, options, callback) => {
  void resolvePinnedHostnameWithPolicy(hostname, { policy: WEB_PUSH_ENDPOINT_POLICY }).then(
    (pinned) => pinned.lookup(pinned.hostname, options, callback),
    (error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (extractErrorCode(failure) && !failure.message.includes(hostname)) {
        failure.message = `${failure.message} ${hostname}`;
      }
      callback(failure, "", 4);
    },
  );
};

const WEB_PUSH_IDLE_SOCKET_TIMEOUT_MS = 15_000;

const webPushEndpointAgent = new https.Agent({
  keepAlive: true,
  timeout: WEB_PUSH_IDLE_SOCKET_TIMEOUT_MS,
  lookup: lookupWebPushEndpoint,
});

function assertLegacyWebPushMigrationComplete(baseDir?: string): void {
  const stateDir = baseDir ?? resolveStateDir();
  const pendingLegacyPath = LEGACY_WEB_PUSH_PATHS.find((relativePath) => {
    const sourcePath = path.join(stateDir, relativePath);
    return pathMayExistSync(sourcePath) || pathMayExistSync(`${sourcePath}.doctor-importing`);
  });
  if (pendingLegacyPath) {
    throw new Error(
      `legacy Web Push state requires migration; run \`openclaw doctor --fix\` before using Web Push`,
    );
  }
}

export function resolveVapidKeys(
  baseDir: string | undefined,
  options: { readOnly: true },
): Promise<VapidKeyPair | undefined>;
export function resolveVapidKeys(baseDir?: string): Promise<VapidKeyPair>;
export async function resolveVapidKeys(
  baseDir?: string,
  options?: { readOnly: true },
): Promise<VapidKeyPair | undefined> {
  assertLegacyWebPushMigrationComplete(baseDir);

  const envPublic = normalizeOptionalString(process.env.OPENCLAW_VAPID_PUBLIC_KEY);
  const envPrivate = normalizeOptionalString(process.env.OPENCLAW_VAPID_PRIVATE_KEY);
  if (envPublic && envPrivate) {
    return {
      publicKey: envPublic,
      privateKey: envPrivate,
      subject: resolveVapidSubjectFromEnv(),
    };
  }

  const existing = await readPersistedVapidKeyPair(baseDir);
  if (existing) {
    return { ...existing, subject: resolveVapidSubjectFromEnv() };
  }

  if (options?.readOnly) {
    return undefined;
  }
  const webPush = await loadWebPushRuntime();
  const keys = webPush.generateVAPIDKeys();
  const pair = await insertVapidKeyPairIfAbsent({
    candidate: {
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: resolveVapidSubjectFromEnv(),
    },
    stateDir: baseDir,
  });
  return { ...pair, subject: resolveVapidSubjectFromEnv() };
}

function resolveVapidSubjectFromEnv(): string {
  return (
    normalizeOptionalString(process.env.OPENCLAW_VAPID_SUBJECT) ?? DEFAULT_WEB_PUSH_VAPID_SUBJECT
  );
}

type RegisterWebPushParams = Pick<
  Parameters<typeof upsertWebPushSubscription>[0],
  "endpoint" | "keys" | "binding" | "guard"
> & {
  baseDir?: string;
};

export async function registerWebPushSubscription(
  params: RegisterWebPushParams,
): Promise<WebPushSubscription> {
  const { endpoint, keys, baseDir } = params;

  if (!isValidWebPushEndpoint(endpoint)) {
    throw new Error("invalid push subscription endpoint: must be an HTTPS URL under 2048 chars");
  }
  assertWebPushEndpointAllowed(endpoint);
  if (!isValidWebPushKey(keys.p256dh) || !isValidWebPushKey(keys.auth)) {
    throw new Error("invalid push subscription keys: must be non-empty strings under 512 chars");
  }
  assertLegacyWebPushMigrationComplete(baseDir);

  return upsertWebPushSubscription({
    endpointHash: hashWebPushEndpoint(endpoint),
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    binding: params.binding,
    guard: params.guard,
    candidateSubscriptionId: randomUUID(),
    nowMs: Date.now(),
    stateDir: baseDir,
  });
}

/** Deletes the subscriptions that these OpenClaw ID devices registered. */
export async function deleteWebPushSubscriptionsOfPeers(
  peerKeys: readonly string[],
  stateDir?: string,
): Promise<void> {
  const ended = await withBoundWebPushSubscriptions(stateDir, (subscriptions) => ({
    start: async () =>
      subscriptions.filter(
        ({ openclawIdPrincipal }) =>
          openclawIdPrincipal && peerKeys.includes(openclawIdPrincipal.peerKey),
      ),
  }));
  await Promise.all(
    (ended ?? []).map((subscription) =>
      deleteWebPushSubscriptionIfCurrent({
        endpointHash: hashWebPushEndpoint(subscription.endpoint),
        subscription,
        stateDir,
      }),
    ),
  );
}

export async function clearBoundWebPushSubscription(params: {
  endpoint: string;
  expectedDeviceId: string;
  expectedUserProfileId: string | null;
  baseDir?: string;
  guard?: WebPushMutationGuard;
}): Promise<boolean> {
  assertLegacyWebPushMigrationComplete(params.baseDir);
  return deleteBoundWebPushSubscription({
    ...params,
    endpointHash: hashWebPushEndpoint(params.endpoint),
    stateDir: params.baseDir,
  });
}

type WebPushPayload = {
  title: string;
  body?: string;
  ordinaryQuestion?: boolean;
  renotify?: boolean;
  tag?: string;
  url?: string;
  icon?: string;
};

type PreparedWebPushNotificationParams = {
  subscriptions: readonly WebPushSubscription[];
  payload: WebPushPayload;
  deliveryOptions?: WebPushDeliveryOptions;
};

export async function prepareWebPushNotificationSender(
  baseDir?: string,
): Promise<(params: PreparedWebPushNotificationParams) => Promise<WebPushSendResult[]>> {
  assertLegacyWebPushMigrationComplete(baseDir);
  const vapidKeys = await resolveVapidKeys(baseDir);
  const webPush = await loadWebPushRuntime();
  return async (params) => {
    const { subscriptions, payload: requestedPayload, deliveryOptions } = params;
    const payload = requestedPayload.ordinaryQuestion
      ? { ...requestedPayload, vapidPublicKey: vapidKeys.publicKey }
      : requestedPayload;
    if (subscriptions.length === 0) {
      return [];
    }

    const mapped: WebPushSendResult[] = await Promise.all(
      subscriptions.map(async (subscription): Promise<WebPushSendResult> => {
        const pushSubscription = {
          endpoint: subscription.endpoint,
          keys: {
            p256dh: subscription.keys.p256dh,
            auth: subscription.keys.auth,
          },
        };

        try {
          assertWebPushEndpointAllowed(subscription.endpoint);
          let encodedPayload = JSON.stringify(payload);
          if (payload.icon && Buffer.byteLength(encodedPayload) > 3_993) {
            const { icon: _icon, ...withoutIcon } = payload;
            encodedPayload = JSON.stringify(withoutIcon);
          }
          const expiration = (Math.floor(Date.now() / 3_600_000) + 12) * 3_600;
          const audience = new URL(subscription.endpoint).origin;
          const cacheKey = JSON.stringify([audience, vapidKeys, expiration]);
          let headers = vapidHeaders.get(cacheKey);
          if (!headers) {
            headers = webPush.getVapidHeaders(
              audience,
              vapidKeys.subject,
              vapidKeys.publicKey,
              vapidKeys.privateKey,
              "aes128gcm",
              expiration,
            );
            if (vapidHeaders.size >= 64) {
              vapidHeaders.delete(
                expectDefined(vapidHeaders.keys().next().value, "VAPID cache key"),
              );
            }
            vapidHeaders.set(cacheKey, headers);
          }
          const agent = shouldUseEnvHttpProxyForUrl(subscription.endpoint)
            ? undefined
            : webPushEndpointAgent;
          const result = await webPush.sendNotification(pushSubscription, encodedPayload, {
            ...deliveryOptions,
            headers,
            ...(agent ? { agent } : {}),
          });
          return {
            ok: true,
            subscriptionId: subscription.subscriptionId,
            statusCode: result.statusCode,
          };
        } catch (err: unknown) {
          const failure = isRecord(err) ? err : undefined;
          const statusCode =
            typeof failure?.statusCode === "number" ? failure.statusCode : undefined;
          const message = formatErrorMessage(err);
          log.warn("Web Push delivery failed", {
            subscriptionId: subscription.subscriptionId,
            endpointHost: new URL(subscription.endpoint).host,
            statusCode,
            error: message,
            errorName: readErrorName(err),
            errorCode: extractErrorCode(err),
            retry: false,
            subscriptionAction: statusCode === 404 || statusCode === 410 ? "prune" : "retain",
          });
          return {
            ok: false,
            subscriptionId: subscription.subscriptionId,
            statusCode,
            error: message,
          };
        }
      }),
    );

    const expiredSubscriptions = mapped.flatMap((result, i) =>
      !result.ok && (result.statusCode === 410 || result.statusCode === 404)
        ? [expectDefined(subscriptions[i], "push web sub")]
        : [],
    );

    for (const subscription of expiredSubscriptions) {
      try {
        assertLegacyWebPushMigrationComplete(baseDir);
        await deleteWebPushSubscriptionIfCurrent({
          endpointHash: hashWebPushEndpoint(subscription.endpoint),
          subscription,
          stateDir: baseDir,
        });
      } catch (error) {
        log.warn("Web Push expired subscription cleanup failed", {
          subscriptionId: subscription.subscriptionId,
          endpointHost: new URL(subscription.endpoint).host,
          error: formatErrorMessage(error),
          errorName: readErrorName(error),
          errorCode: extractErrorCode(error),
          retry: false,
        });
      }
    }

    return mapped;
  };
}
