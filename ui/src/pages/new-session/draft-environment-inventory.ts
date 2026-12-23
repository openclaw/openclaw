import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { CLOUD_PROFILE_RETRY_DELAYS_MS } from "./cloud-profile-discovery.ts";
import { requestPlaceCatalog } from "./cloud-target.ts";
import type { DraftEnvironment } from "./discovery.ts";

export class DraftEnvironmentInventory {
  environments: DraftEnvironment[] | null = null;
  ready = false;
  #status: "initial" | "pending" | "complete" | "error" = "initial";
  /** What the current list was read for. A reload for the same inputs keeps that list usable. */
  #settledFor: readonly unknown[] | undefined;
  #request: object | undefined;
  #complete: Promise<void> = Promise.resolve();
  #refresh: Promise<void> | undefined;
  #retryAttempt = 0;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(
    private readonly input: () => {
      client: Pick<GatewayBrowserClient, "request"> | null;
      runtimeId: string | undefined;
      agentId?: string;
      isAdmin: boolean;
      skip: boolean;
    },
    private readonly changed: () => void,
  ) {}

  get settled() {
    return this.#settledFor !== undefined;
  }
  get read() {
    return this.#status === "initial" ? undefined : this.#complete;
  }

  start(): Promise<void> {
    const { client, runtimeId, skip, agentId, isAdmin } = this.input();
    if (!client) {
      this.retire();
      this.changed();
      return Promise.resolve();
    }
    const inputs = [client, runtimeId, agentId, isAdmin, skip];
    if (!inputs.every((value, index) => value === this.#settledFor?.[index])) {
      this.#settledFor = undefined;
    }
    const request = {};
    this.#request = request;
    this.#refresh = undefined;
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#status = "pending";
    const result = skip
      ? Promise.resolve([])
      : requestPlaceCatalog(client, runtimeId, {
          includeProfiles: false,
          ...(agentId ? { agentId } : {}),
        }).then((catalog) => catalog.environments);
    this.#complete = result
      .then((environments) => {
        if (this.#request !== request) {
          return;
        }
        this.environments = isAdmin
          ? environments
          : environments.filter((env) => !env.id.startsWith("node:ssh:"));
        this.ready = true;
        this.#status = "complete";
        this.#settledFor = inputs;
        this.#retryAttempt = 0;
      })
      .catch(() => {
        if (this.#request !== request) {
          return;
        }
        this.#status = "error";
        this.#settledFor = undefined;
        if (this.#retryAttempt < CLOUD_PROFILE_RETRY_DELAYS_MS.length) {
          this.#retryTimer = globalThis.setTimeout(
            () => {
              this.#retryTimer = undefined;
              void this.start();
            },
            CLOUD_PROFILE_RETRY_DELAYS_MS[this.#retryAttempt++],
          );
        }
      })
      .finally(() => {
        if (this.#request === request) {
          this.changed();
        }
      });
    this.changed();
    return this.#complete;
  }

  refresh(): Promise<void> {
    if (this.#status !== "pending") {
      return this.start();
    }
    if (!this.#refresh) {
      const queued: Promise<void> = this.#complete.then(() => {
        if (this.#refresh !== queued) {
          return undefined;
        }
        this.#refresh = undefined;
        return this.refresh();
      });
      this.#refresh = queued;
    }
    return this.#refresh;
  }

  retire(clear = false) {
    this.#request = undefined;
    this.#refresh = undefined;
    this.#status = "initial";
    this.#settledFor = undefined;
    this.ready = false;
    if (clear) {
      this.environments = null;
    }
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAttempt = 0;
  }
}
