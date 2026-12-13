import { createHash, randomUUID } from "node:crypto";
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
import { webPushCompletionInput } from "../shared/web-push-completion.js";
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
  listWebPushSubscriptions,
  withWebPushSubscriptions,
  readPersistedVapidKeyPair,
  upsertWebPushSubscription,
  setWebPushSubscriptionPreferences,
  DEFAULT_WEB_PUSH_VAPID_SUBJECT,
  type VapidKeyPair,
  type WebPushSubscription,
  type WebPushMutationGuard,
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

// Browsers subscribe on public push services. Fake-IP proxy stacks (Clash, Surge, sing-box)
// answer DNS from 198.18.0.0/15, so that range stays reachable.
const WEB_PUSH_ENDPOINT_POLICY: SsrFPolicy = { allowRfc2544BenchmarkRange: true };

// web-push reads the host with the legacy url.parse(), which can end it earlier than the
// WHATWG parser. Plain DNS names and IP literals parse the same way in both.
const WEB_PUSH_ENDPOINT_HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/u;

function assertWebPushEndpointAllowed(endpoint: string): void {
  const { hostname } = new URL(endpoint);
  if (!WEB_PUSH_ENDPOINT_HOST.test(hostname)) {
    throw new SsrFBlockedError(`Invalid push endpoint host: ${hostname}`);
  }
  assertHostnameAllowedWithPolicy(hostname, WEB_PUSH_ENDPOINT_POLICY);
}

// Connect to the address the policy checked, so a DNS change after the check cannot move it.
const lookupWebPushEndpoint: LookupFunction = (hostname, options, callback) => {
  void resolvePinnedHostnameWithPolicy(hostname, { policy: WEB_PUSH_ENDPOINT_POLICY }).then(
    (pinned) => pinned.lookup(pinned.hostname, options, callback),
    (error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      // DNS errors from the pinned resolver omit the name that Node's own lookup reports.
      if (extractErrorCode(failure) && !failure.message.includes(hostname)) {
        failure.message = `${failure.message} ${hostname}`;
      }
      callback(failure, "", 4);
    },
  );
};

const webPushEndpointAgent = new https.Agent({ keepAlive: true, lookup: lookupWebPushEndpoint });

// Production callers run under the Gateway's lifetime state/config lock. Doctor must
// acquire those same locks before claiming legacy files, so this check remains stable
// through the following SQLite operation or asynchronous delivery fan-out.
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

export async function resolveVapidKeys(baseDir?: string): Promise<VapidKeyPair> {
  assertLegacyWebPushMigrationComplete(baseDir);

  // Env vars take precedence — allows operators to share a stable VAPID
  // identity across multiple gateway instances.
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

  // Generation can race across gateway processes. SQLite selects one durable
  // identity, then every contender returns that committed keypair.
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
  completion?: import("../shared/web-push-completion.js").WebPushCompletion & { profileId: string };
  title: string;
  body?: string;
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

/** Prepares transport state so callers can perform final authorization immediately before send. */
export async function prepareWebPushNotificationSender(
  baseDir?: string,
): Promise<(params: PreparedWebPushNotificationParams) => Promise<WebPushSendResult[]>> {
  assertLegacyWebPushMigrationComplete(baseDir);
  const vapidKeys = await resolveVapidKeys(baseDir);
  const webPush = await loadWebPushRuntime();
  return async (params) => {
    const { subscriptions, payload, deliveryOptions } = params;
    if (subscriptions.length === 0) {
      return [];
    }

    const { completion, ...notification } = payload;
    let boundedNotification = notification;
    let encodedPayload = JSON.stringify(boundedNotification);
    // RFC 8291 leaves 3993 plaintext bytes within the mandatory 4096-byte push limit.
    if (boundedNotification.icon && Buffer.byteLength(encodedPayload) > 3_993) {
      const { icon: _icon, ...withoutIcon } = boundedNotification;
      boundedNotification = withoutIcon;
      encodedPayload = JSON.stringify(boundedNotification);
    }
    if (completion) {
      const withCompletion = JSON.stringify({
        ...boundedNotification,
        completion: {
          v: 1,
          key: createHash("sha256")
            .update(webPushCompletionInput(completion, completion.profileId))
            .digest("hex"),
        },
      });
      if (Buffer.byteLength(withCompletion) <= 3_993) {
        encodedPayload = withCompletion;
      }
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
          // Refresh hourly, with 11–12 hours remaining for push-service clock skew.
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
            // Bound identities, origins and expired buckets without a maintenance timer.
            if (vapidHeaders.size >= 64) {
              vapidHeaders.delete(
                expectDefined(vapidHeaders.keys().next().value, "VAPID cache key"),
              );
            }
            vapidHeaders.set(cacheKey, headers);
          }
          // Mirror the guarded fetch: a proxy that carries the request resolves the name, so
          // the pre-DNS host check is the gate and the transport stays Node's global agent
          // (routed by NODE_USE_ENV_PROXY or the managed proxy). Direct sends pin the address.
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

    // Clean up expired subscriptions (HTTP 410 Gone or 404 Not Found) per Web Push spec.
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
        // Keep completed results: retrying this batch would duplicate successful sends.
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

export async function broadcastWebPush(
  payload: WebPushPayload,
  baseDir?: string,
): Promise<WebPushSendResult[]> {
  assertLegacyWebPushMigrationComplete(baseDir);
  const subscriptions = await listWebPushSubscriptions(baseDir);
  if (subscriptions.length === 0) {
    return [];
  }
  const subscriptionIds = new Set(subscriptions.map((entry) => entry.subscriptionId));
  const send = await prepareWebPushNotificationSender(baseDir);
  return (
    (await withWebPushSubscriptions(baseDir, (current) => ({
      start: () =>
        send({
          subscriptions: current.filter((entry) => subscriptionIds.has(entry.subscriptionId)),
          payload,
        }),
    }))) ?? []
  );
}
