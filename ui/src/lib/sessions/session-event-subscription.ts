import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { formatUiError } from "../format-error.ts";
import { isAgentDatabaseInspectionPendingError } from "../gateway-availability.ts";
import type { SessionConnectionScope } from "./session-types.ts";

export function createSessionEventSubscriptionOwner(params: {
  eventSessionKeys: () => string[] | undefined;
  invalidateRoster: () => void;
  retainDescriptions: (keys: ReadonlySet<string>) => void;
  catchUpKeyReaders: (keys?: ReadonlySet<string>) => void;
  isCurrent: (scope: SessionConnectionScope) => boolean;
  onError: (
    scope: SessionConnectionScope,
    error: string | null,
    coverageRestored?: boolean,
  ) => void;
  retryDelayMs: (error: unknown) => number | null;
}) {
  let scope: SessionConnectionScope | null = null;
  let sent: string | null = null;
  let limited = false;
  let covered: Set<string> | undefined = new Set();
  let pending: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const synchronize = (afterPending = false) => {
    const owner = scope;
    if (!owner || !params.isCurrent(owner) || pending) {
      return;
    }
    const eventSessionKeys = params.eventSessionKeys();
    const demand = JSON.stringify(eventSessionKeys ?? null);
    if (sent === demand) {
      return;
    }
    const next = eventSessionKeys && new Set(eventSessionKeys);
    if (covered && (sent !== null || afterPending)) {
      params.retainDescriptions(covered);
    }
    if (next) {
      params.retainDescriptions(next);
    }
    const lostCoverage = sent === "null";
    limited ||= eventSessionKeys !== undefined;
    sent = demand;
    clearRetry();
    const request = (async () => {
      try {
        const response = await owner.client.request<{
          subscribed?: boolean;
        }>("sessions.subscribe", eventSessionKeys ? { eventSessionKeys } : {}, {
          timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
        });
        if (!params.isCurrent(owner)) {
          return;
        }
        if (response?.subscribed !== true) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Gateway did not activate the session event subscription",
            retryable: true,
          });
        }
        const previous = covered;
        covered = next;
        const restored = limited && !eventSessionKeys;
        limited = eventSessionKeys !== undefined;
        params.onError(owner, null, restored && afterPending);
        if (afterPending && previous && (eventSessionKeys || restored) && params.isCurrent(owner)) {
          params.catchUpKeyReaders(
            eventSessionKeys && new Set(eventSessionKeys.filter((key) => !previous.has(key))),
          );
        }
      } catch (error) {
        if (!params.isCurrent(owner)) {
          return;
        }
        covered = new Set();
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
          owner,
          isAgentDatabaseInspectionPendingError(failure) ? null : formatUiError(failure),
        );
        const delayMs = params.retryDelayMs(failure);
        if (delayMs === null || !params.isCurrent(owner)) {
          return;
        }
        // A retired connection must never revive an observer on its replacement.
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          if (params.isCurrent(owner)) {
            sent = null;
            synchronize(true);
          }
        }, delayMs);
      }
    })().finally(() => {
      if (pending === request) {
        pending = null;
        synchronize(true);
      }
    });
    pending = request;
    if (lostCoverage) {
      params.invalidateRoster();
    }
  };

  const reset = () => {
    // The connection owner retires its scope before reset or disposal.
    sent = null;
    limited = false;
    covered = new Set();
    scope = null;
    pending = null;
    clearRetry();
  };

  return {
    start(current: SessionConnectionScope) {
      scope = current;
      synchronize();
    },
    synchronize,
    reset,
    dispose: reset,
  };
}
