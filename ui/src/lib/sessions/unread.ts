import { ErrorCodes } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGatewayReadRetryDelayMs } from "../gateway-availability.ts";

export class SessionUnreadPatchGuard {
  private activeSessionKey = "";
  private activationObserved = false;
  private activationMarkedUnreadAt: number | undefined;
  private requested = false;
  private pending: object | null = null;
  private observedRead = false;
  private retryAt = 0;
  private failures = 0;

  beginActivation(activeSessionKey: string) {
    this.activeSessionKey = activeSessionKey.trim();
    this.activationObserved = false;
    this.activationMarkedUnreadAt = undefined;
    this.requested = false;
    this.pending = null;
    this.observedRead = false;
    this.retryAt = 0;
    this.failures = 0;
  }

  hasPendingPatch(sessionKey: string): boolean {
    return this.pending !== null && this.activeSessionKey === sessionKey.trim();
  }

  shouldPatch(
    activeSessionKey: string,
    unread: boolean | undefined,
    markedUnreadAt?: number | null,
  ): boolean {
    const key = activeSessionKey.trim();
    const marker = markedUnreadAt ?? undefined;
    if (key !== this.activeSessionKey) {
      this.beginActivation(key);
    }
    if (!key) {
      return false;
    }
    if (!this.activationObserved) {
      this.activationObserved = true;
      this.activationMarkedUnreadAt = marker;
    }
    if (this.pending) {
      this.observedRead ||= unread === false && marker === undefined;
      return false;
    }
    if (unread === false) {
      if (marker !== undefined) {
        return false;
      }
      this.activationMarkedUnreadAt = undefined;
      this.requested = false;
      this.retryAt = 0;
      this.failures = 0;
      return false;
    }
    if (marker !== undefined && marker !== this.activationMarkedUnreadAt) {
      return false;
    }
    if (unread !== true || this.requested || Date.now() < this.retryAt) {
      return false;
    }
    this.requested = true;
    this.observedRead = false;
    this.pending = {};
    return true;
  }

  settlePatch() {
    const pending = this.pending;
    return (succeeded: boolean, error?: unknown) => {
      if (pending !== this.pending) {
        return false;
      }
      this.pending = null;
      this.requested = succeeded ? !this.observedRead : isPermanentUnreadAckFailure(error);
      if (succeeded) {
        this.retryAt = 0;
        this.failures = 0;
      } else if (error !== undefined && !this.requested) {
        const delay = resolveGatewayReadRetryDelayMs(error, this.failures++);
        this.retryAt = Date.now() + Math.ceil(delay * (1 + Math.random() * 0.2));
      }
      return true;
    };
  }
}

function isPermanentUnreadAckFailure(error: unknown): boolean {
  const code = asNullableRecord(error)?.gatewayCode;
  return (
    code === ErrorCodes.INVALID_REQUEST ||
    code === ErrorCodes.FORBIDDEN ||
    code === ErrorCodes.APPROVAL_NOT_FOUND
  );
}
