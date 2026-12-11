import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkFit,
  operationBudget,
  routeFilesystems,
  validateRoleReport,
  verifyReleasedArchive,
} from "./released-writer-compatibility.mjs";

const report = (names, status = "passed") => ({
  success: true,
  testResults: [{ assertionResults: names.map((title) => ({ title, status })) }],
});
const before = ["released-before-control", "published-failing-candidate"];
const candidate = ["corrected-candidate", "committed-hybrid-refusal"];

await test("requires the complete successful before and candidate roles", () => {
  assert.equal(validateRoleReport(report(before), "before").length, 2);
  assert.equal(validateRoleReport(report(candidate), "candidate").length, 2);
  for (const value of [
    report([]),
    report(before.slice(1)),
    report([...before, before[0]]),
    report(before, "pending"),
    report(before, "skipped"),
    { ...report(before), success: false },
  ]) {
    assert.throws(() => validateRoleReport(value, "before"));
  }
  assert.throws(() => validateRoleReport(report(before), "candidate"));
});

await test("refuses a wrong platform or an incomplete physical envelope", () => {
  const fit = {
    platform: "linux",
    arch: "x64",
    memory: 16 * 1024 ** 3,
    available: 24 * 1024 ** 3,
    remaining: 22 * 1024 ** 3,
  };
  checkFit(fit);
  for (const change of [
    { arch: "arm64" },
    { platform: "darwin" },
    { memory: 8 * 1024 ** 3 },
    { available: fit.available - 1 },
  ]) {
    assert.throws(() => checkFit({ ...fit, ...change }));
  }
});

await test("rejects an actual truncated release archive before installation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-archive-"));
  try {
    const file = path.join(dir, "archive.tgz");
    fs.writeFileSync(file, "truncated archive");
    await assert.rejects(verifyReleasedArchive(file));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

await test("the maintained CID settlement refuses an actual malformed ownership file", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-cid-"));
  try {
    fs.writeFileSync(path.join(dir, "before.cid"), "not-a-container");
    const result = spawnSync(
      "/bin/bash",
      ["scripts/e2e/released-writer-compatibility-docker.sh", "settle", "unused", dir, "before"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RELEASED_WRITER_SETTLEMENT_DEADLINE: String(Math.floor(Date.now() / 1000) + 30),
        },
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CID is incomplete/);
    assert.equal(fs.existsSync(path.join(dir, "before-settlement.txt")), false);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

await test("unrelated real allocation receives no route-owned credit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-fit-"));
  try {
    const initial = routeFilesystems([dir])[0].available;
    const reserve = initial - 2 * 1024 ** 3;
    const host = { platform: "linux", arch: "x64", memory: 16 * 1024 ** 3 };
    checkFit({ ...host, available: initial, remaining: reserve });
    const fd = fs.openSync(path.join(dir, "unrelated-writer"), "wx");
    try {
      fs.writeSync(fd, Buffer.alloc(4 * 1024 ** 2, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const actual = routeFilesystems([dir])[0].available;
    assert.ok(actual < initial, "the fixture must actually allocate filesystem blocks");
    assert.throws(
      () => checkFit({ ...host, available: actual, remaining: reserve }),
      /does not fit/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

await test("late cleanup admission does not restart the absolute clock", () => {
  const work = 1_000_000;
  assert.deepEqual(operationBudget(work, true, work + 10_000), {
    deadlineAt: work + 120_000,
    executionDeadline: work + 90_000,
  });
  assert.throws(() => operationBudget(work, true, work + 85_000), /settlement budget/);
});

await test("managed timeout joins a real signal-resistant child within its absolute deadline", async () => {
  const { runManagedCommand } = await import("../lib/managed-child-process.mts");
  const started = Date.now();
  const deadlineAt = started + 800;
  let pid;
  await assert.rejects(
    runManagedCommand({
      bin: process.execPath,
      args: ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
      stdio: "ignore",
      timeoutMs: 100,
      deadlineAt,
      timeoutKillGraceMs: 100,
      signalKillGraceMs: 100,
      abortKillGraceMs: 100,
      cleanupDrainTimeoutMs: 100,
      requireProcessTreeExit: true,
      onReady: (child) => {
        pid = child.pid;
      },
    }),
    { code: "ETIMEDOUT" },
  );
  assert.ok(Date.now() <= deadlineAt + 100, "settlement exceeded absolute deadline");
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  await assert.rejects(
    runManagedCommand({
      bin: process.execPath,
      args: ["-e", "process.exit(99)"],
      deadlineAt: Date.now() + 20,
    }),
    /settlement time/,
  );
});

await test("memory-owner qualification and extinction share the absolute budget", async () => {
  const { runLinuxMemoryCommand } = await import("../lib/managed-memory.mts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-systemctl-"));
  try {
    const peer = path.join(dir, "systemctl");
    fs.writeFileSync(
      peer,
      `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);fs.appendFileSync(process.env.CALLS,JSON.stringify(a)+'\\n');if(process.env.SLOW==='qualification'||(process.env.SLOW==='stop'&&a.includes('stop')))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,6000);if(a.includes('show'))console.log(process.env.UNKNOWN==='1'?'LoadState=loaded\\nActiveState=active':'LoadState=not-found');\n`,
      { mode: 0o755 },
    );
    const env = { PATH: `${dir}:${process.env.PATH}`, CALLS: path.join(dir, "calls") };
    let entered = false;
    const start = Date.now();
    await assert.rejects(
      runLinuxMemoryCommand(
        {
          bin: "unused",
          memoryLimitBytes: 1,
          deadlineAt: start + 31_000,
          env: { ...env, SLOW: "qualification" },
        },
        async () => {
          entered = true;
          return 0;
        },
      ),
      /systemd user manager/,
    );
    assert.equal(entered, false);
    assert.ok(Date.now() - start < 6_000);
    let innerDeadline;
    const outerDeadline = Date.now() + 31_000;
    assert.equal(
      await runLinuxMemoryCommand(
        {
          bin: "unused",
          memoryLimitBytes: 1,
          deadlineAt: outerDeadline,
          env: { ...env, SLOW: "stop" },
        },
        async (command) => {
          innerDeadline = command.deadlineAt;
          return 0;
        },
      ),
      0,
    );
    assert.equal(innerDeadline, outerDeadline - 15_000);
    assert.ok(Date.now() < outerDeadline);
    const unknownDeadline = Date.now() + 31_000;
    await assert.rejects(
      runLinuxMemoryCommand(
        { bin: "unused", memoryLimitBytes: 1, deadlineAt: unknownDeadline, env },
        async () => {
          fs.writeFileSync(
            peer,
            fs.readFileSync(peer, "utf8").replace("process.env.UNKNOWN==='1'", "true"),
          );
          return 0;
        },
      ),
      { code: "EPROCESSGROUP_CLEANUP_FAILED", processTreeState: "indeterminate" },
    );
    assert.ok(Date.now() < unknownDeadline);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

await test("exact CID removal requires a timely independent absence observation", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-docker-peer-"));
  try {
    const id = "a".repeat(64);
    fs.writeFileSync(path.join(dir, "before.cid"), id);
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(process.env.CALLS,process.argv.slice(2).join(' ')+'\\n');if(process.argv[2]==='ps'){if(process.env.SLOW==='1')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);if(process.env.PRESENT==='1')console.log('${id}');}\n`,
      { mode: 0o755 },
    );
    const invoke = (extra = {}) =>
      spawnSync(
        "/bin/bash",
        ["scripts/e2e/released-writer-compatibility-docker.sh", "settle", "unused", dir, "before"],
        {
          encoding: "utf8",
          timeout: 6_000,
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            CALLS: path.join(dir, "calls"),
            RELEASED_WRITER_SETTLEMENT_DEADLINE: String(Math.floor(Date.now() / 1000) + 2),
            ...extra,
          },
        },
      );
    assert.equal(invoke().status, 0);
    fs.unlinkSync(path.join(dir, "before-settlement.txt"));
    assert.notEqual(invoke({ PRESENT: "1" }).status, 0);
    assert.equal(fs.existsSync(path.join(dir, "before-settlement.txt")), false);
    assert.notEqual(invoke({ SLOW: "1" }).status, 0);
    assert.equal(fs.existsSync(path.join(dir, "before-settlement.txt")), false);
    assert.match(
      fs.readFileSync(path.join(dir, "calls"), "utf8"),
      new RegExp(`ps -a --no-trunc --filter id=${id}`),
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

async function runExtinctionObservation({
  kind,
  late = false,
  noDeadline = false,
  realClock = false,
}) {
  const { runManagedCommand } = await import("../lib/managed-child-process.mts");
  const { createVitestResourceOwner } = await import("../lib/vitest-resource-ownership.mts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-extinction-"));
  const readFile = fs.readFileSync;
  const now = Date.now;
  const deadlineAt = realClock ? now() + 31_000 : 1_000_000;
  let clock = 0;
  let managerClockReads = 0;
  let kernelReads = 0;
  try {
    fs.writeFileSync(
      path.join(dir, "events"),
      kind === "populated" ? "populated 1\n" : "populated 0\n",
    );
    fs.writeFileSync(path.join(dir, "systemd-run"), `#!${process.execPath}\nprocess.exit(0);\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(dir, "systemctl"),
      `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);if(a.includes('show')){if(!a.includes('--property=ControlGroup'))console.log('LoadState=not-found');else if(process.env.KIND==='manager'){fs.writeFileSync(process.env.MARKER,'observed');console.log('LoadState=not-found');}else console.log('LoadState=loaded\\nActiveState=inactive\\nControlGroup=/user.slice/'+a.at(-1));}\n`,
      { mode: 0o755 },
    );
    const marker = path.join(dir, "manager-observed");
    if (!realClock) {
      Date.now = () => {
        if (kind === "manager" && late && fs.existsSync(marker)) {
          return ++managerClockReads === 1 ? deadlineAt - 1 : deadlineAt + 1;
        }
        return clock;
      };
    }
    fs.readFileSync = function (file, ...args) {
      if (String(file).startsWith("/sys/fs/cgroup/") && String(file).endsWith("/cgroup.events")) {
        kernelReads++;
        if (realClock && late) {
          Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            Math.max(0, deadlineAt - now() + 25),
          );
        } else if (!realClock) {
          clock = late ? deadlineAt + 1 : 100;
        }
        if (kind === "missing" || kind === "error") {
          throw Object.assign(new Error("kernel observation fixture"), {
            code: kind === "missing" ? "ENOENT" : "EACCES",
          });
        }
        return readFile.call(fs, path.join(dir, "events"), ...args);
      }
      return readFile.call(fs, file, ...args);
    };
    const owner = createVitestResourceOwner(dir);
    let status;
    let failure;
    try {
      status = await runManagedCommand({
        bin: "unused",
        platform: "linux",
        memoryLimitBytes: 1,
        ...(noDeadline ? {} : { deadlineAt }),
        env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, KIND: kind, MARKER: marker },
        stdio: "ignore",
      });
    } catch (error) {
      failure = error;
    }
    let released = true;
    try {
      owner.assertReleased();
    } catch {
      released = false;
    }
    return {
      status,
      failure,
      released,
      kernelReads,
      completedAt: realClock ? now() : clock,
      deadlineAt,
    };
  } finally {
    fs.readFileSync = readFile;
    Date.now = now;
    fs.rmSync(dir, { recursive: true });
  }
}

await test("a real late kernel read cannot release the managed resource claim", async () => {
  const result = await runExtinctionObservation({ kind: "empty", late: true, realClock: true });
  assert.equal(result.kernelReads, 1);
  assert.ok(result.completedAt > result.deadlineAt);
  assert.equal(result.status, undefined);
  assert.equal(result.failure?.code, "EPROCESSGROUP_CLEANUP_FAILED");
  assert.equal(result.failure?.processTreeState, "indeterminate");
  assert.equal(result.released, false);
});

await test("complete extinction evidence controls cleanup and resource-claim release", async () => {
  for (const kind of ["empty", "missing", "manager"]) {
    const timely = await runExtinctionObservation({ kind });
    assert.equal(timely.status, 0, kind);
    assert.equal(timely.released, true, kind);
    const late = await runExtinctionObservation({ kind, late: true });
    assert.equal(late.status, undefined, kind);
    assert.equal(late.failure?.code, "EPROCESSGROUP_CLEANUP_FAILED", kind);
    assert.equal(late.failure?.processTreeState, "indeterminate", kind);
    assert.equal(late.released, false, kind);
    const legacy = await runExtinctionObservation({ kind, late: true, noDeadline: true });
    assert.equal(legacy.status, 0, `no-deadline ${kind}`);
    assert.equal(legacy.released, true, `no-deadline ${kind}`);
  }
  for (const kind of ["populated", "error"]) {
    const result = await runExtinctionObservation({ kind, late: true });
    assert.equal(result.failure?.code, "EPROCESSGROUP_CLEANUP_FAILED", kind);
    assert.equal(result.failure?.processTreeState, "indeterminate", kind);
    assert.equal(result.released, false, kind);
  }
});
