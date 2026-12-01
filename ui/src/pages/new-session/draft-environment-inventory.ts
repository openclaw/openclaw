import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { CLOUD_PROFILE_RETRY_DELAYS_MS } from "./cloud-profile-discovery.ts";
import { requestPlaceInventory } from "./cloud-target.ts";
import type { DraftEnvironment } from "./discovery.ts";

export type EnvironmentInventoryStatus = "initial" | "pending" | "complete" | "error";

type InventoryInput = {
  /** Null when there is no connected client; the read is then retired. */
  client: Pick<GatewayBrowserClient, "request"> | null;
  runtimeId: string | undefined;
  /** A required profile or missing write access carries no node inventory. */
  skip: boolean;
};

/**
 * Node and device inventory read. It runs beside cloud profile discovery and never waits on it,
 * so a held or failed cloud catalog cannot hide a ready device. It keeps its own retry budget,
 * so a failing inventory never spends the cloud catalog's retries.
 */
export class EnvironmentInventory {
  environments: DraftEnvironment[] | null = null;
  ready = false;
  status: EnvironmentInventoryStatus = "initial";
  #request: object | undefined;
  #complete: Promise<void> = Promise.resolve();
  #refreshing: Promise<void> | undefined;
  #retryAttempt = 0;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(
    private readonly input: () => InventoryInput,
    private readonly callbacks: { changed(): void },
  ) {}

  /** Complete and not being re-read: the only state where devices may be offered. */
  get settled(): boolean {
    return this.ready && this.status === "complete";
  }

  /** Undefined until the first read starts, so loading UI waits for a real request. */
  get read(): Promise<void> | undefined {
    return this.status === "initial" ? undefined : this.#complete;
  }

  retire() {
    this.#request = undefined;
    this.#refreshing = undefined;
    this.status = "initial";
    this.#cancelRetry();
  }

  /** Starts a read for the current inputs, replacing any read in flight. */
  start(): Promise<void> {
    const { client, runtimeId, skip } = this.input();
    if (!client) {
      this.retire();
      this.callbacks.changed();
      return Promise.resolve();
    }
    const request = {};
    this.#request = request;
    // A newer read supersedes a refresh queued behind the one it replaces.
    this.#refreshing = undefined;
    this.status = "pending";
    const result = skip
      ? Promise.resolve<DraftEnvironment[]>([])
      : requestPlaceInventory(client, runtimeId);
    this.#complete = result
      .then((environments) => {
        if (this.#request !== request) {
          return;
        }
        this.status = "complete";
        this.environments = environments;
        this.ready = true;
        this.#cancelRetry();
      })
      .catch(() => {
        if (this.#request === request) {
          this.status = "error";
          this.#scheduleRetry();
        }
      })
      .finally(() => {
        if (this.#request === request) {
          this.callbacks.changed();
        }
      });
    this.callbacks.changed();
    return this.#complete;
  }

  /** Node events refresh inventory. A burst waits on one trailing read, never one read per event. */
  refresh(): Promise<void> {
    if (this.status !== "pending") {
      return this.start();
    }
    if (!this.#refreshing) {
      const queued: Promise<void> = (this.read ?? Promise.resolve()).then(() => {
        if (this.#refreshing !== queued) {
          return undefined;
        }
        this.#refreshing = undefined;
        return this.refresh();
      });
      this.#refreshing = queued;
    }
    return this.#refreshing;
  }

  reset(clearEnvironments: boolean) {
    this.ready = false;
    if (clearEnvironments) {
      this.environments = null;
    }
  }

  #scheduleRetry() {
    if (this.#retryTimer || this.#retryAttempt >= CLOUD_PROFILE_RETRY_DELAYS_MS.length) {
      // Unknown inventory stays closed: the device rows keep their not-ready reason.
      return;
    }
    const delayMs = CLOUD_PROFILE_RETRY_DELAYS_MS[this.#retryAttempt];
    this.#retryAttempt += 1;
    this.#retryTimer = globalThis.setTimeout(() => {
      this.#retryTimer = undefined;
      void this.start();
    }, delayMs);
  }

  #cancelRetry() {
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAttempt = 0;
  }
}
