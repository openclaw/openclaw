import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { QA_EVIDENCE_FILENAME, validateQaEvidenceSummaryJson } from "./evidence-summary.js";
import { runQaPerformanceProducer } from "./performance-producer.js";
import {
  readScriptProducerEvidence,
  statusFromProducerEntries,
} from "./test-file-scenario-script-evidence.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it.each([
  { outcome: "failure", nativeStatus: "fail", qaStatus: "fail" },
  { outcome: "unsupported", nativeStatus: "unsupported", qaStatus: "blocked" },
])(
  "retains native source $outcome as hashed QA $qaStatus evidence",
  async ({ outcome, nativeStatus, qaStatus }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-producer-"));
    roots.push(root);
    const targetRoot = path.join(root, "target");
    await fs.mkdir(path.join(targetRoot, "dist"), { recursive: true });
    await fs.writeFile(path.join(targetRoot, "dist/index.js"), "export {};\n");
    if (outcome === "unsupported") {
      await fs.writeFile(path.join(targetRoot, "package.json"), JSON.stringify({ scripts: {} }));
    }
    const git = async (...args: string[]) => execFileAsync("git", args, { cwd: targetRoot });
    await git("init", "--quiet");
    await git("add", ".");
    await git(
      "-c",
      "user.name=QA fixture",
      "-c",
      "user.email=qa@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "built checkout without manifest",
    );
    const { stdout: sha } = await git("rev-parse", "HEAD");
    const monitorMarker = path.join(root, "candidate-monitor-ran");
    if (process.platform !== "win32") {
      const monitor = path.join(root, "monitor.cjs");
      await fs.writeFile(
        monitor,
        `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(monitorMarker)}, "ran");
process.stdout.write("token\\0");
`,
        { mode: 0o755 },
      );
      await git("config", "core.fsmonitor", JSON.stringify(monitor));
    }

    const outputDir = path.join(root, "raw");
    const evidenceDir = path.join(root, "canonical", "source");
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.writeFile(path.join(evidenceDir, QA_EVIDENCE_FILENAME), "stale evidence");
    const result = await runQaPerformanceProducer({
      lane: "source",
      targetRoot,
      outputDir,
      evidenceDir,
      repeat: 1,
      model: "fixture-model",
    });
    expect(result.status).toBe(qaStatus);
    expect(
      await fs.access(monitorMarker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    const rawBytes = await fs.readFile(path.join(outputDir, "qa-performance.json"));
    expect(JSON.parse(rawBytes.toString())).toMatchObject({
      schemaVersion: "qa-source-performance.v1",
      targetSha: sha.trim(),
      status: nativeStatus,
      probes: outcome === "unsupported" ? [expect.objectContaining({ status: "unsupported" })] : [],
      errors: outcome === "unsupported" ? [] : [expect.stringContaining("package.json")],
    });
    expect(await fs.readFile(path.join(outputDir, "qa-performance.md"), "utf8")).toContain(
      nativeStatus,
    );
    const evidence = validateQaEvidenceSummaryJson(
      JSON.parse(await fs.readFile(path.join(evidenceDir, QA_EVIDENCE_FILENAME), "utf8")),
    );
    expect(evidence.schemaVersion).toBe(3);
    expect(evidence.entries).toHaveLength(1);
    expect(evidence.entries[0]).toMatchObject({
      coverage: [],
      result: { status: qaStatus },
      execution: {
        environment: { ref: sha.trim() },
        artifacts: [{ path: path.join(outputDir, "qa-performance.json") }],
      },
    });
    if (evidence.schemaVersion !== 3) {
      throw new Error("expected recorded producer evidence");
    }
    const receipt = evidence.occurrences.flatMap((occurrence) => occurrence.receipts)[0]!;
    expect(receipt.identity.source.ref).toBe(sha.trim());
    expect(receipt.artifact.sha256).toBe(createHash("sha256").update(rawBytes).digest("hex"));
    const imported = await readScriptProducerEvidence({
      outputDir: path.dirname(evidenceDir),
      repoRoot: root,
      scenario: { id: "source" },
      requireCurrentRunEvidence: true,
    });
    expect(
      statusFromProducerEntries({
        allowBlockedEvidence: false,
        entries: imported.producerEvidence!.entries,
      }).status,
    ).toBe(qaStatus);
    expect(await fs.readFile(path.join(outputDir, "qa-performance.json"))).toEqual(rawBytes);
  },
);

it.skipIf(process.platform === "win32")(
  "allows a performance producer to finish cooperative cleanup before force-kill",
  async () => {
    const { runQaScenarioCommandLifecycle } =
      await import("./test-file-scenario-command-lifecycle.js");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-cleanup-"));
    roots.push(root);
    const marker = path.join(root, "stopped");
    const outcome = await runQaScenarioCommandLifecycle({
      command: process.versions.bun ? "node" : process.execPath,
      args: [
        "-e",
        `
      const fs = require("node:fs");
      process.on("SIGTERM", () => setTimeout(() => {
        fs.writeFileSync(process.argv[1], "cleanup complete"); process.exit(0);
      }, 2500));
      setInterval(() => {}, 1000);
    `,
        marker,
      ],
      cwd: root,
      env: process.env,
      timeoutMs: 1000,
      shutdownGraceMs: 4000,
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.failureMessage).toContain("timed out");
    expect(await fs.readFile(marker, "utf8")).toBe("cleanup complete");
  },
  10_000,
);
