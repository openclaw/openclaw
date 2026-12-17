import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  armFile,
  inspect,
  json,
  launcher,
  live,
  prefix,
  sha,
  sqlFile,
  tag,
  trialFile,
} from "./observe.mjs";

export async function inputs(directory, requestedVersion) {
  const bound = json(path.join(directory, "fixture.json"));
  const admission = json(path.join(directory, "admission.json"));
  assert.equal(requestedVersion, bound.previous.version);
  assert.equal(bound.previous.version, admission.version);
  const { CUTOVER_T_COMMIT, CUTOVER_T_SHA256, CUTOVER_NEXT_SHA256 } = process.env;
  assert.match(CUTOVER_T_COMMIT, /^[a-f0-9]{40}$/u);
  assert.equal(admission.source, CUTOVER_T_COMMIT);
  assert.equal(admission.tSha256, CUTOVER_T_SHA256);
  assert.equal(bound.sourceCommit, admission.source);
  assert.equal(bound.previous.buildId, admission.buildId);
  assert.equal(bound.previous.commit, admission.packageCommit);
  assert.equal(bound.next.commit, admission.source);
  if (admission.packageCommit === null) {
    assert.match(admission.manifestSha256, /^[a-f0-9]{64}$/u);
  } else {
    assert.equal(admission.packageCommit, admission.source);
  }
  for (const [file, digest, expected] of [
    ["t", CUTOVER_T_SHA256, bound.previous],
    ["next", CUTOVER_NEXT_SHA256, bound.next],
  ]) {
    assert.match(digest, /^[a-f0-9]{64}$/u);
    const tgz = path.join(directory, `${file}.tgz`);
    const hash = createHash("sha256");
    for await (const data of fs.createReadStream(tgz)) {
      hash.update(data);
    }
    assert.equal(hash.digest("hex"), digest);
    const read = (name) =>
      JSON.parse(execFileSync("tar", ["-xOf", tgz, "package/" + name], { encoding: "utf8" }));
    const build = read("dist/build-info.json");
    const manifest = read("package.json");
    assert.equal(manifest.name, "openclaw");
    assert.equal(manifest.version, expected.version);
    assert.equal(build.version, expected.version);
    assert.equal(build.buildId, expected.buildId);
    assert.equal(build.commit, expected.commit);
    assert.deepEqual(manifest.openclaw.schemaVersions, {
      state: expected.schema,
      agent: expected.agentSchema,
    });
  }
  assert.equal(bound.next.schema, bound.previous.schema + 1);
  assert.equal(bound.next.agentSchema, bound.previous.agentSchema);
  assert.notEqual(bound.previous.buildId, bound.next.buildId);
  return bound;
}

export async function assertFresh(root, dsn, mode) {
  assert(["reuse", "recapture"].includes(mode));
  const db = new URL(dsn).pathname.slice(1);
  assert.match(db, new RegExp("^cutover_" + mode + "_[a-f0-9]{12}$", "u"));
  const pg = createRequire(path.join(root, "package.json"))("pg");
  const client = new pg.Client({
    connectionString: dsn,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
  });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT current_database() AS db, current_user AS role,
      rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user`);
    assert.deepEqual(rows, [
      {
        db,
        role: db,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    ]);
    assert.deepEqual(
      (
        await client.query(`SELECT nspname FROM pg_namespace
      WHERE left(nspname,3) <> 'pg_' AND nspname NOT IN ('public','information_schema')`)
      ).rows,
      [],
    );
  } finally {
    await client.end();
  }
}

function launcherHash() {
  const text = fs.readFileSync(launcher, "utf8");
  const re = /^\/\/ OpenClaw launcher digest: ([a-f0-9]{64})\n/mu;
  const match = re.exec(text);
  assert(match);
  assert.equal(createHash("sha256").update(text.replace(re, "")).digest("hex"), match[1]);
  return sha(launcher);
}

export async function qualify({
  bound,
  mode,
  artifacts,
  packageRoot,
  bin,
  env,
  run,
  updateTo,
  ready,
  port,
  probe,
  gateway,
  servicePid,
  beforePid,
  workspace,
  writeJson,
  output,
}) {
  const { previous, next } = bound;
  const who = async (name) => {
    const target = await probe(name, previous.version);
    assert.equal(target.server.buildId, previous.buildId);
  };
  const set = async (name, marker) =>
    assert.deepEqual(await gateway(name, "voicewake.set", { triggers: [marker] }), {
      triggers: [marker],
    });
  const get = async (name, marker) =>
    assert.deepEqual(await gateway(name, "voicewake.get", {}), { triggers: [marker] });
  const physical = (file, runId) => inspect(file, packageRoot, env.OPENCLAW_DATABASE_DSN, runId);
  await who("before-build");
  const seed = "cutover-seed-" + randomUUID();
  await set("seed-ack", seed);
  await get("seed-read", seed);
  const before = await physical(live);
  assert.equal(before.version, previous.schema);
  assert.deepEqual(before.vals["voicewake.triggers"], [seed]);
  assert.equal(before.vals["proof.cutover.migrated"], undefined);
  writeJson("state-before", before);

  const update = await updateTo("prepare", "/inputs/next.tgz", ["--no-restart"]);
  assert.equal(update.exitCode, 0);
  const rec = output("prepare");
  const trial = json(trialFile);
  const { runId } = trial;
  assert.equal(rec.trigger, "cli");
  assert.equal(rec.phase, "activating");
  assert.equal(rec.status, "running");
  assert.equal(rec.before.version, previous.version);
  assert.equal(rec.after.version, next.version);
  assert.equal(rec.after.buildId, next.buildId);
  assert.equal(trial.phase, "pending");
  assert.equal(trial.attempts, 0);
  assert.equal(runId, rec.runId);
  assert.equal(trial.version, next.version);
  assert.equal(trial.buildId, next.buildId);
  assert(rec.steps.some((s) => s.step === "recovery:prepare" && s.status === "completed"));
  const root = path.resolve(prefix, trial.target);
  const old = fs.realpathSync(path.resolve(prefix, trial.previous));
  assert.equal(old, fs.realpathSync(packageRoot));
  assert.equal(old, fs.realpathSync(path.join(prefix, "openclaw")));
  assert.equal(json(path.join(root, "dist/build-info.json")).buildId, next.buildId);
  const dir = path.join(path.dirname(root), ".postgres-recovery");
  const receipts = path.join(dir, "receipts.sqlite");
  assert.equal(sqlFile(receipts, "PRAGMA user_version")[0].user_version, 1);
  const matches = sqlFile(
    receipts,
    "SELECT * FROM prepared_postgres_recovery WHERE source_path=? AND run_id=?",
    live,
    runId,
  );
  assert.equal(matches.length, 1);
  const [capture] = matches;
  assert.equal(capture.anchor_name, createHash("sha256").update(live).digest("hex") + ".sqlite");
  assert.equal(capture.refresh_metadata, 1);
  assert.match(capture.source_generation, /^[a-f0-9]{64}$/u);
  assert.match(capture.image_generation, /^[a-f0-9]{64}$/u);
  const image = path.join(dir, capture.anchor_name);
  assert.equal(sha(image), capture.anchor_sha256);
  const prep = await physical(image, runId);
  assert.notEqual(prep.anchor.schema, before.anchor.schema);
  assert.equal(prep.anchor.store_id, before.anchor.store_id);
  assert.equal(prep.version, previous.schema);
  assert.equal(prep.minReader, before.minReader);
  assert.equal(prep.logicalMinReader, before.logicalMinReader);
  assert.deepEqual(prep.vals["voicewake.triggers"], [seed]);
  assert.equal(
    prep.run?.prepared,
    false,
    "captured ledger already contained later prepare completion",
  );
  writeJson("captured", { runId, receipt: capture, image: prep });

  await who("after-capture-build");
  assert.equal(await servicePid("after-capture-pid"), beforePid);
  await get("after-capture-read", seed);
  const acknowledged = "cutover-ack-" + randomUUID();
  const marker = mode === "recapture" ? acknowledged : seed;
  const doc = { agentId: "main", name: "TOOLS.md" };
  const readWorkspace = async (name) => {
    const result = await gateway(name, "agents.files.get", doc);
    assert.equal(result.workspace, workspace);
    assert.equal(result.file.content, acknowledged);
    assert.equal(result.file.hash, sha(path.join(workspace, doc.name)));
  };
  if (mode === "reuse") {
    const ack = await gateway("after-capture-ack", "agents.files.set", {
      ...doc,
      content: acknowledged,
      expectedWorkspace: workspace,
    });
    assert.equal(ack.ok, true);
    assert.equal(ack.file.content, acknowledged);
    await readWorkspace("after-capture-reread");
  } else {
    assert.equal(mode, "recapture");
    await set("after-capture-ack", acknowledged);
    await get("after-capture-reread", acknowledged);
  }
  const now = await physical(live, runId);
  assert.deepEqual(now.vals["voicewake.triggers"], [marker]);
  assert.equal(now.version, previous.schema);
  assert.deepEqual(now.anchor, before.anchor);
  assert.equal(now.run?.prepared, true);
  const stillPrepared = await physical(image, runId);
  assert.deepEqual(stillPrepared.anchor, prep.anchor);
  assert.deepEqual(stillPrepared.vals, prep.vals);
  assert.deepEqual(stillPrepared.run, prep.run);
  assert.equal(stillPrepared.version, previous.schema);
  assert.equal(sha(image), capture.anchor_sha256);
  assert.equal(await servicePid("ack-pid"), beforePid);
  assert.equal(json(trialFile).phase, "pending");
  const unit = fs.readFileSync(
    path.join(env.HOME, ".config/systemd/user/openclaw-gateway.service"),
    "utf8",
  );
  assert(
    unit
      .split("\n")
      .some(
        (line) =>
          line.startsWith("ExecStart=") && line.includes(launcher) && line.includes("gateway"),
      ),
  );
  const frozen = launcherHash();
  const postCaptureAck = {
    method: mode === "reuse" ? "agents.files.set" : "voicewake.set",
    value: acknowledged,
    pid: beforePid,
    buildId: previous.buildId,
  };
  writeJson("pre-activation", {
    runId,
    mode,
    postCaptureAck,
    sourceMarker: marker,
    preparedMarker: seed,
    launcherSha: frozen,
  });
  fs.writeFileSync(
    armFile,
    JSON.stringify({
      previous,
      next,
      mode,
      marker,
      oldPid: beforePid,
      sourceSchema: before.anchor.schema,
      storeId: before.anchor.store_id,
      floor: before.minReader,
      logicalMinReader: before.logicalMinReader,
      artifacts,
      runId,
      preparedSchema: prep.anchor.schema,
      preparedSha: capture.anchor_sha256,
    }),
    { flag: "wx", mode: 0o600 },
  );

  await run("activate", path.join(bin, "systemctl"), [
    "--user",
    "restart",
    "openclaw-gateway.service",
  ]);
  const until = Number(process.env.CELL_DEADLINE_EPOCH_SECONDS) * 1000 - 90_000;
  let settled;
  while (Date.now() < until) {
    settled = json(trialFile);
    assert.equal(settled.runId, runId);
    assert.notEqual(settled.phase, "committed");
    if (settled.phase === "rolled-back" && settled.reported) {
      break;
    }
    await sleep(500);
  }
  assert.equal(settled?.phase, "rolled-back");
  assert.equal(settled.reported, true);
  assert.equal(settled.outcome?.status, "rolled-back");
  assert(settled.outcome.stderrTail?.includes(tag));
  const witnesses = fs
    .readdirSync(artifacts)
    .filter((name) => /^migration-\d+\.json$/u.test(name))
    .map((name) => json(path.join(artifacts, name)))
    .toSorted((a, b) => a.attempt - b.attempt);
  assert(witnesses.length > 0);
  assert.equal(witnesses.length, settled.attempts);
  const [w] = witnesses;
  for (const [index, v] of witnesses.entries()) {
    assert.equal(v.attempt, index + 1);
    assert.equal(v.trial.runId, runId);
    assert.equal(v.launcherSha, frozen);
    assert.deepEqual(v.pre.anchor, w.pre.anchor);
    assert.equal(v.imageSha, w.imageSha);
  }
  await ready("rollback-ready", port);
  await who("rollback-build");
  const restoredPid = await servicePid("rollback-pid", beforePid);
  assert.notEqual(restoredPid, beforePid);
  assert.equal(fs.realpathSync(path.join(prefix, "openclaw")), old);
  assert.equal(launcherHash(), frozen);
  assert(!fs.existsSync(w.image));
  assert(!fs.existsSync(dir));
  const after = await physical(live, runId);
  assert.deepEqual(after.anchor, w.pre.anchor);
  assert.equal(after.version, previous.schema);
  assert.equal(after.minReader, before.minReader);
  assert.equal(after.logicalMinReader, before.logicalMinReader);
  assert.equal(after.vals["proof.cutover.migrated"], undefined);
  assert.deepEqual(after.vals["voicewake.triggers"], [marker]);
  await get("rollback-read", marker);
  if (mode === "reuse") {
    await readWorkspace("rollback-workspace-read");
  }

  const expires = Math.min(until, Date.now() + 60_000);
  let ledger;
  do {
    ledger = (await gateway("ledger", "update.runs.get", { runId })).run;
    if (ledger?.phase === "finished" && ledger.verification?.coreReady) {
      break;
    }
    await sleep(500);
  } while (Date.now() < expires);
  assert.equal(ledger.runId, runId);
  assert.equal(ledger.phase, "finished");
  assert(["failed", "rolled-back"].includes(ledger.status));
  const verification = ledger.verification;
  assert.equal(verification.rollbackOutcome.status, "succeeded");
  assert.equal(verification.runningBuildId, previous.buildId);
  assert.equal(verification.runningVersion, previous.version);
  assert.equal(verification.coreReady, true);
  const dbRun = (await physical(live, runId)).run;
  assert.equal(dbRun.run_id, runId);
  assert.equal(dbRun.phase, ledger.phase);
  assert.equal(dbRun.status, ledger.status);
  assert(Number(dbRun.finished_at_ms) > 0);
  assert.equal(dbRun.running_build_id, previous.buildId);
  await run("recorded-run", "openclaw", ["update", "status", "--json"]);
  const status = output("recorded-run");
  assert.equal(status.activeRun ?? null, null);
  assert.equal(status.lastRun.runId, runId);
  assert.equal(status.releaseStatus.trial.phase, "rolled-back");
  const log = fs.readFileSync(env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG, "utf8");
  const decision = mode === "reuse" ? "reused" : "copied";
  assert(log.includes(`Recovery image ${decision}: ${live},`));
  const post = "cutover-restored-" + randomUUID();
  await set("restored-write", post);
  await get("restored-reread", post);
  assert.deepEqual((await physical(live, runId)).vals["voicewake.triggers"], [post]);
  writeJson("product-evidence", {
    mode,
    runId,
    decision,
    postCaptureAck,
    preparedMarker: seed,
    originalMarker: marker,
    postRestoreMarker: post,
    source: before.anchor,
    prepared: prep.anchor,
    restoredAnchor: after.anchor,
    ownedNamespaces: after.ownedNamespaces,
    restoredPid,
    ledger: {
      phase: ledger.phase,
      status: ledger.status,
      verification: {
        runningBuildId: verification.runningBuildId,
        runningVersion: verification.runningVersion,
        coreReady: verification.coreReady,
        rollbackOutcome: { status: verification.rollbackOutcome.status },
      },
    },
  });
}
