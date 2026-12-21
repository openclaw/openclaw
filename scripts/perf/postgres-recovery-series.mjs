import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { workloadSql, sqlMetricKeys } from "./postgres-recovery-series-sql.mjs";
import { phaseCounts } from "./postgres-recovery-update-witness.mjs";

const A = "fc981cc0f42879be35507bc4474d27814926e847";
const sha = /^[a-f0-9]{40}$/u,
  hash = /^[a-f0-9]{64}$/u,
  uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const exact = (obj, keys) =>
  assert.deepEqual(Object.keys(obj).toSorted(), keys.toSorted(), "unexpected receipt fields");
const valid = (regex, s) =>
  assert(typeof s === "string" && regex.test(s) && !/\s/u.test(s), "invalid measurement identity");
const num = (n) =>
  assert(
    typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER,
    "missing measurement",
  );
export const cells = Array.from({ length: 5 }, (_, i) => [i + 1 + "-A", i + 1 + "-B"]).flat();
export function admitBaseline(json, b, w) {
  valid(sha, w);
  assert.notEqual(w, A);
  assert.equal(b.source, w);
  assert.equal(b.filename, "candidate.tgz");
  assert(typeof json === "string" && Buffer.byteLength(json) <= 512);
  assert.equal(json.split(":").length, 5, "duplicate or unexpected baseline fields");
  const a = JSON.parse(json);
  exact(a, ["run", "artifact", "manifest", "package"]);
  for (const t of [a, b]) {
    for (const k of ["run", "artifact"]) {
      valid(/^[1-9][0-9]{0,15}$/u, t[k]);
      assert(Number.isSafeInteger(Number(t[k])));
    }
    for (const k of ["manifest", "package"]) {
      valid(hash, t[k]);
    }
  }
  for (const k of ["run", "artifact", "package", "manifest"]) {
    assert.notEqual(a[k], b[k], "ambiguous producer");
  }
  return { ...a, source: A };
}
const phases = ["prepare", "betweenPrepareAndStop", "stopThroughReady", "afterReadyToExit", "full"];
const resourceKeys = [
  "cpuUsec",
  "userUsec",
  "systemUsec",
  "throttledUsec",
  "throttledPeriods",
  "sampledPeakBytes",
  "lifetimePeakBytes",
];
export const metricKeys = [
  "prepareMs",
  "stopToReadyMs",
  "recoveryPublishMs",
  ...phases.flatMap((p) => ["calls", "rows"].map((k) => "phase." + p + "." + k)),
  ...sqlMetricKeys,
  ...["app", "pg"].flatMap((s) => resourceKeys.map((k) => s + "." + k)),
  ...["start", "end"].flatMap((t) => [1, 5, 15].map((m) => "load." + t + "." + m)),
];
function read(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const st = fs.fstatSync(fd);
    assert(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= 1048576);
    const bytes = Buffer.alloc(st.size);
    assert.equal(fs.readSync(fd, bytes, 0, bytes.length, 0), bytes.length);
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}
function validate(rows, bindings) {
  assert(Array.isArray(rows) && rows.length > 0 && rows.length <= 10);
  exact(bindings, ["A", "B"]);
  for (const arm of ["A", "B"]) {
    exact(bindings[arm], ["source", "t", "next"]);
    assert.notEqual(bindings[arm].t, bindings[arm].next);
  }

  const unique = (k) =>
    assert.equal(new Set(rows.map((r) => r[k])).size, rows.length, "fixture identity reused");
  unique("storeId");
  unique("runId");
  assert.equal(bindings.A.source, A);
  assert.notEqual(bindings.A.source, bindings.B.source);
  assert.notEqual(bindings.A.t, bindings.B.t);
  assert.notEqual(bindings.A.next, bindings.B.next);
  for (const [i, r] of rows.entries()) {
    exact(r, [
      "id",
      "arm",
      "source",
      "t",
      "next",
      "runId",
      "storeId",
      "payload",
      "cache",
      "bare",
      "pg",
      "pgVersion",
      "resources",
      "checks",
      "cleanup",
      "metrics",
    ]);
    const id = cells[i],
      arm = id.at(-1);
    assert.equal(r.id, id);
    assert.equal(r.arm, arm);
    assert.equal(r.cleanup, true);
    assert.deepEqual(r.checks, {
      historyAckReadBack: true,
      workspaceAckReadBack: true,
      activation: "committed",
      publication: arm === "A" ? "copied" : "reused",
      payloadRows: 4096,
      payloadBytes: 67117056,
    });
    assert(Number.isInteger(r.pgVersion) && r.pgVersion >= 170000 && r.pgVersion < 180000);
    assert.equal(r.pgVersion, rows[0].pgVersion);
    valid(sha, r.source);
    for (const k of ["t", "next", "cache", "payload"]) {
      valid(hash, r[k]);
    }
    for (const k of ["source", "t", "next"]) {
      assert.equal(r[k], bindings[arm][k]);
    }
    for (const k of ["runId", "storeId"]) {
      valid(uuid, r[k]);
    }
    for (const k of ["bare", "pg"]) {
      valid(/^sha256:[a-f0-9]{64}$/u, r[k]);
    }
    for (const k of ["payload", "cache", "bare", "pg"]) {
      assert.equal(r[k], rows[0][k]);
    }
    assert.deepEqual(r.resources, { app: [4, 4294967296, 0], pg: [2, 2147483648, 0, 134217728] });
    const { metrics } = r;
    for (const k of ["calls", "rows"]) {
      assert.equal(
        metrics["phase.full." + k],
        phases.slice(0, -1).reduce((n, p) => n + metrics["phase." + p + "." + k], 0),
        "inconsistent phase totals",
      );
    }
    assert(metrics["phase.full.calls"] >= 1 && metrics["phase.full.rows"] >= 4096);
    assert(
      metrics["copy.config_machine_state.calls"] <= metrics["phase.full.calls"] &&
        metrics["copy.config_machine_state.rows"] <= metrics["phase.full.rows"],
    );
    exact(r.metrics, metricKeys);
    for (const k of metricKeys) {
      num(r.metrics[k]);
      if (!k.endsWith("Ms") && !k.startsWith("load.")) {
        assert(Number.isSafeInteger(r.metrics[k]));
      }
      if (k.endsWith("Ms")) {
        assert(r.metrics[k] > 0);
      }
    }
  }
}

export function reduceSeries(rows, bindings) {
  assert.equal(rows.length, 10);
  validate(rows, bindings);
  const stats = (xs) => {
    const z = xs.toSorted((a, b) => a - b);
    return { median: z[2], p95: z[4], min: z[0], max: z[4], spread: z[4] - z[0] };
  };
  const summarize = (arm) =>
    Object.fromEntries(
      metricKeys.map((k) => [k, stats(rows.filter((r) => r.arm === arm).map((r) => r.metrics[k]))]),
    );
  const byArm = { A: summarize("A"), B: summarize("B") };
  const investigate = [];
  const pairs = [];
  const diff = (a, b, metric, where) => {
    const delta = b - a,
      percent = a ? (100 * delta) / a : null;
    if ((!a && b) || (percent !== null && Math.abs(percent) >= 20)) {
      investigate.push({ metric, where, A: a, B: b, percent });
    }
    return delta;
  };
  for (let i = 0; i < 10; i += 2) {
    const a = rows[i],
      b = rows[i + 1];
    pairs.push({
      A: a.id,
      B: b.id,
      BminusA: Object.fromEntries(
        metricKeys.map((k) => [k, diff(a.metrics[k], b.metrics[k], k, i / 2 + 1)]),
      ),
    });
  }
  for (const k of metricKeys) {
    for (const stat of ["median", "p95", "min", "max", "spread"]) {
      diff(byArm.A[k][stat], byArm.B[k][stat], k, stat);
    }
  }
  const slowerMedians = ["stopToReadyMs", "recoveryPublishMs", "prepareMs"].filter(
    (k) => byArm.B[k].median > byArm.A[k].median,
  );
  return { samples: rows, byArm, pairs, slowerMedians, investigate };
}
async function collect() {
  const s = read("/work/artifacts/summary.json"),
    arm = process.argv[3];
  assert(["A", "B"].includes(arm));
  assert(
    s.status === "passed" &&
      !s.profiled &&
      !s.cpuProfiles &&
      s.seedMiB === 64 &&
      s.expectedRecovery === (arm === "A" ? "cutover-copy" : "cutover-reuse"),
  );
  assert(
    s.recovery.stateCopy &&
      s.recovery.runId === s.update.runId &&
      s.recovery.storeId === s.before.state.storeId,
  );
  const pv = read("/inputs/provenance.json");
  const trial = read("/work/home/.openclaw/git-install/releases/.trial");
  assert(
    trial.runId === s.update.runId &&
      trial.phase === "committed" &&
      trial.target === s.paired.trialTarget &&
      trial.outcome.status === "succeeded" &&
      trial.buildId === pv.builds.next.buildId,
  );
  assert(
    s.sourceCommit === pv.source &&
      s.targetSha256 === pv.successorSha256 &&
      s.servingTarballSha256 === pv.tSha256 &&
      s.baseline.buildId === s.beforeServing.buildId &&
      s.servingAfterPreparation.buildId === pv.builds.previous.buildId &&
      s.afterServing.buildId === pv.builds.next.buildId,
  );
  assert(s.session.messageId && s.lateWorkspaceAck.method === "agents.files.set");
  valid(hash, s.lateWorkspaceAck.hash);
  assert.deepEqual(s.payloadBefore, s.payloadAfter);
  assert.deepEqual(s.payloadBefore, s.recovery.payload);
  assert.equal(s.payloadBefore.rows, 4096);
  assert.equal(s.payloadBefore.bytes, "67117056");
  valid(hash, s.payloadBefore.sha256);
  const snaps = s.seedTableCopies.snapshots;
  const phase = phaseCounts(snaps, 4096);
  assert.deepEqual(phase, s.seedTableCopies.deltas);
  const pg = createRequire("/fixture/lib/node_modules/openclaw/package.json")("pg");
  const c = new pg.Client({
    host: "/s",
    database: "measure",
    user: "measure",
    connectionTimeoutMillis: 5000,
    query_timeout: 30000,
  });
  await c.connect();
  try {
    assert.equal(snaps.beforePrepare.epoch, process.argv[4]);
    const metrics = await workloadSql(c, s, arm, process.argv[4]);
    for (const k of Object.keys(phase)) {
      for (const n of ["calls", "rows"]) {
        metrics["phase." + k + "." + n] = phase[k][n];
      }
    }
    for (const k of ["prepareMs", "stopToReadyMs", "recoveryPublishMs"]) {
      num(s[k]);
      assert(s[k] > 0);
      metrics[k] = s[k];
    }
    return {
      runId: s.update.runId,
      storeId: s.recovery.storeId,
      payload: s.payloadBefore.sha256,
      checks: {
        // The successful workload verified both readbacks and the exact state publication line.
        historyAckReadBack: Boolean(s.session.messageId),
        workspaceAckReadBack: Boolean(s.lateWorkspaceAck.hash),
        activation: trial.phase,
        publication: arm === "A" ? "copied" : "reused",
        payloadRows: s.payloadBefore.rows,
        payloadBytes: Number(s.payloadBefore.bytes),
      },
      source: s.sourceCommit,
      t: s.servingTarballSha256,
      next: s.targetSha256,
      metrics,
    };
  } finally {
    await c.end();
  }
}
if (import.meta.main) {
  try {
    if (process.argv[2] === "baseline") {
      const e = process.env;
      const v = admitBaseline(
        e.MEASUREMENT_BASELINE,
        {
          run: e.CUTOVER_ARTIFACT_RUN_ID,
          artifact: e.CUTOVER_ARTIFACT_ID,
          package: e.T_SHA256,
          source: e.T_SOURCE,
          filename: e.T_FILENAME,
          manifest: e.CUTOVER_MANIFEST_SHA256,
        },
        e.CUTOVER_HARNESS_SHA,
      );
      fs.appendFileSync(
        e.GITHUB_OUTPUT,
        Object.entries(v)
          .map(([k, s]) => k + "=" + s + "\n")
          .join(""),
      );
    } else if (process.argv[2] === "collect") {
      process.stdout.write(JSON.stringify(await collect()));
    } else if (process.argv[2] === "prefix") {
      const input = read(process.argv[3]);
      validate(input.samples, input.bindings);
      fs.writeFileSync(process.argv[4], JSON.stringify(input.samples.at(-1)) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    } else if (process.argv[2] === "reduce") {
      const input = read(process.argv[3]);
      const out = reduceSeries(input.samples, input.bindings);
      fs.writeFileSync(process.argv[4], JSON.stringify(out) + "\n", { flag: "wx", mode: 0o600 });
    } else {
      throw new Error("unsupported measurement operation");
    }
  } catch {
    process.stderr.write("PostgreSQL measurement evidence refused\n");
    process.exitCode = 1;
  }
}
