import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const digest = /^[a-f0-9]{64}$/u;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const shaFile = (file) => sha(fs.readFileSync(file));

export function workspaceAck(response, workspace, content, writing = false) {
  if (writing) {
    assert.equal(response.ok, true);
  }
  assert.equal(response.agentId, "main");
  assert.equal(response.workspace, workspace);
  assert.equal(response.file.name, "MEMORY.md");
  assert.equal(response.file.path, path.join(workspace, "MEMORY.md"));
  assert.equal(response.file.missing, false);
  assert.equal(response.file.content, content);
  assert.equal(response.file.hash, sha(content));
  return response.file.hash;
}

export function requirePreparedReceipt(owner, row, runId, live) {
  assert.equal(owner, runId);
  assert.equal(row.run_id, runId);
  assert.equal(row.source_path, live);
  assert.equal(row.anchor_name, sha(live) + ".sqlite");
  assert.equal(row.retired, 0);
  assert.equal(row.refresh_metadata, 1);
  for (const key of [
    "source_generation",
    "image_generation",
    "database_identity",
    "anchor_sha256",
  ]) {
    assert.match(row[key], digest);
  }
}

export function readPreparedReceipt(prefix, trial, live) {
  const dir = path.join(path.dirname(path.resolve(prefix, trial.target)), ".postgres-recovery");
  using db = new DatabaseSync(path.join(dir, "receipts.sqlite"), { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  const owners = db.prepare("SELECT run_id FROM recovery_run").all();
  assert.equal(owners.length, 1);
  const matches = db
    .prepare("SELECT * FROM prepared_postgres_recovery WHERE source_path=?")
    .all(live);
  assert.equal(matches.length, 1);
  const [row] = matches;
  requirePreparedReceipt(owners[0].run_id, row, trial.runId, live);
  const file = path.join(dir, row.anchor_name);
  assert(fs.lstatSync(file).isFile());
  assert.equal(shaFile(file), row.anchor_sha256);
  return { row, file };
}

export async function physicalState(client, escapeIdentifier, file, store) {
  const { rows: namespaces } = await client.query(
    "SELECT oid::text AS oid FROM pg_namespace WHERE nspname=$1",
    [store.namespace],
  );
  assert.equal(namespaces.length, 1);
  assert.match(namespaces[0].oid, /^[1-9][0-9]*$/u);
  const { rows } = await client.query(
    "SELECT * FROM " + escapeIdentifier(store.namespace) + ".schema_meta WHERE meta_key='primary'",
  );
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].schema_version), Number(store.metadata.version));
  const hasLogicalMinReader = Object.hasOwn(rows[0], "min_reader");
  const logicalMinReader = hasLogicalMinReader ? rows[0].min_reader : null;
  const version = Number(store.metadata.version);
  const minReader = Number(store.metadata.min_reader ?? store.metadata.version);
  assert(
    Number.isSafeInteger(version) &&
      Number.isSafeInteger(minReader) &&
      minReader > 0 &&
      minReader <= version,
  );
  if (logicalMinReader !== null) {
    assert.equal(Number(logicalMinReader), minReader);
  }
  return {
    namespace: store.namespace,
    oid: namespaces[0].oid,
    storeId: store.storeId,
    version,
    minReader,
    hasLogicalMinReader,
    logicalMinReader,
    anchorSha256: shaFile(file),
  };
}

export function verifyCapture(
  source,
  image,
  row,
  initialNamespaces,
  preparedNamespaces,
  expectedPayload,
  observedPayload,
) {
  assert.match(image.namespace, /^restore_[0-9a-f]{32}$/u);
  assert.notEqual(image.namespace, source.namespace);
  assert.notEqual(image.oid, source.oid);
  assert(!initialNamespaces.includes(image.namespace));
  assert(preparedNamespaces.includes(image.namespace));
  for (const key of [
    "storeId",
    "version",
    "minReader",
    "hasLogicalMinReader",
    "logicalMinReader",
  ]) {
    assert.equal(image[key], source[key], "captured " + key);
  }
  assert.equal(image.anchorSha256, row.anchor_sha256);
  assert.deepEqual(observedPayload, expectedPayload, "captured payload");
}

export function verifyReuse(capture, runId, image, payload) {
  assert.equal(capture.runId, runId, "wrong creating run");
  assert.deepEqual(image, capture.image, "manifest preimage is not the captured physical image");
  assert.deepEqual(payload, capture.payload, "reused payload changed");
}

export function verifyPublication(output, live, decision) {
  const lines = output
    .split(/\r?\n/u)
    .filter((line) =>
      ["reused", "copied"].some((kind) =>
        line.includes("Recovery image " + kind + ": " + live + ","),
      ),
    );
  assert.equal(lines.length, 1, "missing or ambiguous state publication decision");
  assert(
    lines[0].includes("Recovery image " + decision + ": " + live + ","),
    "wrong state publication decision",
  );
}

export async function copySnapshot(client, source) {
  assert.match(source, /^[a-z_][a-z0-9_]{0,62}$/u);
  const cols = '"state_key","value_json","updated_at_ms"';
  const sqlPattern =
    '^INSERT INTO "restore_[a-f0-9]{32}"\\."config_machine_state" \\(' +
    cols +
    "\\) SELECT " +
    cols +
    ' FROM "' +
    source +
    '"\\."config_machine_state"$';
  const {
    rows: [row],
  } = await client.query(
    "SELECT i.stats_reset::text AS epoch, i.dealloc::text AS dealloc, totals.* FROM pg_stat_statements_info i " +
      "CROSS JOIN (SELECT coalesce(sum(calls),0)::text AS calls, coalesce(sum(rows),0)::text AS rows " +
      "FROM pg_stat_statements WHERE toplevel AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) " +
      "AND userid=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND query ~ $1) totals",
    [sqlPattern],
  );
  assert(row.epoch && row.dealloc === "0", "invalidated PostgreSQL statement-count epoch");
  const result = { epoch: row.epoch, calls: Number(row.calls), rows: Number(row.rows) };
  for (const n of [result.calls, result.rows]) {
    assert(Number.isSafeInteger(n) && n >= 0);
  }
  return result;
}

export function phaseCounts(snapshots, seededRows) {
  const { beforePrepare, afterPrepare, beforeStop, afterReady, afterStop } = snapshots;
  assert.equal(beforePrepare.calls, 0, "source already copied before measurement");
  function delta(a, b) {
    assert.equal(a.epoch, b.epoch, "PostgreSQL statistics reset during measurement");
    assert(b.calls >= a.calls && b.rows >= a.rows, "decreasing copy counters");
    return { calls: b.calls - a.calls, rows: b.rows - a.rows };
  }
  const result = {
    prepare: delta(beforePrepare, afterPrepare),
    betweenPrepareAndStop: delta(afterPrepare, beforeStop),
    stopThroughReady: delta(beforeStop, afterReady),
    afterReadyToExit: delta(afterReady, afterStop),
    full: delta(beforePrepare, afterStop),
  };
  assert(
    result.full.calls > 0 && result.full.rows >= seededRows,
    "no observed whole-store copy of seeded table",
  );
  return result;
}

export function recoveryPublishMs(stderr, stdout) {
  const span = [
    ...stderr.matchAll(
      /^\[gateway\] startup trace: cli\.bootstrap\.state-upgrade\.recovery-publish (\d+(?:\.\d+)?)ms\s/gmu,
    ),
  ];
  const mirror = [
    ...stdout.matchAll(
      /^\[gateway\] startup trace: process\.bootstrap\.cli\.bootstrap\.state-upgrade\.recovery-publish (\d+(?:\.\d+)?)ms\s/gmu,
    ),
  ];
  assert.equal(span.length, 1, "missing or ambiguous recovery publication span");
  assert.equal(mirror.length, 1, "missing or ambiguous recovery publication trace mirror");
  const ms = Number(span[0][1]);
  assert(
    Number.isFinite(ms) && ms > 0 && Math.abs(ms - Number(mirror[0][1])) <= 0.11,
    "inconsistent recovery publication duration",
  );
  return ms;
}
