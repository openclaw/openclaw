import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
export const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
export function sqlFile(file, query, ...args) {
  using db = new DatabaseSync(file, { readOnly: true });
  return db.prepare(query).all(...args);
}

export const state = "/home/appuser/.openclaw";
export const live = path.join(state, "state/openclaw.sqlite");
export const prefix = path.join(state, "git-install");
export const trialFile = path.join(prefix, "releases/.trial");
export const launcher = path.join(prefix, "openclaw-launcher.mjs");
export const armFile = path.join(state, "cutover-arm.json");
export const tag = "fixture: verified committed PostgreSQL migration before listen";

export async function inspect(file, root, dsn, runId, expectedPresence, expectedLogicalMinReader) {
  const anchors = sqlFile(file, "SELECT store_id, engine, schema FROM openclaw_engine_anchor");
  assert.equal(anchors.length, 1);
  const [{ store_id, engine, schema }] = anchors;
  const anchor = { store_id, engine, schema };
  assert.equal(anchor.engine, "postgres");
  const pg = createRequire(path.join(root, "package.json"))("pg");
  const client = new pg.Client({
    connectionString: dsn,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
  });
  await client.connect();
  try {
    const rows = async (query, args = []) => (await client.query(query, args)).rows;
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const ownedNamespaces = (
      await rows(
        "SELECT nspname FROM pg_namespace WHERE nspowner=current_user::regrole::oid ORDER BY nspname",
      )
    ).map((row) => row.nspname);
    assert(ownedNamespaces.includes(anchor.schema));
    const ns = pg.escapeIdentifier(anchor.schema);
    const [meta] = await rows(`SELECT * FROM ${ns}.openclaw_schema_meta`);
    assert.equal(meta.store, "state");
    assert.equal(meta.store_id, anchor.store_id);
    const uint = (value) => {
      assert(
        (typeof value === "number" || typeof value === "string") && /^\d+$/u.test(String(value)),
        "invalid PostgreSQL schema integer",
      );
      const n = Number(value);
      assert(Number.isSafeInteger(n), "invalid PostgreSQL schema integer");
      return n;
    };
    const version = uint(meta.version);
    const engineMinReader = uint(meta.min_reader ?? meta.version);
    assert(
      engineMinReader >= (version === 0 ? 0 : 1) && engineMinReader <= version,
      "invalid PostgreSQL state reader floor",
    );
    const [logical] = await rows(`SELECT * FROM ${ns}.schema_meta WHERE meta_key='primary'`);
    assert.equal(uint(logical.schema_version), version);
    const hasLogicalMinReader = Object.hasOwn(logical, "min_reader");
    assert.equal(
      hasLogicalMinReader,
      expectedPresence,
      "unexpected logical reader-floor column presence",
    );
    const logicalMinReader =
      hasLogicalMinReader && logical.min_reader !== null ? uint(logical.min_reader) : null;
    if (expectedLogicalMinReader !== undefined) {
      assert.equal(
        logicalMinReader,
        expectedLogicalMinReader,
        "unexpected raw logical reader floor",
      );
    }
    const minReader = logicalMinReader ?? engineMinReader;
    assert.equal(minReader, engineMinReader, "PostgreSQL state reader floor mismatch");
    const vals = Object.fromEntries(
      (
        await rows(
          `SELECT state_key,value_json FROM ${ns}.config_machine_state
       WHERE state_key IN ('voicewake.triggers','proof.cutover.migrated','state.schema.contentVersion')`,
        )
      ).map(({ state_key, value_json }) => [state_key, JSON.parse(value_json)]),
    );
    const [run] = runId
      ? await rows(
          `SELECT run_id,phase,status,finished_at_ms,
        EXISTS (SELECT 1 FROM jsonb_array_elements(steps_json::jsonb) step
          WHERE step->>'step'='recovery:prepare' AND step->>'status'='completed') AS prepared,
        verification_json::jsonb->>'runningBuildId' AS running_build_id
        FROM ${ns}.update_runs WHERE run_id=$1`,
          [runId],
        )
      : [];
    return {
      anchor,
      version,
      minReader,
      logicalMinReader,
      hasLogicalMinReader,
      vals,
      run,
      ownedNamespaces,
    };
  } finally {
    await client.end();
  }
}

if (import.meta.main && process.argv[2] === "witness") {
  process.once("uncaughtExceptionMonitor", (error) => {
    try {
      const attempt = process.argv[4];
      if ((attempt !== "1" && attempt !== "2") || String(process.ppid) !== process.argv[3]) {
        return;
      }
      const stack = error.stack?.slice(0, 8192) ?? "";
      const message = stack.indexOf(error.message);
      if (message === -1) {
        return;
      }
      for (const frame of stack.slice(message + error.message.length).split("\n")) {
        const match = /^\s*at (?:[^()]*\()?([^()]+):([1-9][0-9]{0,5}):([1-9][0-9]{0,5})\)?$/u.exec(
          frame,
        );
        if (match && match[1] === import.meta.url) {
          fs.writeFileSync(
            `/tmp/cutover-evidence/witness-fault-${attempt}.json`,
            JSON.stringify({
              pid: process.ppid,
              source: "observe",
              line: Number(match[2]),
              column: Number(match[3]),
            }),
            { flag: "wx", mode: 0o644 },
          );
          return;
        }
      }
    } catch {}
  });
  const arm = json(armFile);
  const trial = json(trialFile);
  assert(fs.existsSync("/.dockerenv") && process.env.OPENCLAW_LAUNCHER_IPC === "1");
  assert.equal(process.env.OPENCLAW_STATE_DIR, state);
  assert.equal(trial.phase, "trial");
  assert.equal(trial.runId, arm.runId);
  assert.equal(trial.buildId, arm.next.buildId);
  assert.equal(trial.version, arm.next.version);
  const root = fs.realpathSync(path.resolve(prefix, trial.target));
  assert.equal(root, fs.realpathSync(path.join(prefix, "openclaw")));
  const build = json(path.join(root, "dist/build-info.json"));
  assert.equal(build.buildId, trial.buildId);
  assert.equal(build.commit, arm.next.commit);
  const manifest = json(path.join(path.dirname(root), ".restore"));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.runId, trial.runId);
  const entries = manifest.files.filter((entry) => entry.live === live);
  assert.equal(entries.length, 1);
  const image = entries[0].preimage;
  assert(image.startsWith(live + ".pre-") && path.dirname(image) === path.dirname(live));
  for (const suffix of ["-wal", "-shm", "-journal", ".seal"]) {
    assert(manifest.files.some((entry) => entry.live === live + suffix && entry.preimage === null));
  }
  const inspectHere = (file, expectedLogicalMinReader) =>
    inspect(
      file,
      root,
      process.env.OPENCLAW_DATABASE_DSN,
      trial.runId,
      arm.hasLogicalMinReader,
      expectedLogicalMinReader,
    );
  const active = await inspectHere(live, arm.migratedLogicalMinReader);
  const pre = await inspectHere(image, arm.logicalMinReader);
  assert.equal(active.anchor.schema, arm.sourceSchema);
  assert.equal(active.anchor.store_id, arm.storeId);
  assert.equal(active.version, arm.next.schema);
  assert(active.minReader > arm.previous.schema);
  assert.equal(active.vals["state.schema.contentVersion"], arm.next.schema);
  assert.equal(active.vals["proof.cutover.migrated"], true);
  assert.deepEqual(active.vals["voicewake.triggers"], [arm.marker]);
  assert.equal(pre.anchor.store_id, arm.storeId);
  assert.notEqual(pre.anchor.schema, active.anchor.schema);
  assert.equal(pre.version, arm.previous.schema);
  assert.equal(pre.minReader, arm.floor);
  assert.equal(pre.logicalMinReader, arm.logicalMinReader);
  assert.equal(pre.vals["state.schema.contentVersion"], arm.previous.schema);
  assert.equal(pre.vals["proof.cutover.migrated"], undefined);
  assert.deepEqual(pre.vals["voicewake.triggers"], [arm.marker]);
  assert.equal(pre.run?.run_id, trial.runId);
  assert.equal(pre.run.prepared, true, "rollback image lost post-capture ledger metadata");
  const imageSha = sha(image);
  assert.equal(pre.anchor.schema === arm.preparedSchema, arm.mode === "reuse");
  assert.equal(imageSha === arm.preparedSha, arm.mode === "reuse");
  assert(!fs.existsSync(path.join(path.dirname(root), ".postgres-recovery")));
  if (arm.mode === "recapture") {
    assert(
      !pre.ownedNamespaces.includes(arm.preparedSchema),
      "obsolete prepared namespace still present",
    );
  }
  const pid = Number(process.argv[3]);
  assert.equal(pid, process.ppid);
  assert.notEqual(pid, arm.oldPid);
  const evidence = {
    trial: { runId: trial.runId },
    attempt: trial.attempts,
    build: { buildId: build.buildId },
    pid,
    launcherSha: sha(launcher),
    active,
    pre,
    image,
    imageSha,
  };
  fs.writeFileSync(path.join(arm.artifacts, `migration-${pid}.json`), JSON.stringify(evidence), {
    flag: "wx",
    mode: 0o600,
  });
}
