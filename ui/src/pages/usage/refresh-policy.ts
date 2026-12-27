import { PageRetryWindow } from "../page-retry-window.ts";
const USAGE_PAYLOAD_TTL_MS = 5 * 60_000;

type UsageRefreshReason = "focus" | "manual" | "poll" | "publication" | "reconnect";

type UsageRefreshPolicyOptions = {
  isSessionLoading: () => boolean;
  isProviderLoading: () => boolean;
  reload: (reads: {
    sessions: boolean;
    provider: boolean;
    manual?: boolean;
  }) => void | Promise<void>;
  onIncompleteUsageExhausted?: () => void;
};

export class UsageRefreshPolicy {
  private sessionsLoadedAtMs: number | null = null;
  private providerLoadedAtMs: number | null = null;
  private activationPending = false;
  private pollPending = false;
  private publicationPending = false;
  private reloadPending = false;
  private readonly retryWindow = new PageRetryWindow(
    "ui.usage.incomplete-retry",
    [5_000, 10_000, 20_000],
  );
  private exhaustionReported = false;

  constructor(private readonly options: UsageRefreshPolicyOptions) {}

  get incompleteUsageExhausted(): boolean {
    return this.exhaustionReported;
  }

  markSessionsLoaded(loadedAtMs: number | null): void {
    this.sessionsLoadedAtMs = loadedAtMs;
  }

  markProviderLoaded(loadedAtMs: number | null): void {
    this.providerLoadedAtMs = loadedAtMs;
    if (loadedAtMs !== null) {
      this.pollPending = false;
      this.resetRetryCycle();
    } else if (!this.pollPending) {
      this.retryWindow.schedule(
        () => void this.request("poll").catch(() => undefined),
        () => this.reportRetryExhausted(),
      );
    }
  }

  restartProviderRetries(): void {
    this.pollPending = false;
    this.resetRetryCycle();
    this.markProviderLoaded(null);
  }

  resetPayload(): void {
    this.sessionsLoadedAtMs = null;
    this.providerLoadedAtMs = null;
    this.activationPending = false;
    this.pollPending = false;
    this.reloadPending = false;
    this.publicationPending = false;
    this.resetRetryCycle();
  }

  dispose(): void {
    this.resetRetryCycle();
  }

  private reportRetryExhausted(): void {
    if (!this.exhaustionReported) {
      this.exhaustionReported = true;
      this.options.onIncompleteUsageExhausted?.();
    }
  }

  private resetRetryCycle(): void {
    this.retryWindow.reset();
    this.exhaustionReported = false;
  }

  interrupt(): void {
    this.reloadPending ||= this.options.isSessionLoading();
  }

  markLoadDeferred(): void {
    this.reloadPending = true;
  }

  beginSessionsLoad(): void {
    this.reloadPending = false;
    this.publicationPending = false;
  }

  async request(reason: UsageRefreshReason): Promise<void> {
    if (reason === "manual") {
      this.activationPending = false;
      this.pollPending = false;
      this.resetRetryCycle();
      return this.options.reload({ sessions: true, provider: true, manual: true });
    }
    if (reason === "publication") {
      this.publicationPending = true;
    } else if (reason === "poll") {
      this.pollPending = true;
    } else {
      this.activationPending = true;
      if (reason === "reconnect") {
        this.resetRetryCycle();
      }
    }
    return this.flushPending();
  }

  async flushPending(): Promise<void> {
    if (
      this.options.isSessionLoading() ||
      document.visibilityState !== "visible" ||
      !document.hasFocus()
    ) {
      return;
    }
    const now = Date.now();
    const expired = (loadedAtMs: number | null) =>
      loadedAtMs === null || now - loadedAtMs >= USAGE_PAYLOAD_TTL_MS;
    const sessions =
      this.publicationPending ||
      (this.activationPending && (this.reloadPending || expired(this.sessionsLoadedAtMs)));
    if (this.pollPending && !this.retryWindow.admits(0, true)) {
      this.pollPending = false;
      this.reportRetryExhausted();
    }
    const provider =
      !this.options.isProviderLoading() &&
      (this.pollPending || (this.activationPending && expired(this.providerLoadedAtMs)));
    this.activationPending = false;
    if (provider) {
      if (!this.pollPending && !this.publicationPending) {
        this.resetRetryCycle();
      }
      this.pollPending = false;
    }
    if (sessions || provider) {
      await this.options.reload({ sessions, provider });
    }
  }
}
