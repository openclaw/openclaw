import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
    const result = spawnSync(process.execPath, [launcher, root, label, dir, String(expected)], {
      env: { PATH: process.env.PATH, LANG: "C", HOME: dir, TMPDIR: dir },
      encoding: "utf8",
    });
    assert.equal(result.status, exit, `Gateway probe expected exit ${exit} for ${label}`);
    if (exit) {
      assert.ok(
        result.stderr.trimEnd().endsWith(`[dispatcher-retention-gateway] FAILED (exit ${exit})`),
      );
    }
    const file = path.join(dir, `${label}-gateway.json`);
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

    const snapshot = path.join(dir, `${label}-gateway.heapsnapshot`);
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
