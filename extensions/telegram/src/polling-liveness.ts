import { formatDurationPrecise } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";

type TelegramPollingLivenessTrackerOptions = {
  monotonicNow?: () => number;
};

type TelegramPollingStall = {
  message: string;
};

const normalizeUpdateCount = (count: number) =>
  Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;

export class TelegramPollingLivenessTracker {
  #lastGetUpdatesActivityMonotonicAt: number;
  #lastGetUpdatesStartedAt: number | null = null;
  #lastGetUpdatesStartedMonotonicAt: number | null = null;
  #lastGetUpdatesFinishedAt: number | null = null;
  #lastGetUpdatesDurationMs: number | null = null;
  #lastGetUpdatesOutcome = "not-started";
  #lastGetUpdatesError: string | null = null;
  #lastGetUpdatesOffset: number | null = null;
  #inFlightGetUpdates = 0;
  #stallDiagLoggedMonotonicAt = 0;
  #lastStallCheckMonotonicAt: number;
  #retryAfterUntilMonotonicAt: number | null = null;
  #admission?: { settled: number; total: number };

  constructor(private readonly options: TelegramPollingLivenessTrackerOptions = {}) {
    const monotonicNow = this.#monotonicNow();
    this.#lastGetUpdatesActivityMonotonicAt = monotonicNow;
    this.#lastStallCheckMonotonicAt = monotonicNow;
  }

  noteGetUpdatesStarted(payload: { offset: number | null }, at: number) {
    const startedMonotonicAt = this.#monotonicNow();
    this.#retryAfterUntilMonotonicAt = null;
    this.#lastGetUpdatesActivityMonotonicAt = startedMonotonicAt;
    this.#lastGetUpdatesStartedAt = at;
    this.#lastGetUpdatesStartedMonotonicAt = startedMonotonicAt;
    this.#lastGetUpdatesFinishedAt = null;
    this.#lastGetUpdatesDurationMs = null;
    this.#lastGetUpdatesOffset = payload.offset;
    this.#inFlightGetUpdates += 1;
    this.#lastGetUpdatesOutcome = "started";
    this.#lastGetUpdatesError = null;
  }

  noteGetUpdatesSuccessCount(count: number, at: number) {
    this.#noteGetUpdatesCompleted(at);
    this.#lastGetUpdatesOutcome = `ok:${normalizeUpdateCount(count)}`;
  }

  noteGetUpdatesError(err: unknown, at: number, retryAfterMs?: number) {
    this.#noteGetUpdatesCompleted(at);
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.#retryAfterUntilMonotonicAt = this.#monotonicNow() + retryAfterMs;
    }
    this.#lastGetUpdatesOutcome = "error";
    this.#lastGetUpdatesError = formatErrorMessage(err);
  }

  noteGetUpdatesFinished() {
    this.#inFlightGetUpdates = Math.max(0, this.#inFlightGetUpdates - 1);
  }

  noteGetUpdatesActivity() {
    this.#lastGetUpdatesActivityMonotonicAt = this.#monotonicNow();
  }

  noteBatchAdmissionStarted(count: number, at: number) {
    this.noteGetUpdatesSuccessCount(count, at);
    this.noteGetUpdatesFinished();
    this.#admission = { settled: 0, total: normalizeUpdateCount(count) };
  }

  noteAdmissionProgress() {
    if (this.#admission) {
      this.#admission.settled += 1;
      this.noteGetUpdatesActivity();
    }
  }

  noteBatchAdmissionFinished() {
    this.#admission = undefined;
    this.noteGetUpdatesActivity();
  }

  detectStall(params: { thresholdMs: number }): TelegramPollingStall | null {
    const monotonicNow = this.#monotonicNow();
    const checkGap = monotonicNow - this.#lastStallCheckMonotonicAt;
    this.#lastStallCheckMonotonicAt = monotonicNow;
    if (checkGap > params.thresholdMs * 2) {
      this.#lastGetUpdatesActivityMonotonicAt = monotonicNow;
      return null;
    }
    if (
      this.#inFlightGetUpdates === 0 &&
      this.#retryAfterUntilMonotonicAt !== null &&
      monotonicNow <= this.#retryAfterUntilMonotonicAt
    ) {
      return null;
    }
    const elapsed = monotonicNow - this.#lastGetUpdatesActivityMonotonicAt;
    if (elapsed <= params.thresholdMs) {
      return null;
    }
    if (this.#admission) {
      return this.#reportStall(
        monotonicNow,
        params.thresholdMs,
        `batch admission stalled for ${formatDurationPrecise(elapsed)} (${this.#admission.settled}/${this.#admission.total} policies settled)`,
      );
    }
    const elapsedLabel =
      this.#inFlightGetUpdates > 0
        ? `active getUpdates stuck for ${formatDurationPrecise(elapsed)}`
        : `no completed getUpdates for ${formatDurationPrecise(elapsed)}`;
    return this.#reportStall(monotonicNow, params.thresholdMs, elapsedLabel);
  }

  formatDiagnosticFields(): string {
    const error = this.#lastGetUpdatesError ? ` error=${this.#lastGetUpdatesError}` : "";
    const admission = this.#admission
      ? `${this.#admission.settled}/${this.#admission.total}`
      : "idle";
    return `inFlight=${this.#inFlightGetUpdates} outcome=${this.#lastGetUpdatesOutcome} admission=${admission} startedAt=${this.#lastGetUpdatesStartedAt ?? "n/a"} finishedAt=${this.#lastGetUpdatesFinishedAt ?? "n/a"} durationMs=${this.#lastGetUpdatesDurationMs ?? "n/a"} offset=${this.#lastGetUpdatesOffset ?? "n/a"}${error}`;
  }

  #reportStall(
    monotonicNow: number,
    thresholdMs: number,
    elapsedLabel: string,
  ): TelegramPollingStall | null {
    if (
      this.#stallDiagLoggedMonotonicAt &&
      monotonicNow - this.#stallDiagLoggedMonotonicAt < thresholdMs / 2
    ) {
      return null;
    }
    this.#stallDiagLoggedMonotonicAt = monotonicNow;
    return {
      message: `Polling stall detected (${elapsedLabel}); forcing restart. [diag ${this.formatDiagnosticFields()}]`,
    };
  }

  #monotonicNow(): number {
    return this.options.monotonicNow?.() ?? performance.now();
  }

  #noteGetUpdatesCompleted(finishedAt: number): void {
    const finishedMonotonicAt = this.#monotonicNow();
    this.#retryAfterUntilMonotonicAt = null;
    this.#lastGetUpdatesActivityMonotonicAt = finishedMonotonicAt;
    this.#lastGetUpdatesFinishedAt = finishedAt;
    this.#lastGetUpdatesDurationMs =
      this.#lastGetUpdatesStartedMonotonicAt == null
        ? null
        : finishedMonotonicAt - this.#lastGetUpdatesStartedMonotonicAt;
  }
}
