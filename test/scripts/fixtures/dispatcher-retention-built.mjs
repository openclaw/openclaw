import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

const root = process.cwd();
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const launcher = "scripts/perf/dispatcher-retention-gateway.mjs";
const dir = mkdtempSync(path.join(tmpdir(), "dispatcher-retention-"));
try {
  for (const [expected, exit] of [
    [0, 0],
    [16, 1],
  ]) {
    const label = `expect-${expected}`;
    const args = [launcher, root, label, dir, String(expected)];
    const env = { PATH: process.env.PATH, LANG: "C", HOME: dir, TMPDIR: dir };
    const result = await new Promise((resolve) => {
      const child = execFile(process.execPath, args, { env }, (error, stdout, stderr) => {
        process.off("SIGINT", forward);
        process.off("SIGTERM", forward);
        resolve({ status: error ? (error.code ?? error.signal) : 0, stdout, stderr });
      });
      // The step shell execs this fixture. The launcher owns the detached Gateway
      // group and must receive cancellation and finish its cleanup before we exit.
      const forward = (signal) => child.kill(signal);
      process.on("SIGINT", forward);
      process.on("SIGTERM", forward);
    });
    const file = path.join(dir, `${label}-gateway.json`);
    const snapshot = path.join(dir, `${label}-gateway.heapsnapshot`);
    // Logs and reports can contain private paths. Publish only stage and exit facts.
    const gatewayExit = result.stderr.match(
      /No measurement; gateway exit=(\d+|SIG[A-Z]+|null)/u,
    )?.[1];
    assert.equal(
      result.status,
      exit,
      `${label}: exit=${result.status} expected=${exit}, gatewayExit=${gatewayExit ?? "unknown"}, report=${existsSync(file)}, snapshot=${existsSync(snapshot)}`,
    );
    if (exit) {
      assert.ok(
        /AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:\s+0 !== 16/u.test(
          result.stderr,
        ),
        "expected the observed zero to fail the requested count of 16",
      );
      assert.ok(
        result.stderr.trimEnd().endsWith(`[dispatcher-retention-gateway] FAILED (exit ${exit})`),
      );
    }
    assert.ok(existsSync(file), "Gateway probe did not retain a report");
    const report = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(isDeepStrictEqual(report, JSON.parse(result.stdout)), "stdout differs from report");
    assert.equal(report.head, head);
    assert.ok(Number.isSafeInteger(report.pid) && report.pid > 1);
    assert.equal(report.parentVerifiedGatewayPid, report.pid);
    assert.equal(report.isMainThread, true);
    assert.equal(report.threadId, 0);
    assert.ok(report.entry === path.join(root, "dist/entry.js"), "unexpected Gateway entry");
    assert.ok(
      report.dispatcherModule === path.join(root, "dist/plugin-sdk/reply-runtime.js"),
      "unexpected dispatcher",
    );
    assert.match(report.gatewayReadyUrl, /^http:\/\/127\.0\.0\.1:\d+\/readyz$/);
    assert.equal(report.contexts, 16);
    assert.equal(report.alive, 0);
    const pending = [
      report.pendingAfterGc,
      report.during,
      report.completedButBlocked,
      report.after,
    ];
    assert.deepEqual(pending, [16, 18, 18, 16]);
    assert.equal(report.finalDelivered, 1);

    assert.ok(existsSync(snapshot), "Gateway probe did not write a snapshot");
    const snapshotBytes = statSync(snapshot).size;
    assert.ok(snapshotBytes > 0);
    rmSync(snapshot);

    // The launcher waits for the Gateway. Let any exiting descendants settle too.
    for (let attempt = 0; ; attempt++) {
      try {
        process.kill(-report.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") {
          break;
        }
        throw error;
      }
      assert.ok(attempt < 50, "Gateway process group still exists");
      await delay(100);
    }
    console.log(
      JSON.stringify({
        expected,
        exit,
        alive: report.alive,
        pending,
        finalDelivered: report.finalDelivered,
        snapshotBytes,
        groupGone: true,
      }),
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
