import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { PublicationFiles } from "./publication-files.js";
import type { StorageTables } from "./storage-tables.js";
import { blocked, canonical, isSingleRecordUpdate, type JournalPlan } from "./storage-types.js";
import { checkpointKey, isStoreManifest, type Manifest } from "./store-manifest.js";

type AdmittedStore = {
  root: string;
  vaultId: string;
  publicationId: string;
  writesEnabled: boolean;
};

export function assertStoreIdentity(
  db: DatabaseSync,
  files: PublicationFiles,
  store: AdmittedStore,
  allowed?: Manifest,
  fallback?: string | null,
): Manifest {
  const manifest: unknown = JSON.parse(files.read("vault.json") ?? fallback ?? "null");
  const checkpoint = db
    .prepare("SELECT manifest FROM identities WHERE agent_key=?")
    .get(checkpointKey(store.vaultId));
  if (
    !isStoreManifest(manifest, store) ||
    !checkpoint ||
    (canonical(manifest) !== canonical(JSON.parse(String(checkpoint.manifest))) &&
      canonical(manifest) !== canonical(allowed))
  ) {
    throw new Error("Knowledge vault identity mismatch; recovery review required.");
  }
  return manifest;
}

export function assertNoPendingPublication(db: DatabaseSync, store: AdmittedStore) {
  if (db.prepare("SELECT 1 FROM mutations WHERE state!='published' LIMIT 1").get()) {
    throw db.isTransaction ? blocked() : publicationBlocked(db, store);
  }
}

export function publicationBlocked(db: DatabaseSync, store: AdmittedStore): Error {
  return publisherRootChanged(db, store)
    ? new Error(
        "Knowledge publication blocked because the vault root identity changed. Ask the store owner to review recovery before retrying. No partial catalog returned.",
      )
    : blocked();
}

export function assertPublishedReadable(db: DatabaseSync, store: AdmittedStore): boolean {
  const pending = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StorageTables>(db)
      .selectFrom("mutations")
      .select(["state", "plan", "receipt"])
      .where("state", "!=", "published")
      .limit(2),
  ).rows;
  if (
    pending.length &&
    (pending.length > 1 || !store.writesEnabled || !recordUpdateNotStarted(pending[0]!, store.root))
  ) {
    assertNoPendingPublication(db, store);
  }
  return pending.length > 0;
}

function recordUpdateNotStarted(
  row: Pick<StorageTables["mutations"], "state" | "plan" | "receipt">,
  root: string,
): boolean {
  if (row.state !== "accepted") {
    return false;
  }
  try {
    const plan: JournalPlan = JSON.parse(row.plan);
    if (
      !isSingleRecordUpdate(plan, JSON.parse(row.receipt)) ||
      plan.record.lifecycle !== "active"
    ) {
      return false;
    }
    const files = new PublicationFiles(root);
    return plan.changes.every((change) => files.isUntouchedUpdate(change));
  } catch {
    return false;
  }
}

function publisherRootChanged(db: DatabaseSync, store: AdmittedStore): boolean {
  try {
    const pending = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("mutations")
        .select((eb) =>
          eb
            .fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.rootIdentity")])
            .as("root"),
        )
        .where("state", "!=", "published")
        .where("state", "in", ["accepted", "bulk"])
        .limit(1),
    );
    return (
      typeof pending?.root === "string" &&
      /^\d+:\d+$/.test(pending.root) &&
      pending.root !== new PublicationFiles(store.root).identity()
    );
  } catch {
    return false;
  }
}
