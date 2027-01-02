import type { EventFrame } from "@openclaw/gateway-protocol/frame-guards";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayProtocolCloseContext } from "./protocol-client-contract.js";

const PLANNED_RESTART_WINDOW_MS = 90_000;
const PLANNED_RESTART_FIRST_TIER_END_MS = 10_000;
const PLANNED_RESTART_TIERS_MS: readonly Readonly<{ untilElapsedMs: number; retryMs: number }>[] = [
  { untilElapsedMs: PLANNED_RESTART_FIRST_TIER_END_MS, retryMs: 200 },
  { untilElapsedMs: 35_000, retryMs: 500 },
  { untilElapsedMs: PLANNED_RESTART_WINDOW_MS, retryMs: 1_500 },
];
const PLANNED_RESTART_FALLBACK_TIER_MS = 1_500;
const PLANNED_RESTART_CLOSE_REASONS = new Set(["", "service restart", "gateway-shutdown"]);

export type PlannedRestartResolveParams = {
  context: GatewayProtocolCloseContext;
  retry: boolean;
  explicitDelayMs?: number;
  retryFloorMs?: number;
  initialMs: number;
  maxMs: number;
  nowMs?: number;
};

export class PlannedRestartReconnectPolicy {
  #shutdownNotice: "none" | "planned-restart" | "stop" = "none";
  #localCloseInitiated = false;
  #windowStartedAtMs: number | null = null;
  #windowUntilMs: number | null = null;

  noteConnectAttempt(): void {
    this.#shutdownNotice = "none";
    this.#localCloseInitiated = false;
  }

  noteLocalClose(): void {
    this.#localCloseInitiated = true;
  }

  noteEvent(event: EventFrame): void {
    if (event.event !== "shutdown") {
      return;
    }
    const expectedMs = asRecord(event.payload).restartExpectedMs;
    this.#shutdownNotice =
      typeof expectedMs === "number" && Number.isFinite(expectedMs) && expectedMs >= 0
        ? "planned-restart"
        : "stop";
  }

  noteHelloSettled(): void {
    this.#clearWindow();
  }

  reset(): void {
    this.#shutdownNotice = "none";
    this.#localCloseInitiated = false;
    this.#clearWindow();
  }

  resolveReconnectDelayMs(params: PlannedRestartResolveParams): number | undefined {
    const shutdownNotice = this.#shutdownNotice;
    const localCloseInitiated = this.#localCloseInitiated;
    this.#shutdownNotice = "none";
    this.#localCloseInitiated = false;

    if (!params.retry) {
      this.#clearWindow();
      return undefined;
    }

    const now = params.nowMs ?? performance.now();
    const { context } = params;
    if (context.helloReceived) {
      if (
        shutdownNotice === "planned-restart" ||
        (context.code === 1012 &&
          shutdownNotice !== "stop" &&
          !localCloseInitiated &&
          PLANNED_RESTART_CLOSE_REASONS.has(context.reason.trim().toLowerCase()))
      ) {
        this.#windowStartedAtMs = now;
        this.#windowUntilMs = now + PLANNED_RESTART_WINDOW_MS;
      } else {
        this.#clearWindow();
      }
    } else if (
      localCloseInitiated ||
      shutdownNotice === "stop" ||
      (context.connectFailure !== undefined &&
        context.connectFailure.reconnectDelayMs === undefined &&
        context.code !== 1006 &&
        context.code !== 1012 &&
        context.code !== 1013)
    ) {
      this.#clearWindow();
    }

    if (this.#windowUntilMs === null || now >= this.#windowUntilMs) {
      this.#clearWindow();
      return params.explicitDelayMs;
    }
    if (params.explicitDelayMs !== undefined) {
      return params.explicitDelayMs;
    }

    const elapsedMs = Math.max(0, now - (this.#windowStartedAtMs ?? now));
    const tierMs =
      PLANNED_RESTART_TIERS_MS.find((tier) => elapsedMs < tier.untilElapsedMs)?.retryMs ??
      PLANNED_RESTART_FALLBACK_TIER_MS;
    const cappedTierMs =
      elapsedMs < PLANNED_RESTART_FIRST_TIER_END_MS
        ? Math.min(tierMs, params.initialMs, params.maxMs)
        : Math.min(tierMs, params.maxMs);
    const floorMs = params.retryFloorMs ?? 0;
    const base = Math.max(cappedTierMs, floorMs);
    const ceiling = Math.max(params.maxMs, Math.min(Number.MAX_VALUE, floorMs * 1.2));
    const lower = Math.max(floorMs, Math.min(base, ceiling / 1.2));
    const upper = Math.min(base * 1.2, ceiling);
    return Math.ceil(lower + Math.random() * (upper - lower));
  }

  #clearWindow(): void {
    this.#windowStartedAtMs = null;
    this.#windowUntilMs = null;
  }
}
