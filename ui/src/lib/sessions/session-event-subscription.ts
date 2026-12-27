import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { formatUiError } from "../format-error.ts";
import { isAgentDatabaseInspectionPendingError } from "../gateway-availability.ts";
import { resolveUiTimeoutMs } from "../ui-timeouts.ts";
import type { SessionConnectionScope } from "./session-types.ts";

export function createSessionEventSubscriptionOwner(params: {
  isCurrent: (scope: SessionConnectionScope) => boolean;
  schedule: (scope: SessionConnectionScope, task: () => Promise<void>) => Promise<void>;
  onError: (scope: SessionConnectionScope, error: string | null) => void;
  retryDelayMs: (error: unknown) => number | null;
}) {
  let confirmed: SessionConnectionScope | null = null;
  let pending: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const ensure = (scope: SessionConnectionScope): Promise<void> => {
    if (confirmed?.client === scope.client && confirmed.epoch === scope.epoch) {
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
        }>(
          "sessions.subscribe",
          {},
          {
            timeoutMs: resolveUiTimeoutMs(
              "ui.sessions.event-subscribe",
              DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
            ),
          },
        );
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
        params.onError(scope, null);
      } catch (error) {
        if (!params.isCurrent(scope)) {
          return;
        }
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
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          if (params.isCurrent(scope)) {
            void params.schedule(scope, () => ensure(scope));
          }
        }, delayMs);
      }
    })().finally(() => {
      if (pending === request) {
        pending = null;
      }
    });
    pending = request;
    return request;
  };

  const reset = () => {
    confirmed = null;
    pending = null;
    clearRetry();
  };

  return { ensure, reset, dispose: reset };
}
