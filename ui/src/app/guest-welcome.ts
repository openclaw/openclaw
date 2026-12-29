import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { resolveUiTimeoutMs } from "../lib/ui-timeouts.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  GUEST_WELCOME_ENSURE_METHOD,
  guestWelcomeApplies,
  type GuestWelcomeOptions,
  type GuestWelcomePresentation,
} from "./guest-welcome-handle.ts";

type GuestWelcomeEnsureResult =
  | { status: "not_applicable" }
  | { status: "pending"; retryAfterMs: number }
  | { status: "ready"; sessionKey: string; agentId: string; created: boolean }
  | { status: "failed"; message: string };

const POLL_MIN_MS = 500;
const POLL_MAX_MS = 5_000;
const VISITED_KEY_PREFIX = "openclaw.guestWelcome.visited.v1:";

function parseEnsureResult(value: unknown): GuestWelcomeEnsureResult | null {
  const result = asOptionalRecord(value);
  if (!result) {
    return null;
  }
  switch (result.status) {
    case "not_applicable":
      return { status: "not_applicable" };
    case "pending":
      return {
        status: "pending",
        retryAfterMs:
          typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs)
            ? result.retryAfterMs
            : POLL_MIN_MS,
      };
    case "ready":
      return typeof result.sessionKey === "string" &&
        result.sessionKey.trim() &&
        typeof result.agentId === "string" &&
        result.agentId.trim()
        ? {
            status: "ready",
            sessionKey: result.sessionKey,
            agentId: result.agentId,
            created: result.created === true,
          }
        : null;
    case "failed":
      return {
        status: "failed",
        message: typeof result.message === "string" ? result.message.trim() : "",
      };
    default:
      return null;
  }
}

export class GuestWelcome {
  private current: GuestWelcomePresentation = { kind: "hidden" };
  private readonly listeners = new Set<() => void>();
  private scope: string | null = null;
  private client: GatewayBrowserClient | null = null;
  private epoch = 0;
  private request?: AbortController;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingUntil: number | null = null;
  private settled = false;

  constructor(private readonly options: GuestWelcomeOptions) {}

  get presentation(): GuestWelcomePresentation {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): () => void {
    const stop = this.options.gateway.subscribe(() => this.synchronize());
    this.synchronize();
    return () => {
      stop();
      this.cancel();
      this.client = null;
    };
  }

  retry(): void {
    if (!this.client || this.current.kind !== "failed") {
      return;
    }
    this.pendingUntil = null;
    this.publish({ kind: "pending" });
    void this.ensure();
  }

  private publish(next: GuestWelcomePresentation): void {
    const previous = this.current;
    if (
      previous.kind === next.kind &&
      (previous.kind !== "failed" || next.kind !== "failed" || previous.message === next.message)
    ) {
      return;
    }
    this.current = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private cancel(): void {
    this.epoch += 1;
    this.request?.abort();
    this.request = undefined;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private synchronize(): void {
    const { gateway } = this.options;
    const snapshot = gateway.snapshot;
    if (snapshot.phase !== "connected" || !snapshot.client) {
      if (this.client) {
        this.client = null;
        this.cancel();
      }
      return;
    }
    const scope =
      gatewayOriginScope(gateway.connection.gatewayUrl) + "\n" + (snapshot.selfUser?.id ?? "");
    if (scope !== this.scope) {
      this.cancel();
      this.scope = scope;
      this.client = null;
      this.settled = false;
      this.pendingUntil = null;
      this.publish({ kind: "hidden" });
    }
    if (snapshot.client === this.client) {
      return;
    }
    this.client = snapshot.client;
    if (!guestWelcomeApplies(snapshot)) {
      this.publish({ kind: "hidden" });
      return;
    }
    if (!this.settled) {
      void this.ensure();
    }
  }

  private fail(message: string | null): void {
    this.pendingUntil = null;
    this.publish({ kind: "failed", message });
  }

  private async ensure(): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    this.cancel();
    const epoch = this.epoch;
    const deadline = this.pendingUntil;
    const remaining = deadline === null ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      this.fail(null);
      return;
    }
    const request = new AbortController();
    this.request = request;
    const expiry =
      remaining === undefined ? undefined : setTimeout(() => request.abort(), remaining);
    let result: GuestWelcomeEnsureResult | null;
    try {
      result = parseEnsureResult(
        await client.request(GUEST_WELCOME_ENSURE_METHOD, {}, { signal: request.signal }),
      );
    } catch {
      if (epoch === this.epoch && this.options.gateway.snapshot.client === client) {
        this.fail(null);
      }
      return;
    } finally {
      clearTimeout(expiry);
      if (this.request === request) {
        this.request = undefined;
      }
    }
    if (epoch !== this.epoch) {
      return;
    }
    if (!result || (deadline !== null && Date.now() >= deadline)) {
      this.fail(null);
      return;
    }
    switch (result.status) {
      case "not_applicable":
        this.settled = true;
        this.publish({ kind: "hidden" });
        return;
      case "pending": {
        const now = Date.now();
        this.pendingUntil ??= now + resolveUiTimeoutMs("ui.guest-welcome.setup", 3 * 60_000);
        this.publish({ kind: "pending" });
        this.timer = setTimeout(
          () => {
            this.timer = undefined;
            void this.ensure();
          },
          Math.min(
            this.pendingUntil - now,
            POLL_MAX_MS,
            Math.max(POLL_MIN_MS, result.retryAfterMs),
          ),
        );
        return;
      }
      case "failed":
        this.fail(result.message || null);
        return;
      case "ready": {
        this.settled = true;
        this.pendingUntil = null;
        this.publish({ kind: "hidden" });
        const key =
          VISITED_KEY_PREFIX +
          gatewayOriginScope(this.options.gateway.connection.gatewayUrl) +
          ":" +
          encodeURIComponent(result.sessionKey);
        try {
          if (getSafeLocalStorage()?.getItem(key) === "1") {
            return;
          }
        } catch {}
        let home = false;
        try {
          home = await this.options.isHomeLanding();
        } catch {}
        if (!home || epoch !== this.epoch) {
          return;
        }
        let recorded = false;
        try {
          const storage = getSafeLocalStorage();
          storage?.setItem(key, "1");
          recorded = storage !== null;
        } catch {}
        if (!recorded && !result.created) {
          return;
        }
        this.options.openSession(result.sessionKey, result.agentId);
      }
    }
  }
}
