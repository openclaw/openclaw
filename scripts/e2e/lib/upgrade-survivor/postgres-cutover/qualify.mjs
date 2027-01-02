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
  const { builds: bound } = json(path.join(directory, "provenance.json"));
  assert.equal(typeof bound.hasLogicalMinReader, "boolean");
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
      state: file === "t" ? expected.announcedSchema : expected.schema,
      agent: expected.agentSchema,
    });
  }
  assert(
    Number.isSafeInteger(bound.previous.announcedSchema) && bound.previous.announcedSchema > 0,
  );
  assert.equal(
    bound.previous.schema,
    bound.previous.announcedSchema === 43 ? 42 : bound.previous.announcedSchema,
  );
  assert.equal(bound.next.schema, bound.previous.announcedSchema + 1);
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

async function witnessCaptureRead({ prepare, activeCapture, read, seed, deadline }) {
  let finished = false;
  const update = Promise.resolve()
    .then(prepare)
    .finally(() => {
      finished = true;
    });
  const witness = async () => {
    while (Date.now() < deadline) {
      if (finished) {
        break;
      }
      const runId = await activeCapture();
      if (runId && !finished) {
        const expected = { triggers: [seed] };
        let bytes = Buffer.alloc(0);
        /** @type {{ sample?: Promise<PromiseSettledResult<void>[]> }} */
        const response = {};
        const confirm = async () => {
          assert(Date.now() < deadline && !finished, "Gateway read completed after preparation");
          assert.equal(
            await activeCapture(),
            runId,
            "Gateway read did not finish during the same capture",
          );
          assert(Date.now() < deadline, "Gateway capture observation exceeded the deadline");
        };
        const [command] = await Promise.allSettled([
          read((chunk) => {
            assert(bytes.length + chunk.length <= 4096, "Oversized capture RPC response");
            bytes = Buffer.concat([bytes, chunk]);
            if (response.sample || bytes.at(-1) !== 10) {
              return;
            }
            let value;
            try {
              value = JSON.parse(bytes.toString("utf8"));
            } catch {
              return;
            }
            assert.deepEqual(value, expected);
            response.sample = Promise.allSettled([confirm()]);
          }),
        ]);
        const [observed] = (await response.sample) ?? [];
        if (command.status === "rejected") {
          throw command.reason;
        }
        assert.deepEqual(command.value, expected);
        assert(observed, "Missing complete capture RPC response");
        if (observed.status === "rejected") {
          throw observed.reason;
        }
        assert(Date.now() < deadline, "Gateway read exceeded the deadline");
        return runId;
      }
      await sleep(50);
    }
    throw new Error("No in-progress online capture observed before the Gateway read deadline");
  };
  const [prepared, observed] = await Promise.allSettled([update, witness()]);
  if (prepared.status === "rejected") {
    throw prepared.reason;
  }
  if (observed.status === "rejected") {
    throw observed.reason;
  }
  return { update: prepared.value, captureReadRunId: observed.value };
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
  const physical = (file, runId) =>
    inspect(file, packageRoot, env.OPENCLAW_DATABASE_DSN, runId, bound.hasLogicalMinReader);
  await who("before-build");
  const seed = "cutover-seed-" + randomUUID();
  await set("seed-ack", seed);
  await get("seed-read", seed);
  const before = await physical(live);
  assert.equal(before.version, previous.schema);
  assert.deepEqual(before.vals["voicewake.triggers"], [seed]);
  assert.equal(before.vals["proof.cutover.migrated"], undefined);
  writeJson("state-before", before);

  const pg = createRequire(path.join(packageRoot, "package.json"))("pg");
  const observer = new pg.Client({
    connectionString: env.OPENCLAW_DATABASE_DSN,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
  });
  await observer.connect();
  const { update, captureReadRunId } = await (async () => {
    try {
      const activeCapture = async () => {
        const ledger = `${pg.escapeIdentifier(before.anchor.schema)}.update_runs`;
        const presence = await observer.query("SELECT to_regclass($1) AS ledger", [ledger]);
        if (presence.rows[0].ledger === null) {
          return undefined;
        }
        const { rows } = await observer.query(`SELECT run_id FROM ${ledger}
          WHERE status = 'running' AND EXISTS (SELECT 1 FROM jsonb_array_elements(steps_json::jsonb) step
            WHERE step->>'step' = 'recovery:prepare' AND step->>'status' = 'in_progress') LIMIT 2`);
        assert(rows.length <= 1, "Ambiguous active online capture");
        return rows[0]?.run_id;
      };
      assert.equal(await activeCapture(), undefined, "A prior capture is already active");
      return await witnessCaptureRead({
        prepare: () => updateTo("prepare", "/inputs/next.tgz", ["--no-restart"]),
        activeCapture,
        seed,
        read: (onStdout) => gateway("during-capture-read", "voicewake.get", {}, onStdout),
        deadline:
          Number(env.CELL_DEADLINE_EPOCH_SECONDS ?? process.env.CELL_DEADLINE_EPOCH_SECONDS) *
            1000 -
          90_000,
      });
    } finally {
      await observer.end();
    }
  })();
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
  assert.equal(captureReadRunId, runId);
  writeJson("during-capture-rpc", { method: "voicewake.get", runId, seed });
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
  const doc = { agentId: "main", name: "MEMORY.md" };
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
      migratedLogicalMinReader: before.logicalMinReader === null ? null : next.schema,
      hasLogicalMinReader: before.hasLogicalMinReader,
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
  const finalState = await physical(live, runId);
  assert.deepEqual(finalState.vals["voicewake.triggers"], [post]);
  writeJson("state-restored", finalState);
  writeJson("product-evidence", {
    mode,
    runId,
    decision,
    attempts: settled.attempts,
    postCaptureAck,
    preparedMarker: seed,
    originalMarker: marker,
    postRestoreMarker: post,
    source: before.anchor,
    prepared: prep.anchor,
    restoredAnchor: after.anchor,
    ownedNamespaces: finalState.ownedNamespaces,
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

let producerVerificationStage = "load-validator";

async function authenticateProducer(env) {
  const { validateArtifactMetadata, validateActionsArtifactProducerJob } =
    await import("../../../../lib/actions-artifact-archive.mjs");
  producerVerificationStage = "arguments";
  const repo = env.GITHUB_REPOSITORY,
    source = env.T_SOURCE;
  const decimal = (value) =>
    typeof value === "string" &&
    /^[1-9][0-9]*$/u.test(value) &&
    Number.isSafeInteger(Number(value));
  const isCommit = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
  assert.equal(repo, "openclaw/openclaw");
  assert(isCommit(source) && isCommit(env.CUTOVER_HARNESS_SHA));
  assert(decimal(env.CUTOVER_ARTIFACT_ID) && decimal(env.CUTOVER_ARTIFACT_RUN_ID));
  const runId = Number(env.CUTOVER_ARTIFACT_RUN_ID),
    artifactId = Number(env.CUTOVER_ARTIFACT_ID);
  const gh = (args) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 90_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  const read = (endpoint, pages = false) =>
    JSON.parse(
      gh(["api", ...(pages ? ["--paginate", "--slurp"] : []), `repos/${repo}/actions/${endpoint}`]),
    );
  producerVerificationStage = "artifact-metadata";
  const artifact = read(`artifacts/${artifactId}`);
  const artifactPrefix = `install-smoke-candidate-payload-${source}-${runId}-`;
  assert.equal(typeof artifact.name, "string");
  assert(artifact.name.startsWith(artifactPrefix));
  const attempt = artifact.name.slice(artifactPrefix.length);
  assert(decimal(attempt));
  const route = `runs/${runId}/attempts/${attempt}`;
  producerVerificationStage = "producer-attempt";
  const run = read(route);
  producerVerificationStage = "producer-identity";
  assert(run.id === runId && run.run_attempt === Number(attempt));
  assert(run.repository?.full_name === repo && run.head_repository?.full_name === repo);
  assert(
    isCommit(run.head_sha) &&
      (run.head_branch === "main" || run.head_sha === env.CUTOVER_HARNESS_SHA),
  );
  const ref = "refs/heads/" + run.head_branch;
  const [workflow, workflowRef, ...rest] = run.path.split("@");
  assert(rest.length === 0 && (!workflowRef || workflowRef === ref));
  let caller;
  if (workflow === ".github/workflows/install-smoke.yml") {
    assert(["schedule", "workflow_dispatch"].includes(run.event) && source === run.head_sha);
    caller = "install_smoke";
  } else {
    assert(
      workflow === ".github/workflows/openclaw-release-checks.yml" &&
        run.event === "workflow_dispatch",
    );
    caller = "install_smoke_release_checks";
  }
  const callee = repo + "/.github/workflows/install-smoke-reusable.yml@";
  const references = run.referenced_workflows.filter(
    (w) => typeof w.path === "string" && w.path.startsWith(callee),
  );
  assert.equal(references.length, 1);
  const [called] = references;
  assert(
    called.sha === run.head_sha && [callee + ref, callee + run.head_sha].includes(called.path),
  );
  assert(!called.ref || called.ref === ref);
  const jobName = caller + " / installer_smoke_candidate_payload",
    stepName = "Upload candidate payload artifact";
  const expected = {
    repository: repo,
    artifactId,
    artifactName: artifactPrefix + attempt,
    artifactDigest: artifact.digest,
    artifactSizeBytes: artifact.size_in_bytes,
    runId,
    runAttempt: Number(attempt),
    workflowSha: run.head_sha,
    workflowPath: workflow,
    workflowEvent: run.event,
    workflowHeadBranch: run.head_branch,
    runStatePolicy: "completed-producer-success",
    producerJobName: jobName,
    producerStepName: stepName,
  };
  producerVerificationStage = "artifact-binding";
  validateArtifactMetadata(artifact, expected);
  producerVerificationStage = "producer-jobs";
  const pages = read(route + "/jobs?per_page=100", true);
  const inventory = { jobs: pages.flatMap((page) => page.jobs), total_count: pages[0].total_count };
  producerVerificationStage = "producer-job-binding";
  validateActionsArtifactProducerJob({ expected, workflowJobs: inventory });
  const job = inventory.jobs.find((j) => j.name === jobName);
  assert(Number.isSafeInteger(job.id) && job.id > 0 && job.conclusion === "success");
  const sealName = "Seal candidate payload in clean pinned harness";
  assert.equal(
    job.steps.filter(
      (s) => s.name === sealName && s.status === "completed" && s.conclusion === "success",
    ).length,
    1,
  );
  const step = job.steps.find((s) => s.name === stepName);
  producerVerificationStage = "producer-upload-log";
  const log = gh(["api", `repos/${repo}/actions/jobs/${job.id}/logs`, "--allow-escape-sequences"]);
  producerVerificationStage = "upload-receipt";
  const label = `Artifact ${artifact.name} has been successfully uploaded! Final size is `;
  const matches = log
    .split(/\r?\n/u)
    .filter((line) => line.includes(label))
    .map((line) => /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/u.exec(line))
    .filter((m) => m && m[2].startsWith(label));
  assert.equal(matches.length, 1);
  const [, at, message] = matches[0];
  assert.equal(message, label + `${artifact.size_in_bytes} bytes. Artifact ID is ${artifactId}`);
  const start = Date.parse(step.started_at),
    end = Date.parse(step.completed_at) + 1000;
  assert(Date.parse(at) >= start && Date.parse(at) < end);
  assert(Date.parse(artifact.created_at) >= start && Date.parse(artifact.created_at) < end);
  const binding = {
    repository: repo,
    source,
    artifactId: String(artifact.id),
    runId: String(run.id),
    attempt,
    jobId: String(job.id),
    harnessSha: called.sha,
    artifactDigest: artifact.digest,
  };
  producerVerificationStage = "write-binding";
  fs.appendFileSync(env.GITHUB_OUTPUT, `binding=${JSON.stringify(binding)}\n`);
}

if (import.meta.main && process.argv[2] === "authenticate-producer") {
  try {
    await authenticateProducer(process.env);
  } catch {
    process.stderr.write(
      "Install Smoke producer identity or upload receipt could not be verified.\n" +
        `Producer verification stage: ${producerVerificationStage}\n`,
    );
    process.exitCode = 1;
  }
}
