// Public single-use exchange for device-pairing join codes.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawConfig } from "../config/types.js";
import { redeemDevicePairingJoinCode } from "../infra/device-pairing-join-code.js";
import { isDevicePairingJoinCode } from "../pairing/join-code.js";
import { resolveConfiguredPairingPublicUrl } from "../pairing/setup-code.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN, type AuthRateLimiter } from "./auth-rate-limit.js";
import { sendJson } from "./http-common.js";
import { withSerializedRateLimitAttempt } from "./rate-limit-attempt-serialization.js";

export async function isDevicePairingJoinContextPath(
  contextPath: string,
  config: OpenClawConfig,
): Promise<boolean> {
  const endpoints = [resolveConfiguredPairingPublicUrl(config), config.gateway?.remote?.url];
  if (
    endpoints.some(
      (endpoint) => endpoint && URL.parse(endpoint)?.pathname.replace(/\/+$/u, "") === contextPath,
    )
  ) {
    return true;
  }
  const result = await executeExistingOpenClawStateRead(
    {},
    { type: "devicePairingJoin.hasContextPath", input: { contextPath, nowMs: Date.now() } },
    { current: true },
  );
  return result?.matches ?? false;
}

export async function handleDevicePairingJoinHttpRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  shortcode: string;
  clientIp: string | undefined;
  rateLimiter?: AuthRateLimiter;
}): Promise<boolean> {
  const parsed = URL.parse(params.req.url ?? "/", "http://localhost");
  params.res.setHeader("Cache-Control", "no-store");
  const validRequest =
    params.req.method === "GET" && !parsed?.search && isDevicePairingJoinCode(params.shortcode);
  let context: ReturnType<typeof captureOpenClawStateWorkerContext> | undefined;
  let captureFailure: { error: unknown } | undefined;
  if (validRequest) {
    try {
      context = captureOpenClawStateWorkerContext();
    } catch (error) {
      // Throttling still wins over storage failures on this public route.
      captureFailure = { error };
    }
  }

  await withSerializedRateLimitAttempt({
    ip: params.clientIp,
    scope: AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN,
    run: async () => {
      const rateCheck = params.rateLimiter?.check(
        params.clientIp,
        AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN,
      );
      if (rateCheck && !rateCheck.allowed) {
        if (rateCheck.retryAfterMs > 0) {
          params.res.setHeader("Retry-After", String(Math.ceil(rateCheck.retryAfterMs / 1000)));
        }
        sendJson(params.res, 429, { error: "rate_limited" });
        return;
      }

      if (captureFailure) {
        throw captureFailure.error;
      }
      const payload = validRequest
        ? await redeemDevicePairingJoinCode({ shortcode: params.shortcode, context })
        : null;
      if (!payload) {
        params.rateLimiter?.recordFailure(params.clientIp, AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN);
        sendJson(params.res, 404, { error: "not_found" });
        return;
      }

      params.rateLimiter?.reset(params.clientIp, AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN);
      sendJson(params.res, 200, payload);
    },
  });
  return true;
}
