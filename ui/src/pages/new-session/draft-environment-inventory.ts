import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { CLOUD_PROFILE_RETRY_DELAYS_MS } from "./cloud-profile-discovery.ts";
import { requestPlaceCatalog } from "./cloud-target.ts";
import type { DraftEnvironment } from "./discovery.ts";

export type PairedDeviceVerificationStatus = "known" | "deleted" | "pending" | "unknown";

type NodeListEntry = {
  nodeId?: unknown;
  paired?: unknown;
  connected?: unknown;
};

type NodeListResponse = {
  nodes?: unknown;
};

/** Live device capacity has its own refresh and retry lifetime, independent of cloud metadata. */
export class DraftEnvironmentInventory {
  environments: DraftEnvironment[] | null = null;
  ready = false;
  #status: "initial" | "pending" | "complete" | "error" = "initial";
  #skipped = false;
  #pairedNodeStatus: "idle" | "pending" | "complete" | "unavailable" = "idle";
  #pairedNodeIds: ReadonlySet<string> | null = null;
  #request: object | undefined;
  #complete: Promise<void> = Promise.resolve();
  #refresh: Promise<void> | undefined;
  #retryAttempt = 0;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(
    private readonly input: () => {
      client: Pick<GatewayBrowserClient, "request"> | null;
      runtimeId: string | undefined;
      skip: boolean;
      canVerifyPairing?: boolean;
    },
    private readonly changed: () => void,
  ) {}

  get settled() {
    return this.#status === "complete";
  }
  get read() {
    return this.#status === "initial" ? undefined : this.#complete;
  }

  /**
   * Distinguishes a confirmed deleted device from one omitted by an incomplete or skipped
   * environment projection before clearing a saved device preference.
   */
  resolvePairedDeviceStatus(deviceId: string): PairedDeviceVerificationStatus {
    const normalizedId = deviceId.trim();
    if (!normalizedId) {
      return "unknown";
    }
    const inCatalog = (this.environments ?? []).some(
      (environment) =>
        environment.type === "node" &&
        environment.id.startsWith("node:") &&
        environment.id.slice("node:".length).trim() === normalizedId,
    );
    if (inCatalog) {
      return "known";
    }
    if (!this.ready || this.#skipped) {
      return "unknown";
    }
    if (this.#pairedNodeStatus === "complete") {
      return this.#pairedNodeIds?.has(normalizedId) ? "known" : "deleted";
    }
    if (this.#pairedNodeStatus === "pending") {
      return "pending";
    }
    if (this.#pairedNodeStatus === "unavailable") {
      return "unknown";
    }
    const { client, skip, canVerifyPairing } = this.input();
    if (!client || skip || canVerifyPairing === false) {
      this.#pairedNodeStatus = "unavailable";
      return "unknown";
    }
    const request = this.#request;
    this.#pairedNodeStatus = "pending";
    void client
      .request<NodeListResponse>("node.list", {})
      .then((result) => {
        if (this.#request !== request) {
          return;
        }
        if (!Array.isArray(result?.nodes)) {
          this.#pairedNodeStatus = "unavailable";
          return;
        }
        const pairedIds = new Set<string>();
        for (const entry of result.nodes as NodeListEntry[]) {
          const nodeId = typeof entry?.nodeId === "string" ? entry.nodeId.trim() : "";
          if (nodeId && (entry.paired === true || entry.connected === true)) {
            pairedIds.add(nodeId);
          }
        }
        this.#pairedNodeIds = pairedIds;
        this.#pairedNodeStatus = "complete";
      })
      .catch(() => {
        if (this.#request !== request) {
          return;
        }
        this.#pairedNodeStatus = "unavailable";
      })
      .finally(() => {
        if (this.#request === request) {
          this.changed();
        }
      });
    return "pending";
  }

  start(): Promise<void> {
    const { client, runtimeId, skip } = this.input();
    if (!client) {
      this.retire();
      this.changed();
      return Promise.resolve();
    }
    const request = {};
    this.#request = request;
    this.#refresh = undefined;
    this.#skipped = skip;
    this.#pairedNodeStatus = "idle";
    this.#pairedNodeIds = null;
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#status = "pending";
    const result = skip
      ? Promise.resolve([])
      : requestPlaceCatalog(client, runtimeId, { includeProfiles: false }).then(
          (catalog) => catalog.environments,
        );
    this.#complete = result
      .then((environments) => {
        if (this.#request !== request) {
          return;
        }
        this.environments = environments;
        this.ready = true;
        this.#status = "complete";
        this.#retryAttempt = 0;
      })
      .catch(() => {
        if (this.#request !== request) {
          return;
        }
        this.#status = "error";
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
    this.#skipped = false;
    this.#pairedNodeStatus = "idle";
    this.#pairedNodeIds = null;
    this.ready = false;
    if (clear) {
      this.environments = null;
    }
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAttempt = 0;
  }
}
