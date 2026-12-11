import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { formatUiError } from "../format-error.ts";
import { isAgentDatabaseInspectionPendingError } from "../gateway-availability.ts";
import type { SessionConnectionScope } from "./session-types.ts";

/** Keeps one acknowledged broad session observer alive for its connection generation. */
export function createSessionEventSubscriptionOwner(params: {
  deferRebind?: () => boolean;
  eventParams?: () => { eventSessionKeys?: string[] };
  isCurrent: (scope: SessionConnectionScope) => boolean;
  onError: (scope: SessionConnectionScope, error: string | null) => void;
  retryDelayMs: (error: unknown) => number | null;
}) {
  let confirmed: SessionConnectionScope | null = null;
  let confirmedKey: string | undefined;
  let pending: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const ensure = (scope: SessionConnectionScope): Promise<void> => {
    const payload = params.eventParams?.() ?? {};
    const key = JSON.stringify(payload);
    if (
      confirmedKey === key &&
      confirmed?.client === scope.client &&
      confirmed.epoch === scope.epoch
    ) {
      return Promise.resolve();
    }
    if (confirmed && params.deferRebind?.()) {
      return Promise.resolve();
    }
    if (pending) {
      return pending;
    }
    clearRetry();
    const request = (async () => {
      try {
        const response = await scope.client.request<{
          subscribed?: boolean;
        }>("sessions.subscribe", payload, { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS });
        if (!params.isCurrent(scope)) {
          return;
        }
        if (response?.subscribed !== true) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Gateway did not activate the session event subscription",
            retryable: true,
          });
        }
        confirmed = scope;
        confirmedKey = key;
        params.onError(scope, null);
      } catch (error) {
        if (!params.isCurrent(scope)) {
          return;
        }
        // A connected transport can outlive an application acknowledgement.
        // Only this idempotent observer turns its typed deadline into a retry.
        const failure =
          error instanceof GatewayProtocolRequestTimeoutError
            ? new GatewayRequestError({
                code: error.code,
                message: error.message,
                retryable: true,
              })
            : error;
        params.onError(
          scope,
          isAgentDatabaseInspectionPendingError(failure) ? null : formatUiError(failure),
        );
        const delayMs = params.retryDelayMs(failure);
        if (delayMs === null || !params.isCurrent(scope)) {
          return;
        }
        // A retired connection must never revive an observer on its replacement.
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          if (params.isCurrent(scope)) {
            void ensure(scope);
          }
        }, delayMs);
      }
    })().finally(() => {
      if (pending === request) {
        pending = null;
        if (params.isCurrent(scope) && JSON.stringify(params.eventParams?.() ?? {}) !== key) {
          void ensure(scope);
        }
      }
    });
    pending = request;
    return request;
  };

  const reset = () => {
    // The connection owner retires its scope before reset or disposal.
    confirmed = null;
    pending = null;
    clearRetry();
  };

  return { ensure, reset, dispose: reset };
}
