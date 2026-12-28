import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const fixture = "src/commands/agent-exec-cleanup-qualification.test.ts";
const title = "carries the post-body cleanup receipt through the JSON reporter";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-exec-report-control-"));
try {
  for (const mode of ["pass", "fail", "early"]) {
    const reportPath = path.join(root, mode + ".json");
    const result = spawnSync(
      "corepack",
      [
        "pnpm",
        "test",
        fixture,
        "--",
        "--silent",
        "--reporter=verbose",
        "--reporter=json",
        "--outputFile=" + reportPath,
        "--testNamePattern",
        title,
      ],
      {
        env: {
          ...process.env,
          OPENCLAW_VITEST_RUNTIME: "node",
          OPENCLAW_TEST_EXEC_REPORT_CONTROL: mode,
        },
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, mode === "pass" ? 0 : 1);
    const stat = await fs.lstat(reportPath);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024);
    const report = JSON.parse(await fs.readFile(reportPath, "utf8"));
    assert.equal(report.testResults.length, 1);
    const file = report.testResults[0];
    assert.equal(path.resolve(file.name), path.resolve(fixture));
    const ran = file.assertionResults.filter((entry) => entry.status !== "skipped");
    assert.equal(ran.length, 1);
    const [assertion] = ran;
    assert.equal(assertion.title, title);
    assert.equal(assertion.status, mode === "pass" ? "passed" : "failed");
    assert.equal(report.numFailedTests, mode === "pass" ? 0 : 1);
    assert.equal(report.success, mode === "pass");
    if (mode === "early") {
      assert.ok(!Object.hasOwn(assertion.meta, "agentExecCleanup"));
    } else {
      assert.deepEqual(assertion.meta.agentExecCleanup, {
        version: 1,
        events: ["drained/none/unknown"],
        truncated: false,
        remaining: { status: "unverified" },
      });
    }
    if (mode !== "pass") {
      const expected = mode === "early" ? "early reporter control" : "post-body reporter control";
      assert.ok(assertion.failureMessages.some((message) => message.includes(expected)));
    }
    console.log(
      `[agent-exec-report-control] ${mode} exit=${result.status} metadata=${mode !== "early"}`,
    );
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
