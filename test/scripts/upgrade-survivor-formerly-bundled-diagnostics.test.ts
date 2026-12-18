import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { publishDiagnostics } from "../../scripts/e2e/lib/upgrade-survivor/diagnostics.mjs";
import { redactSensitiveText } from "../../src/logging/redact.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  backupRollbackProof,
  readJson,
  runProcess,
  successSummary,
  writeJson,
} from "./upgrade-survivor-shard.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["failed", "passed"] as const)(
  "keeps bounded, redacted formerly bundled Doctor logs when %s",
  (outcome) => {
    const root = tempDirs.make("survivor-doctor-logs-");
    const artifacts = path.join(root, "artifacts");
    mkdirSync(artifacts, { recursive: true });
    const names = ["doctor-fix.out", "doctor-fix.err", "registry.log"];
    for (const name of names) {
      writeFileSync(
        path.join(artifacts, `formerly-bundled-doctor-${name}`),
        `Doctor ${name}\napiKey=sk-proj-${"a".repeat(48)}\n${"bounded line\n".repeat(2000)}`,
      );
    }
    if (outcome === "failed") {
      const captured = runProcess(
        process.execPath,
        [
          path.resolve("scripts/e2e/lib/upgrade-survivor/diagnostics.mjs"),
          "capture",
          artifacts,
          "formerly-bundled-doctor",
          "1",
        ],
        { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
      );
      expect(captured.status, captured.stderr).toBe(0);
    } else {
      writeJson(
        path.join(artifacts, "summary.json"),
        successSummary("2026.11.12", "2026.12.2", {
          backupRollback: backupRollbackProof("2026.11.12", "2026.12.2"),
        }),
      );
    }
    const published = path.join(root, "published");
    publishDiagnostics(artifacts, published, redactSensitiveText, outcome);
    const report = readJson(
      path.join(published, outcome === "failed" ? "failure.json" : "summary.json"),
    );
    for (const name of names) {
      const log = report.logs[`formerly-bundled-doctor-${name}`];
      expect(log).toContain(`Doctor ${name}`);
      expect(log).not.toContain(`sk-proj-${"a".repeat(48)}`);
      expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThanOrEqual(16 * 1024);
      expect(report.omissions[`formerly-bundled-doctor-${name}`]).toContain("truncated");
    }
  },
);

it("does not publish an earlier attempt's Doctor logs when the next attempt fails before Doctor", () => {
  const root = tempDirs.make("survivor-doctor-retry-");
  const artifacts = path.join(root, "artifacts");
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(path.join(artifacts, "formerly-bundled-doctor-doctor-fix.out"), "previous attempt");
  const prepared = runProcess("/bin/bash", [
    "-c",
    'source "$1"; ARTIFACT_DIR="$2"; prepare_diagnostics_capture',
    "bash",
    path.resolve("scripts/lib/upgrade-survivor-diagnostics.sh"),
    artifacts,
  ]);
  expect(prepared.status, prepared.stderr).toBe(0);
  const captured = runProcess(
    process.execPath,
    [
      path.resolve("scripts/e2e/lib/upgrade-survivor/diagnostics.mjs"),
      "capture",
      artifacts,
      "baseline-install",
      "1",
    ],
    { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
  );
  expect(captured.status, captured.stderr).toBe(0);
  const published = path.join(root, "published");
  publishDiagnostics(artifacts, published, redactSensitiveText);
  expect(
    readJson(path.join(published, "failure.json")).logs["formerly-bundled-doctor-doctor-fix.out"],
  ).toBeNull();
});

it("retains matching first-hop maintenance failure and redacts both status streams", () => {
  const root = tempDirs.make("survivor-first-hop-maintenance-");
  const artifacts = path.join(root, "artifacts");
  mkdirSync(artifacts, { recursive: true });
  const secret = `sk-proj-${"a".repeat(48)}`;
  const runId = "fixture-first-hop-run";
  writeFileSync(
    path.join(artifacts, "first-hop-plugin-status.json"),
    JSON.stringify(
      {
        lastRun: {
          runId,
          steps: [{ step: "plugins", status: "failed", detail: "fixture maintenance failure" }],
        },
        apiKey: secret,
        padding: "bounded line".repeat(2000),
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(artifacts, "first-hop-plugin-status.err"),
    `Error: fixture maintenance failure\napiKey=${secret}\n${"bounded line\n".repeat(2000)}`,
  );
  const captured = runProcess(
    process.execPath,
    [
      path.resolve("scripts/e2e/lib/upgrade-survivor/diagnostics.mjs"),
      "capture",
      artifacts,
      "update-candidate",
      "1",
    ],
    { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
  );
  expect(captured.status, captured.stderr).toBe(0);
  const published = path.join(root, "published");
  publishDiagnostics(artifacts, published, redactSensitiveText);
  const report = readJson(path.join(published, "failure.json"));
  expect(report.logs["first-hop-plugin-status.json"]).toContain(runId);
  expect(report.logs["first-hop-plugin-status.json"]).toContain('"status": "failed"');
  for (const name of ["first-hop-plugin-status.json", "first-hop-plugin-status.err"]) {
    expect(report.logs[name]).toContain("fixture maintenance failure");
    expect(report.logs[name]).not.toContain(secret);
    expect(Buffer.byteLength(JSON.stringify(report.logs[name]))).toBeLessThanOrEqual(16 * 1024);
    expect(report.omissions[name]).toContain("truncated");
  }
});
