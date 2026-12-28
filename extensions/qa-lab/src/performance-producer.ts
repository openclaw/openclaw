import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureQaEvidenceRuntimeIdentity } from "./evidence-environment.js";
import { createQaEvidenceInvocation } from "./evidence-invocation.js";
import {
  buildScriptEvidenceSummary,
  QA_EVIDENCE_FILENAME,
  type QaEvidenceIdentity,
} from "./evidence-summary.js";
import type { QaPerformanceLane, QaPerformanceProfile } from "./performance-contract.js";

export type QaPerformanceProducerOptions = {
  lane: QaPerformanceLane | "source";
  targetRoot: string;
  outputDir: string;
  evidenceDir: string;
  repeat: number;
  profile?: QaPerformanceProfile;
  gate?: boolean;
  model?: string;
};

export async function runQaPerformanceProducer(
  options: QaPerformanceProducerOptions,
): Promise<{ status: "pass" | "fail" | "blocked" }> {
  if (options.lane === "source" && !options.model?.trim()) {
    throw new Error("source performance requires a model");
  }
  await fs.mkdir(options.evidenceDir, { recursive: true });
  const evidencePath = path.join(options.evidenceDir, QA_EVIDENCE_FILENAME);
  const startedAt = Date.now();
  const report =
    options.lane === "source"
      ? await (
          await import("./performance-source.js")
        ).runQaSourcePerformance({
          targetRoot: options.targetRoot,
          outputDir: options.outputDir,
          repeat: options.repeat,
          model: options.model!,
        })
      : await (
          await import("./performance-runner.js")
        ).runQaPerformance({
          targetRoot: options.targetRoot,
          outputDir: options.outputDir,
          repeat: options.repeat,
          lane: options.lane,
          profile: options.profile ?? "smoke",
          gate: options.gate ?? false,
          model: options.model,
        });
  const launch: QaEvidenceIdentity = {
    source: { ref: report.targetSha || null, integrity: null },
    runtime: captureQaEvidenceRuntimeIdentity(),
    package: null,
    protocol: null,
    accountRef: null,
    proofClass: null,
  };
  const id = `qa-performance-${options.lane}`;
  const invocation = createQaEvidenceInvocation({
    scenarios: [{ id, execution: { kind: "script" } }],
    channel: null,
    launch,
  });
  const occurrenceId = invocation.begin(0);
  const status =
    report.status === "pass"
      ? "pass"
      : options.lane === "source" && report.status === "unsupported"
        ? "blocked"
        : "fail";
  const reportPath = path.resolve(options.outputDir, "qa-performance.json");
  const artifact = {
    kind: "qa-performance",
    path: reportPath,
    source: "qa-performance",
    sha256: createHash("sha256")
      .update(await fs.readFile(reportPath))
      .digest("hex"),
  };
  const generatedAt = new Date().toISOString();
  const rows = buildScriptEvidenceSummary({
    artifactPaths: [artifact],
    evidenceMode: "full",
    generatedAt,
    repoRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { ...process.env, OPENCLAW_QA_REF: launch.source.ref ?? "" },
    packageSource: { kind: "source-checkout", sha: launch.source.ref ?? undefined },
    primaryModel: "model" in report ? report.model : (options.model ?? ""),
    providerMode: options.lane === "live-openai-candidate" ? "live-frontier" : "mock-openai",
    runner: "qa-performance",
    targets: [
      {
        id,
        title: `QA performance ${options.lane}`,
        sourcePath: "extensions/qa-lab/src/performance-producer.ts",
      },
    ],
    results: [
      {
        id,
        status,
        durationMs: Math.max(1, Date.now() - startedAt),
        failureMessage:
          status !== "pass"
            ? report.errors.join("\n") || `Native performance report status: ${report.status}`
            : undefined,
      },
    ],
  });
  invocation.complete(occurrenceId, {
    status,
    entries: rows.entries,
    receipts: [{ id: `${occurrenceId}:report`, phase: "runtime", identity: launch, artifact }],
  });
  invocation.select(0, occurrenceId);
  await fs.writeFile(
    evidencePath,
    JSON.stringify(invocation.snapshot({ generatedAt, evidenceMode: "full" }), null, 2) + "\n",
  );
  return { status };
}
