import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  canonicalizeWebhookRouteKey,
  resolveRequestClientIp,
  type FixedWindowRateLimiter,
} from "openclaw/plugin-sdk/webhook-ingress";
import {
  readJsonWebhookBodyOrReject,
  runDetachedWebhookWork,
  type WebhookInFlightLimiter,
} from "openclaw/plugin-sdk/webhook-request-guards";
import {
  resolveWebhookTargetWithAuthOrReject,
  withResolvedWebhookRequestPipeline,
} from "openclaw/plugin-sdk/webhook-targets";
import { verifyGoogleChatRequest } from "./auth.js";
import { parseGoogleChatInboundPayload as normalizeGoogleChatInboundPayload } from "./monitor-event.js";
import type { WebhookTarget } from "./monitor-types.js";
import type { GoogleChatEvent } from "./types.js";

function extractBearerToken(header: unknown): string {
  const authHeader = Array.isArray(header)
    ? typeof header[0] === "string"
      ? header[0]
      : ""
    : typeof header === "string"
      ? header
      : "";
  return normalizeLowercaseStringOrEmpty(authHeader).startsWith("bearer ")
    ? authHeader.slice("bearer ".length).trim()
    : "";
}

const ADD_ON_PREAUTH_MAX_BYTES = 16 * 1024;
const ADD_ON_PREAUTH_TIMEOUT_MS = 3_000;
const GOOGLECHAT_WEBHOOK_ACCEPTED_HEADER = "x-openclaw-delivery-accepted";
const GOOGLECHAT_WEBHOOK_ACCEPTED_VALUE = "durable";

type GoogleChatWebhookAuthRejection = {
  target: WebhookTarget;
  reason: string;
};

function logGoogleChatWebhookAuthRejections(rejections: GoogleChatWebhookAuthRejection[]): void {
  for (const rejection of rejections) {
    rejection.target.runtime.log?.(
      `[${rejection.target.account.accountId}] Google Chat webhook auth rejected: ${rejection.reason}`,
    );
  }
}

async function resolveGoogleChatWebhookTargetWithAuthOrReject(params: {
  targets: readonly WebhookTarget[];
  res: ServerResponse;
  bearer: string;
}): Promise<WebhookTarget | null> {
  const rejections: GoogleChatWebhookAuthRejection[] = [];
  let verifiedTargetCount = 0;
  const selectedTarget = await resolveWebhookTargetWithAuthOrReject({
    targets: params.targets,
    res: params.res,
    isMatch: async (target) => {
      const verification = await verifyGoogleChatRequest({
        bearer: params.bearer,
        cfg: target.config,
        audienceType: target.audienceType,
        audience: target.audience,
        expectedAddOnPrincipal: target.account.config.appPrincipal,
      });
      if (verification.ok) {
        verifiedTargetCount += 1;
        return true;
      }
      rejections.push({ target, reason: verification.reason ?? "unknown" });
      return false;
    },
  });
  if (!selectedTarget && verifiedTargetCount === 0) {
    logGoogleChatWebhookAuthRejections(rejections);
  }
  return selectedTarget;
}

export function warnAppPrincipalMisconfiguration(params: {
  accountId: string;
  audienceType?: string;
  appPrincipal?: string | null;
  log?: (message: string) => void;
}): void {
  if (params.audienceType !== "app-url") {
    return;
  }
  const principal = params.appPrincipal?.trim();
  if (!principal) {
    params.log?.(
      `[${params.accountId}] appPrincipal is missing for audienceType "app-url"; add-on token verification will fail. Set appPrincipal to the numeric OAuth 2.0 client ID (uniqueId, 21 digits), not an email.`,
    );
  } else if (principal.includes("@")) {
    params.log?.(
      `[${params.accountId}] appPrincipal "${principal}" looks like an email address. Set appPrincipal to the numeric OAuth 2.0 client ID (uniqueId, 21 digits), not an email.`,
    );
  }
}

export function createGoogleChatWebhookRequestHandler(params: {
  webhookTargets: Map<string, WebhookTarget[]>;
  webhookRateLimiter: FixedWindowRateLimiter;
  webhookInFlightLimiter: WebhookInFlightLimiter;
  processEvent: (event: GoogleChatEvent, target: WebhookTarget) => Promise<void>;
}): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = canonicalizeWebhookRouteKey(new URL(req.url ?? "/", "http://localhost").pathname);
    const config = params.webhookTargets.get(path)?.[0]?.config;
    const clientIp =
      resolveRequestClientIp(
        req,
        config?.gateway?.trustedProxies,
        config?.gateway?.allowRealIpFallback === true,
      ) ?? "unknown";

    return await withResolvedWebhookRequestPipeline({
      req,
      res,
      targetsByPath: params.webhookTargets,
      allowMethods: ["POST"],
      requireJsonContentType: true,
      rateLimiter: params.webhookRateLimiter,
      rateLimitKey: `${path}:${clientIp}`,
      inFlightLimiter: params.webhookInFlightLimiter,
      handle: async ({ targets }) => {
        const headerBearer = extractBearerToken(req.headers.authorization);
        let selectedTarget: WebhookTarget | null = null;
        if (headerBearer) {
          selectedTarget = await resolveGoogleChatWebhookTargetWithAuthOrReject({
            targets,
            res,
            bearer: headerBearer,
          });
          if (!selectedTarget) {
            return true;
          }
        }
        const body = await readJsonWebhookBodyOrReject({
          req,
          res,
          profile: headerBearer ? "post-auth" : "pre-auth",
          ...(headerBearer
            ? { timeoutMs: resolveTimeoutMs("webhook.body.post-auth", 30_000) }
            : {
                maxBytes: ADD_ON_PREAUTH_MAX_BYTES,
                timeoutMs: Math.min(
                  ADD_ON_PREAUTH_TIMEOUT_MS,
                  resolveTimeoutMs("plugin.googlechat.webhook-read", ADD_ON_PREAUTH_TIMEOUT_MS),
                ),
              }),
          emptyObjectOnEmpty: false,
          invalidJsonMessage: "invalid payload",
        });
        if (!body.ok) {
          return true;
        }
        const raw = body.value;
        if (!isRecord(raw)) {
          res.statusCode = 400;
          res.end("invalid payload");
          return true;
        }
        if (!headerBearer) {
          const addOnBearerToken =
            isRecord(raw.commonEventObject) &&
            raw.commonEventObject.hostApp === "CHAT" &&
            isRecord(raw.authorizationEventObject) &&
            typeof raw.authorizationEventObject.systemIdToken === "string"
              ? raw.authorizationEventObject.systemIdToken.trim()
              : "";
          if (!addOnBearerToken) {
            logGoogleChatWebhookAuthRejections(
              targets.map((target) => ({ target, reason: "missing token" })),
            );
            res.statusCode = 401;
            res.end("unauthorized");
            return true;
          }

          selectedTarget = await resolveGoogleChatWebhookTargetWithAuthOrReject({
            targets,
            res,
            bearer: addOnBearerToken,
          });
        }
        if (!selectedTarget) {
          return true;
        }

        const dispatchTarget = selectedTarget;
        dispatchTarget.statusSink?.({ lastInboundAt: Date.now() });
        try {
          const admission = await dispatchTarget.ingress.receive(raw);
          if (admission.kind === "invalid") {
            res.statusCode = 400;
            res.end("invalid payload");
            return true;
          }
          if (admission.kind === "ignored") {
            let event: GoogleChatEvent;
            try {
              event = normalizeGoogleChatInboundPayload(raw);
            } catch {
              res.statusCode = 400;
              res.end("invalid payload");
              return true;
            }
            void runDetachedWebhookWork(() => params.processEvent(event, dispatchTarget)).catch(
              (err: unknown) => {
                dispatchTarget.runtime.error?.(
                  `[${dispatchTarget.account.accountId}] Google Chat webhook failed: ${String(err)}`,
                );
              },
            );
          }
          if (admission.kind === "durable") {
            res.setHeader(GOOGLECHAT_WEBHOOK_ACCEPTED_HEADER, GOOGLECHAT_WEBHOOK_ACCEPTED_VALUE);
          }
        } catch (error) {
          dispatchTarget.runtime.error?.(
            `[${dispatchTarget.account.accountId}] Google Chat durable admission failed: ${String(error)}`,
          );
          res.statusCode = 503;
          res.end("failed to persist event");
          return true;
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end("{}");
        return true;
      },
    });
  };
}
