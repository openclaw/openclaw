import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient, GatewayEventFrame, GatewayHelloOk } from "../../api/gateway.ts";
import type {
  CronCompactJob,
  CronJob,
  CronJobsListResult,
  CronRunLogEntry,
} from "../../api/types.ts";

const INVENTORY_CHANGED = "cron.inventory.changed";
const inventories = new WeakMap<GatewayBrowserClient, Inventory>();
export type Runtime = {
  revision: number;
  jobId: string;
  action: "started" | "finished" | "scheduled";
  job: Pick<CronJob, "id" | "name" | "agentId" | "enabled" | "updatedAtMs" | "state">;
  error?: string;
  durationMs?: number;
  lastDelivery?: Pick<
    CronJob["state"],
    "lastDelivered" | "lastDeliveryStatus" | "lastDeliveryError" | "deliverySuppressionReason"
  >;
};
type Subscriber = { canRead: () => boolean };
export type Entry<Row> = {
  version: number;
  applyRuntime: (runtime: Runtime) => void;
  value?: CronJobsListResult<Row>;
  pending?: {
    promise: Promise<CronJobsListResult<Row>>;
    controller: AbortController;
    subscribers: Set<Subscriber>;
  };
};
export type CardJob = Pick<
  CronJob,
  "id" | "name" | "enabled" | "ownerProfileId" | "configRevision" | "displayName" | "updatedAtMs"
> & {
  schedule?: CronJob["schedule"];
  payloadSource?: Pick<NonNullable<CronJob["payloadSource"]>, "kind">;
};

export type Inventory = {
  cardJobs?: Map<string, CardJob>;
  hello: GatewayHelloOk | null;
  version: number;
  compact: Map<string, Entry<CronCompactJob>>;
  full: Map<string, Entry<CronJob>>;
  runtime: Map<string, Runtime>;
  runtimeRevision: number;
  debounce?: { promise: Promise<void>; resolve: () => void; timer: ReturnType<typeof setTimeout> };
};

export function isCronInventoryInvalidation(event: GatewayEventFrame): boolean {
  return (
    event.event === INVENTORY_CHANGED ||
    event.event === "config.changed" ||
    (event.event === "sessions.changed" &&
      isRecord(event.payload) &&
      ["sharing", "profile-identity", "delete", "reset", "archive"].includes(
        String(event.payload.reason),
      ))
  );
}

/** Hello and disconnect publications retire data before any consumer can reuse it. */
export function bindCronInventory(client: GatewayBrowserClient, hello: GatewayHelloOk | null) {
  if (inventories.get(client)?.hello === hello) {
    return;
  }
  clearCronInventory(client);
  inventories.set(client, {
    hello,
    version: 0,
    compact: new Map(),
    full: new Map(),
    runtime: new Map(),
    runtimeRevision: 0,
  });
}

export function clearCronInventory(client: GatewayBrowserClient): void {
  const owner = inventories.get(client);
  inventories.delete(client);
  if (owner?.debounce) {
    clearTimeout(owner.debounce.timer);
    owner.debounce.resolve();
  }
  for (const entry of [...(owner?.compact.values() ?? []), ...(owner?.full.values() ?? [])]) {
    entry.pending?.controller.abort();
  }
}

function invalidateCronInventory(client: GatewayBrowserClient): void {
  const owner = inventories.get(client);
  if (!owner) {
    return;
  }
  owner.version += 1;
  owner.cardJobs = undefined;
  owner.runtime.clear();
  if (!owner.debounce) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      owner.debounce = undefined;
      resolve();
    }, 50);
    owner.debounce = { promise, resolve, timer };
  }
}

/** Only the authenticated cron publisher supplies runtime state; it cannot change membership. */
function readCronRuntimeEvent(payload: unknown): Omit<Runtime, "revision"> | undefined {
  if (
    !isRecord(payload) ||
    !["started", "finished", "scheduled"].includes(String(payload.action)) ||
    !isRecord(payload.job) ||
    !isRecord(payload.job.state) ||
    typeof payload.job.id !== "string" ||
    payload.jobId !== payload.job.id ||
    typeof payload.job.updatedAtMs !== "number"
  ) {
    return undefined;
  }
  // SAFETY: The authenticated cron publisher owns these bounded runtime fields.
  const event = payload as Omit<Runtime, "revision" | "lastDelivery"> &
    Pick<
      CronRunLogEntry,
      "runAtMs" | "delivered" | "deliveryStatus" | "deliveryError" | "deliverySuppressionReason"
    >;
  // A manual condition check can finish without running the payload. Only its last
  // payload run owns the delivery shown on the job.
  const lastDelivery =
    event.action === "finished" &&
    event.deliveryStatus !== undefined &&
    typeof event.runAtMs === "number" &&
    event.runAtMs === event.job.state.lastRunAtMs
      ? {
          lastDelivered: event.delivered,
          lastDeliveryStatus: event.deliveryStatus,
          lastDeliveryError:
            typeof event.deliveryError === "string" ? event.deliveryError : undefined,
          deliverySuppressionReason: event.deliverySuppressionReason,
        }
      : undefined;
  return {
    jobId: event.jobId,
    action: event.action,
    job: event.job,
    lastDelivery,
    error: typeof event.error === "string" ? event.error : undefined,
    durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
  };
}

/** Called once by the Gateway event owner, before events reach view subscribers. */
export function receiveCronInventoryEvent(client: GatewayBrowserClient, event: GatewayEventFrame) {
  const owner = inventories.get(client);
  if (!owner) {
    return;
  }
  if (isCronInventoryInvalidation(event)) {
    invalidateCronInventory(client);
  } else if (event.event === "cron") {
    const parsed = readCronRuntimeEvent(event.payload);
    if (!parsed) {
      return;
    }
    // A list read can cross a finish and the following start or schedule. Keep the
    // finished delivery while those snapshots still name the same payload run.
    const previous = owner.runtime.get(parsed.jobId);
    if (
      !parsed.lastDelivery &&
      previous?.lastDelivery &&
      previous.job.state.lastRunAtMs === parsed.job.state.lastRunAtMs
    ) {
      parsed.lastDelivery = previous.lastDelivery;
    }
    const runtime = { ...parsed, revision: ++owner.runtimeRevision };
    owner.runtime.delete(runtime.jobId);
    owner.runtime.set(runtime.jobId, runtime);
    // Keep only recent run facts for responses crossing an event; definitions retire them.
    if (owner.runtime.size > 512) {
      owner.runtime.delete(owner.runtime.keys().next().value!);
    }
    for (const entry of [...owner.compact.values(), ...owner.full.values()]) {
      entry.applyRuntime(runtime);
    }
  }
}

export function getCronInventory(client: GatewayBrowserClient): Inventory {
  if (!inventories.has(client)) {
    bindCronInventory(client, null);
  }
  return inventories.get(client)!;
}

export function isCurrentCronInventory(client: GatewayBrowserClient, owner: Inventory): boolean {
  return inventories.get(client) === owner;
}
