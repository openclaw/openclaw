import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { resolveServiceTmpDir } from "../daemon/service-tmp-dir.js";
import {
  assertManagedUpdateLeaseDatabaseIdentity,
  prepareManagedHandoffLeaseDatabase,
  type ManagedUpdateLeaseDatabaseIdentity,
} from "./update-managed-service-handoff-database.js";
import {
  prepareManagedHandoffLeaseStore,
  resolveManagedUpdateLeaseDatabasePath,
} from "./update-managed-service-handoff-lease.js";

export function resolveLegacyGatewayManagedUpdateLeaseDatabasePath(
  currentDatabasePath?: string,
): string | undefined {
  const uid = process.getuid?.();
  const legacy = path.join(
    resolveServiceTmpDir(process.env, "darwin"),
    uid === undefined ? "openclaw" : `openclaw-${uid}`,
    "managed-update-handoffs.sqlite",
  );
  return process.platform === "darwin" &&
    legacy !== (currentDatabasePath ?? resolveManagedUpdateLeaseDatabasePath())
    ? legacy
    : undefined;
}

export async function fenceLegacyGatewayCustody(
  key: string,
  databasePath: string | undefined,
  currentIdentity?: ManagedUpdateLeaseDatabaseIdentity,
): Promise<{ refusal: string } | { release: () => void }> {
  if (!databasePath || !fs.existsSync(databasePath)) {
    return { release: () => {} };
  }
  if (currentIdentity) {
    const database = await prepareManagedHandoffLeaseDatabase(databasePath);
    if (database.databasePath === currentIdentity.databasePath) {
      assertManagedUpdateLeaseDatabaseIdentity(currentIdentity);
      return { release: () => {} };
    }
  }
  const store = await prepareManagedHandoffLeaseStore({
    databasePath,
    serviceManagerEnv: resolveServiceManagerEnv(),
  });
  const acquired = store.acquire(key, randomUUID(), { kind: "update" });
  if (acquired.kind !== "acquired") {
    return {
      refusal: `Another update executor owns this installation in an earlier Gateway's handoff store (${databasePath}). If that update has exited, run ${formatCliCommand("openclaw update repair")} to settle it.`,
    };
  }
  return {
    release: () => {
      if (!store.release(acquired.lease)) {
        throw new Error(`Could not release the earlier Gateway handoff fence in ${databasePath}.`);
      }
    },
  };
}

export async function assertLegacyGatewayCustodySettled(
  key: string,
  databasePath: string | undefined,
): Promise<void> {
  const fence = await fenceLegacyGatewayCustody(key, databasePath);
  if ("refusal" in fence) {
    throw new Error(fence.refusal);
  }
  fence.release();
}
