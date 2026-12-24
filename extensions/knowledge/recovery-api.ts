import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { annotationEvidence } from "./src/annotations.js";
import { EvidenceInspector } from "./src/evidence-files.js";
import { stateSchema } from "./src/identity-store.js";
import { Scope } from "./src/model.js";
import { Receipt } from "./src/mutation-contract.js";
import { PublicationFiles } from "./src/publication-files.js";
import { digest } from "./src/scan-primitives.js";
import { isKnowledgeSchemaCurrent } from "./src/storage-schema.js";
import type { StorageTables } from "./src/storage-tables.js";
import { scopeKey, type Plan } from "./src/storage-types.js";
import { checkpointKey, Manifest } from "./src/store-manifest.js";
import { StoreRegistry } from "./src/store-registry.js";

type Review = {
  vault: string;
  scope: string;
  request: string;
  from: string;
  to: string;
  apply?: string;
};

function requireMatch(ok: unknown, reason: string): asserts ok {
  if (!ok) {
    throw new Error(`Knowledge recovery refused: ${reason}.`);
  }
}

function snapshot(db: DatabaseSync, review: Review) {
  requireMatch(isKnowledgeSchemaCurrent(db, stateSchema()), "unknown state schema");
  const sql = getNodeSqliteKysely<StorageTables>(db);
  const { rows } = executeSqliteQuerySync(
    db,
    sql.selectFrom("mutations").selectAll().where("state", "!=", "published").limit(2),
  );
  const row = rows[0];
  requireMatch(
    rows.length === 1 &&
      row?.state === "accepted" &&
      row.scope === review.scope &&
      row.request === review.request,
    "expected one matching accepted write",
  );
  // Earlier journals at this schema version predate the additive claim table.
  if (tableExists(db, "claim_publications_v1")) {
    const claim = executeSqliteQueryTakeFirstSync(
      db,
      sql
        .selectFrom("claim_publications_v1")
        .select("ordinal")
        .where("scope", "=", row.scope)
        .where("request", "=", row.request),
    );
    requireMatch(!claim, "claim batch requires separate review");
  }
  const checkpoint = executeSqliteQueryTakeFirstSync(
    db,
    sql
      .selectFrom("identities")
      .select("manifest")
      .where("agent_key", "=", checkpointKey(review.vault)),
  );
  requireMatch(checkpoint, "missing vault checkpoint");
  return { row, checkpoint };
}

function checkFiles(files: PublicationFiles, review: Review, current: ReturnType<typeof snapshot>) {
  const { row, checkpoint } = current;
  const plan: Plan = JSON.parse(row.plan);
  const receipt: unknown = JSON.parse(row.receipt);
  requireMatch(Check(Receipt, receipt), "unrecognized receipt");
  const { before, after, record } = plan;
  requireMatch(
    /^\d+:\d+$/.test(review.from) &&
      /^\d+:\d+$/.test(review.to) &&
      review.from !== review.to &&
      review.from.split(":")[1] === review.to.split(":")[1] &&
      files.identity() === review.to &&
      plan.rootIdentity === review.from,
    "expected only the reviewed device number to change",
  );
  requireMatch(
    Check(Manifest, before) &&
      Check(Manifest, after) &&
      before.vaultId === review.vault &&
      after.vaultId === review.vault &&
      after.generation === before.generation + 1 &&
      before.publicationId !== after.publicationId &&
      isDeepStrictEqual(JSON.parse(checkpoint.manifest), before),
    "vault checkpoint changed",
  );
  const [page, manifest] = plan.changes;
  requireMatch(
    plan.scope === row.scope &&
      !plan.members &&
      !plan.restored &&
      !plan.rememberPlan &&
      !plan.memoryImportRows &&
      !plan.source &&
      !plan.conversationWindow &&
      plan.changes.length === 2 &&
      page &&
      manifest &&
      plan.records?.length === 1 &&
      isDeepStrictEqual(plan.records[0], record) &&
      !receipt.operation &&
      !receipt.items &&
      receipt.state === "accepted" &&
      receipt.requestId === row.request &&
      record.metadata.id === record.id &&
      record.metadata.revision === record.revision &&
      record.revision > 1 &&
      receipt.id === record.id &&
      receipt.path === record.path &&
      receipt.revision === record.revision &&
      receipt.hash === record.hash &&
      page.path === `${row.scope}/${record.path}` &&
      page.before !== null &&
      page.after === record.raw &&
      digest(page.after) === record.hash &&
      manifest.path === "vault.json" &&
      manifest.before !== null &&
      isDeepStrictEqual(JSON.parse(manifest.before), before) &&
      isDeepStrictEqual(JSON.parse(manifest.after), after),
    "expected an intact single-record update",
  );
  for (const [index, change] of plan.changes.entries()) {
    const prefix = `${row.scope}/.knowledge-history/${row.request}/${index}`;
    requireMatch(
      change.stage === `${prefix}.stage` &&
        change.backup === `${prefix}.before` &&
        change.before !== null &&
        files.readBytes(change.path)?.equals(Buffer.from(change.before)) &&
        files.read(change.stage) === null &&
        files.read(change.backup) === null,
      "file changed or installation started",
    );
  }
  for (const [name, raw] of Object.entries(plan.descriptors ?? {})) {
    requireMatch(
      files.readBytes(`${row.scope}/${name}`)?.equals(Buffer.from(raw)),
      "source descriptor changed",
    );
  }
  // A plain edit can queue cited originals for Git even when it installs only the page and manifest.
  const originals = new Map(Object.entries(plan.originals ?? {}));
  const inspector = new EvidenceInspector(path.join(files.root, row.scope));
  for (const evidence of [
    ...(record.metadata.evidence ?? []),
    ...annotationEvidence(record.metadata),
  ]) {
    inspector.inspect(evidence);
    if (originals.get(evidence.path) === evidence.sha256) {
      originals.delete(evidence.path);
    }
  }
  requireMatch(originals.size === 0, "unverified Git original");
  requireMatch(JSON.stringify(plan) === row.plan, "unexpected plan encoding");
  return JSON.stringify({ ...plan, rootIdentity: review.to });
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function recoveryScope(scope: string) {
  const prefix = "conversation:";
  if (!scope.startsWith(prefix)) {
    return scope;
  }
  const conversation: Scope = { visibility: "conversation", sessionId: scope.slice(prefix.length) };
  requireMatch(
    Check(Scope, conversation),
    "invalid --scope. Copy the scope reported by knowledge_status before the interruption",
  );
  return scopeKey(conversation);
}

export function recoverDevice(
  input: Review,
  owner: { stateDir: string; assertCurrent: () => void },
) {
  owner.assertCurrent();
  const review = { ...input, scope: recoveryScope(input.scope) };
  requireMatch(uuid.test(review.vault), "invalid vault ID");
  const directory = path.join(owner.stateDir, "knowledge", "stores", review.vault);
  const filename = path.join(directory, "state.sqlite");
  const root = path.join(directory, "vault");
  const registry = new StoreRegistry(path.join(owner.stateDir, "knowledge"), { readOnly: true });
  try {
    const { stores, bindings, pending } = registry.snapshot();
    const registered = stores[review.vault];
    requireMatch(
      !pending &&
        registered?.state === "ready" &&
        registered.present &&
        registered.root === root &&
        registered.statePath === filename &&
        Object.values(bindings).includes(review.vault),
      "expected the registered, bound Knowledge store",
    );
  } finally {
    registry.close();
  }
  const original = lstatSync(filename);
  requireMatch(
    realpathSync(root) === root && original.isFile() && original.nlink === 1,
    "unsafe store path",
  );
  const db =
    review.apply === undefined
      ? openNodeSqliteDatabase(filename, { readOnly: true })
      : openNodeSqliteDatabase(resolveExistingSqliteFileUri(filename));
  try {
    const current = snapshot(db, review);
    const files = new PublicationFiles(root);
    const plan = checkFiles(files, review, current);
    const hash = digest(current.row.plan);
    if (review.apply === undefined) {
      return { applied: false, hash };
    }
    const now = lstatSync(filename);
    requireMatch(
      review.apply === hash &&
        files.identity() === review.to &&
        now.dev === original.dev &&
        now.ino === original.ino &&
        now.nlink === 1,
      "reviewed plan or store changed",
    );
    owner.assertCurrent();
    runSqliteImmediateTransactionSync(
      db,
      () => {
        requireMatch(
          isDeepStrictEqual(snapshot(db, review), current),
          "write changed after review",
        );
        const sql = getNodeSqliteKysely<StorageTables>(db);
        owner.assertCurrent();
        const result = executeSqliteQuerySync(
          db,
          sql
            .updateTable("mutations")
            .set({ plan })
            .where("scope", "=", review.scope)
            .where("request", "=", review.request)
            .where("state", "=", "accepted")
            .where("plan", "=", current.row.plan),
        );
        requireMatch(result.numAffectedRows === 1n, "write changed during recovery");
      },
      { operationLabel: "knowledge.recoverDevice" },
    );
    return { applied: true, hash };
  } finally {
    db.close();
  }
}
