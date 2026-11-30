import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestPlaceInventory } from "./cloud-target.ts";
import type { DraftEnvironment } from "./discovery.ts";

export type EnvironmentInventoryStatus = "initial" | "pending" | "complete" | "error";

type InventoryCallbacks = {
  changed(): void;
  settled(): void;
  failed(): void;
};

/**
 * Node and device inventory read. It runs beside cloud profile discovery and never waits on it,
 * so a held or failed cloud catalog cannot hide a ready device.
 */
export class EnvironmentInventory {
  environments: DraftEnvironment[] | null = null;
  ready = false;
  status: EnvironmentInventoryStatus = "initial";
  #request: object | undefined;
  #complete: Promise<void> = Promise.resolve();

  constructor(private readonly callbacks: InventoryCallbacks) {}

  /** Undefined until the first read starts, so loading UI waits for a real request. */
  get read(): Promise<void> | undefined {
    return this.status === "initial" ? undefined : this.#complete;
  }

  retire() {
    this.#request = undefined;
    this.status = "initial";
  }

  /** A missing client retires the read; a skipped read (required profile or no write access) carries no inventory. */
  start(
    client: Pick<GatewayBrowserClient, "request"> | null,
    runtimeId: string | undefined,
    skip: boolean,
  ): Promise<void> {
    if (!client) {
      this.retire();
      this.callbacks.changed();
      return Promise.resolve();
    }
    const request = {};
    this.#request = request;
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
        this.callbacks.settled();
      })
      .catch(() => {
        if (this.#request === request) {
          this.status = "error";
          this.callbacks.failed();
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
}
