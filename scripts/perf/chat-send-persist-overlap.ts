import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { EngineConnection } from "../../src/infra/sql-connection.js";

export function quantiles(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? 0;
  return {
    count: sorted.length,
    p50: p(0.5),
    p90: p(0.9),
    p95: p(0.95),
    p99: p(0.99),
    max: sorted.at(-1) ?? 0,
  };
}

export const nowMs = () => Number(process.hrtime.bigint()) / 1e6;

type Window = { start: number; end: number };
type Admission = Window & { queueMs: number; executionMs: number };
type Arm = {
  bytes: number;
  device: string;
  backgroundWrites: number;
  admissions: Admission[];
  scan?: Window & { ok: boolean };
  completedAtSettlement?: number;
};

export function compareAdmissions(
  control: Arm,
  verification: Arm,
  iterations: number,
  writers: number,
) {
  assert.equal(control.bytes, verification.bytes, "Database sizes differ");
  assert.equal(control.device, verification.device, "Fixture devices differ");
  for (const arm of [control, verification]) {
    assert.equal(arm.admissions.length, iterations);
    assert.equal(arm.backgroundWrites, iterations * writers);
  }
  assert(!control.scan, "Unexpected full check in writer-only control");
  const { scan, completedAtSettlement } = verification;
  assert(scan?.ok && scan.end > scan.start, "Expected a successful full integrity check");
  assert(completedAtSettlement !== undefined && completedAtSettlement <= iterations);
  const all = verification.admissions.map((_, i) => i);
  const overlap = verification.admissions.flatMap(({ start, end }, i) =>
    start < scan.end && end > scan.start ? [i] : [],
  );
  assert(overlap.length, "No admissions overlapped the full integrity check");
  function summarize(indices: number[]) {
    const metrics = (arm: Arm) => {
      const samples = indices.map((i) => arm.admissions[i]!);
      return {
        stageMs: quantiles(samples.map(({ start, end }) => end - start)),
        queueMs: quantiles(samples.map((row) => row.queueMs)),
        executionMs: quantiles(samples.map((row) => row.executionMs)),
      };
    };
    return { control: metrics(control), verification: metrics(verification) };
  }
  return {
    scanMs: scan.end - scan.start,
    overlapIndices: overlap,
    overlap: summarize(overlap),
    beforeSettlement: summarize(all.slice(0, completedAtSettlement)),
    all: summarize(all),
  };
}

export function runPair(
  root: string,
  sessions: number,
  iterations: number,
  writers: number,
  cold: boolean,
) {
  const run = (arm: string): Arm => {
    const stdout = execFileSync(
      process.execPath,
      [
        ...process.execArgv,
        process.argv[1]!,
        "--mode",
        "overlap",
        "--arm",
        arm,
        "--state-dir",
        path.join(root, arm),
        "--sessions",
        String(sessions),
        "--iterations",
        String(iterations),
        "--writers",
        String(writers),
        ...(cold ? ["--cold"] : []),
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const control = run("control");
  const verification = run("verification");
  return {
    ...compareAdmissions(control, verification, iterations, writers),
    control,
    verification,
  };
}

export async function prepareOverlap(db: EngineConnection, pathname: string, cold: boolean) {
  const { isPostgresSqlConnection } = await import("../../src/infra/sql-connection.js");
  assert(!isPostgresSqlConnection(db), "A synthetic SQLite database is required");
  const { readDatabasePathIdentitySync } =
    await import("../../src/infra/sqlite-worker-identity.js");
  const { readSqliteIntegrityFileIdentityAsync } =
    await import("../../src/infra/sqlite-file-generation.js");
  const { verifyAgentDatabaseStartupIntegrity } =
    await import("../../src/state/agent-database-startup-verification.js");
  const { readSqliteDatabaseIntegrityVerification } =
    await import("../../src/infra/sqlite-database-admission.js");
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  assert(
    checkpoint?.busy === 0 && checkpoint.log === 0 && checkpoint.checkpointed === 0,
    "Incomplete checkpoint",
  );
  const identity = readDatabasePathIdentitySync(pathname);
  const file = identity.canonicalPath;
  const integrityWitness = await readSqliteIntegrityFileIdentityAsync(file, undefined, identity);
  const bytes = statSync(file).size;
  const device = execFileSync(
    "python3",
    [
      "-c",
      `import os,sys
with open(sys.argv[1], 'rb') as f:
    dev = os.fstat(f.fileno()).st_dev
    os.fsync(f.fileno())
    if sys.argv[2] == 'cold':
        os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
    else:
        while f.read(1024 * 1024): pass
    print(f'{os.major(dev)}:{os.minor(dev)}')`,
      file,
      cold ? "cold" : "warm",
    ],
    { encoding: "utf8" },
  ).trim();
  const residentBytes = Number(
    execFileSync("fincore", ["--bytes", "--noheadings", "--output", "RES", file], {
      encoding: "utf8",
    }),
  );
  assert(
    cold ? residentBytes < bytes * 0.01 : residentBytes >= bytes * 0.99,
    "Page-cache preparation failed",
  );
  const disk = () =>
    readFileSync(`/sys/dev/block/${device}/stat`, "utf8").trim().split(/\s+/).map(Number);
  const wal = () => statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
  const controller = new AbortController();
  const assertCurrent = () => {
    controller.signal.throwIfAborted();
    assert.deepEqual(readDatabasePathIdentitySync(file), identity);
  };
  process.env.OPENCLAW_BENCH_INTEGRITY_DB = file;
  const preload = new URL("./chat-send-integrity-preload.mjs", import.meta.url);
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${preload.href}`;
  const admissions: Admission[] = [];
  let completedAtSettlement: number | undefined;
  let verificationMs: number | undefined;
  const before = disk();
  const walBefore = wal();
  return {
    admissions,
    controller,
    async verify() {
      const requestedAt = Date.now();
      const start = nowMs();
      await verifyAgentDatabaseStartupIntegrity({
        agentId: "main",
        paths: [file],
        identity,
        integrityWitness,
        env: process.env,
        signal: controller.signal,
        assertCurrent,
      });
      verificationMs = nowMs() - start;
      completedAtSettlement = admissions.length;
      assertCurrent();
      const receipt = readSqliteDatabaseIntegrityVerification(file);
      assert(receipt && receipt.verifiedAt >= requestedAt, "Verification was not recorded");
    },
    finish() {
      const after = disk();
      const delta = (index: number) => {
        const value = after[index]! - before[index]!;
        assert(Number.isSafeInteger(value) && value >= 0, "Invalid device counter");
        return value;
      };
      const reads = delta(0);
      const writes = delta(4);
      const marker = file + ".scan.json";
      return {
        bytes,
        device,
        residentBytes,
        cold,
        admissions,
        verificationMs,
        completedAtSettlement,
        scan: existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined,
        walGrowthBytes: wal() - walBefore,
        deviceReadBytes: delta(2) * 512,
        deviceReadMsPerRequest: reads ? delta(3) / reads : null,
        deviceWriteMsPerRequest: writes ? delta(7) / writes : null,
      };
    },
  };
}
