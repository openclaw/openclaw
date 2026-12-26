import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { CLOUD_PROFILE_RETRY_DELAYS_MS } from "./cloud-profile-discovery.ts";
import { requestPlaceCatalog } from "./cloud-target.ts";
import type { DraftEnvironment } from "./discovery.ts";

type MissingDeviceVerification = "paired" | "deleted" | "pending" | "unknown";

function parsePairedNodeIds(result: unknown): ReadonlySet<string> | null {
  if (!isRecord(result) || !Array.isArray(result.nodes)) {
    return null;
  }
  const paired = new Set<string>();
  for (const entry of result.nodes) {
    if (!isRecord(entry)) {
      return null;
    }
    const id = normalizeOptionalString(entry.nodeId);
    if (!id) {
      return null;
    }
    if (entry.paired !== false || entry.connected === true) {
      paired.add(id);
    }
  }
  return paired;
}

export class DraftEnvironmentInventory {
  environments: DraftEnvironment[] | null = null;
  ready = false;
  #status: "initial" | "pending" | "complete" | "error" = "initial";
  #request: object | undefined;
  #complete: Promise<void> = Promise.resolve();
  #refresh: Promise<void> | undefined;
  #retryAttempt = 0;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #skipped = false;
  #pairedNodeIds: ReadonlySet<string> | "error" | null = null;
  #nodeVerification: Promise<void> | undefined;

  constructor(
    private readonly input: () => {
      client: Pick<GatewayBrowserClient, "request"> | null;
      runtimeId: string | undefined;
      agentId?: string;
      isAdmin: boolean;
      skip: boolean;
      canVerifyPairedDevice?: boolean;
    },
    private readonly changed: () => void,
  ) {}

  get settled() {
    return this.#status === "complete";
  }
  get read() {
    return this.#status === "initial" ? undefined : this.#complete;
  }

  verifyMissingDevice(deviceId: string): MissingDeviceVerification {
    const normalized = deviceId.trim();
    if (!normalized) {
      return "unknown";
    }
    if (this.#status === "initial" || this.#status === "pending") {
      return "pending";
    }
    if (this.#status !== "complete" || this.#skipped) {
      return "unknown";
    }
    if (
      this.environments?.some(
        (environment) => environment.type === "node" && environment.id === `node:${normalized}`,
      )
    ) {
      return "paired";
    }
    if (this.#pairedNodeIds === "error") {
      return "unknown";
    }
    if (this.#pairedNodeIds !== null) {
      return this.#pairedNodeIds.has(normalized) ? "paired" : "deleted";
    }
    if (this.#nodeVerification) {
      return "pending";
    }
    const { client, canVerifyPairedDevice } = this.input();
    if (!client || canVerifyPairedDevice !== true) {
      return "unknown";
    }
    const request = this.#request;
    const verification = client
      .request("node.list", {})
      .then(parsePairedNodeIds, () => null)
      .then((paired) => {
        if (this.#request !== request || this.#nodeVerification !== verification) {
          return;
        }
        this.#pairedNodeIds = paired ?? "error";
        this.#nodeVerification = undefined;
        this.changed();
      });
    this.#nodeVerification = verification;
    return "pending";
  }

  start(): Promise<void> {
    const { client, runtimeId, skip, agentId, isAdmin } = this.input();
    if (!client) {
      this.retire();
      this.changed();
      return Promise.resolve();
    }
    const request = {};
    this.#request = request;
    this.#refresh = undefined;
    this.#skipped = skip;
    this.#pairedNodeIds = null;
    this.#nodeVerification = undefined;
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
    this.#pairedNodeIds = null;
    this.#nodeVerification = undefined;
    this.ready = false;
    if (clear) {
      this.environments = null;
    }
    globalThis.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAttempt = 0;
  }
}
