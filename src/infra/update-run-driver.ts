import { hostname } from "node:os";
import type { z } from "zod";
import { getFileLockProcessStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { captureNamespacedStateLeaseProcessOwner } from "./state-lease-process-owner.js";
import {
  RecordedUpdateRunDriverSchema,
  type RecordedUpdateRunDriver,
  type UpdateRunDriverSchema,
} from "./update-run-driver-schema.js";

export type { RecordedUpdateRunDriver } from "./update-run-driver-schema.js";
export { toUpdateRunDriver } from "./update-run-record.js";
export type UpdateRunDriver = z.infer<typeof UpdateRunDriverSchema>;

export function readRecordedUpdateRunDriver(): RecordedUpdateRunDriver | undefined {
  const driver = readUpdateRunDriver();
  if (!driver || (process.platform !== "linux" && process.platform !== "darwin")) {
    return driver;
  }
  const namespace = RecordedUpdateRunDriverSchema.shape.namespace.safeParse(
    captureNamespacedStateLeaseProcessOwner().namespace,
  );
  return { ...driver, namespace: namespace.data ?? null };
}

export function sameUpdateRunDriver(left: UpdateRunDriver, right: UpdateRunDriver): boolean {
  return (
    left.host === right.host && left.pid === right.pid && left.startIdentity === right.startIdentity
  );
}

export function readUpdateRunDriver(pid = process.pid): UpdateRunDriver | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  const host = hostname();
  const startedAt = getFileLockProcessStartTime(pid);
  if (
    !host ||
    host.length > 255 ||
    startedAt === null ||
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0
  ) {
    return undefined;
  }
  return { host, pid, startIdentity: String(startedAt) };
}

export function inspectUpdateRunDriver(driver: UpdateRunDriver): "alive" | "dead" | "unknown" {
  if (driver.host !== hostname()) {
    return "unknown";
  }
  if (isPidDefinitelyDead(driver.pid)) {
    return "dead";
  }
  const startedAt = getFileLockProcessStartTime(driver.pid);
  if (startedAt === null) {
    return "unknown";
  }
  return String(startedAt) === driver.startIdentity ? "alive" : "dead";
}
