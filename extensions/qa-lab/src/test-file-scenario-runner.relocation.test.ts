import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveQaArtifactPath, toRepoArtifactPath } from "./cli-paths.js";
import { createQaEvidenceInvocation } from "./evidence-invocation.js";
import { collectQaEvidenceArtifacts, validateQaEvidenceSummaryJson } from "./evidence-summary.js";
import {
  buildScriptProducerEvidence,
  createScenarioRunnerTestHarness,
  makeTestFileScenario,
  QA_TEST_RUNNER_DEFAULTS,
  runQaTestFileScenariosWithCommand as runQaTestFileScenarios,
} from "./test-file-scenario-runner.test-support.js";

const harness = createScenarioRunnerTestHarness();
afterEach(() => harness.cleanup());

it.each([false, true])(
  "projects the canonical bundle without rewriting captured evidence (outside=%s)",
  async (outside) => {
    const repoRoot = await harness.makeTempRepo("qa-relocation-");
    const artifactRoot = path.join(repoRoot, "raw");
    const outputDir = path.join(artifactRoot, "qa-run");
    await fs.mkdir(artifactRoot);
    const reportPath = path.join(outside ? repoRoot : artifactRoot, "native-report.json");
    const report = Buffer.from('{"targetSha":"candidate-sha","passed":1}\n');
    await fs.writeFile(reportPath, report);
    const launch = {
      source: { ref: "candidate-sha", integrity: "git:candidate-sha" },
      runtime: { id: "node", version: process.version },
      package: null,
      protocol: null,
      accountRef: null,
      proofClass: null,
    };
    const producer = createQaEvidenceInvocation({
      scenarios: [{ id: "native-check", execution: { kind: "script" } }],
      channel: null,
      launch,
    });
    const id = producer.begin(0);
    producer.complete(id, {
      status: "pass",
      entries: buildScriptProducerEvidence({
        status: "pass",
        artifacts: [{ kind: "native-report", path: toRepoArtifactPath(repoRoot, reportPath) }],
      }).entries,
      receipts: [
        {
          id: "native-receipt",
          phase: "prepared",
          identity: launch,
          artifact: {
            kind: "native-report",
            source: "script",
            path: reportPath,
            sha256: createHash("sha256").update(report).digest("hex"),
          },
        },
      ],
    });
    producer.select(0, id);
    const raw = Buffer.from(
      JSON.stringify(producer.snapshot({ generatedAt: "2026-12-20T00:00:00Z" }), null, 4),
    );
    let blobPath = "";
    const run = runQaTestFileScenarios({
      repoRoot,
      outputDir,
      artifactRoot,
      ...QA_TEST_RUNNER_DEFAULTS,
      scenarios: [makeTestFileScenario("script", "producer.mjs")],
      runCommand: async (command) => {
        const base = command.args[command.args.indexOf("--artifact-base") + 1]!;
        blobPath = path.join(base, "qa-evidence.json");
        await fs.writeFile(blobPath, raw);
        return { exitCode: 0, stdout: "native completed", stderr: "" };
      },
    });
    if (outside) {
      await expect(run).rejects.toThrow("must remain inside artifactRoot");
      return;
    }
    const result = await run;
    expect(await fs.readFile(blobPath)).toEqual(raw);
    const relocated = path.join(await harness.makeTempRepo("qa-relocated-"), "copied");
    await fs.cp(artifactRoot, relocated, { recursive: true });
    await fs.rm(artifactRoot, { recursive: true });
    const evidenceDir = path.join(relocated, "qa-run");
    const canonical = validateQaEvidenceSummaryJson(
      JSON.parse(await fs.readFile(path.join(evidenceDir, "qa-evidence.json"), "utf8")),
    );
    expect(canonical).toEqual(result.evidence);
    for (const artifact of collectQaEvidenceArtifacts(canonical)) {
      expect(path.isAbsolute(artifact.path)).toBe(false);
      expect(artifact.path).not.toContain("<repo-root>");
      const bytes = await fs.readFile(
        resolveQaArtifactPath("/missing-repo", evidenceDir, artifact.path),
      );
      if ("sha256" in artifact) {
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.sha256);
      }
      if (artifact.kind === "native-report") {
        expect(JSON.parse(bytes.toString()).targetSha).toBe("candidate-sha");
      }
      if (artifact.kind === "producer-evidence") {
        expect(bytes).toEqual(raw);
      }
    }
    if (canonical.schemaVersion !== 3) {
      throw new Error("expected v3");
    }
    expect(canonical.occurrences.find((item) => item.id === id)?.launch).toEqual(launch);
  },
);
