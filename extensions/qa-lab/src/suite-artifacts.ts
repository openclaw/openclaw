import fs from "node:fs/promises";
import path from "node:path";
import type { QaRunnerTransportArtifacts } from "openclaw/plugin-sdk/qa-runner-runtime";
import { replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { qaEvidenceSummaryV3Schema } from "./evidence-summary-schema.js";
import { QA_EVIDENCE_FILENAME, type QaEvidenceSummaryV3Json } from "./evidence-summary.js";
import { splitQaModelRef, type QaProviderMode } from "./model-selection.js";
import type { QaTransportDriver } from "./qa-transport-registry.js";
import type { QaTransportAdapter } from "./qa-transport.js";
import { renderQaMarkdownReport } from "./report.js";
import type { RuntimeId } from "./runtime-id.js";
import { countQaSuiteFailedScenarios, type QaSuiteSummaryJson } from "./suite-summary.js";
import {
  rejectRemovedQaChannelDriverSelection,
  type QaSuiteScenarioResult,
} from "./suite-types.js";

export async function publishQaSuiteArtifactFiles(params: {
  outputDir: string;
  files: readonly { content: string | Uint8Array; filePath: string }[];
}) {
  await fs.mkdir(params.outputDir, { recursive: true });
  const dirMode = (await fs.stat(params.outputDir)).mode & 0o7777;
  for (const file of params.files) {
    await replaceFileAtomic({
      filePath: file.filePath,
      content: file.content,
      dirMode,
      mode: 0o600,
      preserveExistingMode: true,
      tempPrefix: `${path.basename(file.filePath)}.qa-artifact`,
      syncTempFile: true,
      syncParentDir: true,
      throwOnCleanupError: true,
    });
  }
}

export async function invalidateQaSuiteArtifactGeneration(outputDir: string) {
  for (const fileName of ["qa-suite-summary.json", QA_EVIDENCE_FILENAME, "qa-suite-report.md"]) {
    await fs.rm(path.join(outputDir, fileName), { force: true });
  }
}

type QaSuiteSummaryJsonParams = {
  status?: QaSuiteSummaryJson["run"]["status"];
  scenarios: QaSuiteScenarioResult[];
  startedAt: Date;
  finishedAt: Date;
  metrics?: QaSuiteSummaryJson["metrics"];
  evidence?: QaSuiteSummaryJson["evidence"];
  providerMode: QaProviderMode;
  primaryModel: string;
  alternateModel: string;
  fastMode: boolean;
  concurrency: number;
  channel?: string | null;
  channelDriver?: QaTransportDriver | null;
  channelCapabilityMatrixPath?: string | null;
  channelDriverSmokePath?: string | null;
  scenarioIds?: readonly string[];
  runtimePair?: [RuntimeId, RuntimeId];
};

export type QaSuiteGatewayRssSample = NonNullable<
  NonNullable<QaSuiteSummaryJson["metrics"]>["gatewayProcessRssSamples"]
>[number];

export type QaSuiteGatewayHeapSnapshot = NonNullable<
  NonNullable<QaSuiteSummaryJson["metrics"]>["gatewayHeapSnapshots"]
>[number];

export function buildQaSuiteSummaryJson(params: QaSuiteSummaryJsonParams): QaSuiteSummaryJson {
  rejectRemovedQaChannelDriverSelection(params);
  const primarySplit = splitQaModelRef(params.primaryModel);
  const alternateSplit = splitQaModelRef(params.alternateModel);
  return {
    scenarios: params.scenarios,
    counts: {
      total: params.scenarios.length,
      passed: params.scenarios.filter((scenario) => scenario.status === "pass").length,
      failed: countQaSuiteFailedScenarios(params.scenarios),
      skipped: params.scenarios.filter((scenario) => scenario.status === "skip").length,
    },
    ...(params.metrics ? { metrics: params.metrics } : {}),
    ...(params.evidence ? { evidence: params.evidence } : {}),
    run: {
      status: params.status ?? "completed",
      startedAt: params.startedAt.toISOString(),
      finishedAt: params.finishedAt.toISOString(),
      providerMode: params.providerMode,
      primaryModel: params.primaryModel,
      primaryProvider: primarySplit?.provider ?? null,
      primaryModelName: primarySplit?.model ?? null,
      alternateModel: params.alternateModel,
      alternateProvider: alternateSplit?.provider ?? null,
      alternateModelName: alternateSplit?.model ?? null,
      fastMode: params.fastMode,
      concurrency: params.concurrency,
      channelDriver: params.channelDriver ?? null,
      channel: params.channel ?? null,
      channelCapabilityMatrixPath: params.channelCapabilityMatrixPath ?? null,
      channelDriverSmokePath: params.channelDriverSmokePath ?? null,
      scenarioIds:
        params.scenarioIds && params.scenarioIds.length > 0 ? [...params.scenarioIds] : null,
      runtimePair: params.runtimePair ?? null,
    },
  };
}

export async function writeQaSuiteArtifacts(
  params: Omit<
    QaSuiteSummaryJsonParams,
    "evidence" | "channelCapabilityMatrixPath" | "channelDriverSmokePath"
  > & {
    outputDir: string;
    recordedEvidence: QaEvidenceSummaryV3Json;
    transport: QaTransportAdapter;
    transportArtifacts?: QaRunnerTransportArtifacts;
    isolatedWorkers?: boolean;
    writeEvidenceFile?: boolean;
  },
) {
  const reportPath = path.join(params.outputDir, "qa-suite-report.md");
  const summaryPath = path.join(params.outputDir, "qa-suite-summary.json");
  const evidencePath = path.join(params.outputDir, QA_EVIDENCE_FILENAME);
  const transportEvidenceArtifacts = params.transportArtifacts?.artifacts ?? [];
  const channelCapabilityMatrixPath = transportEvidenceArtifacts.find(
    (artifact) => artifact.kind === "channel-capability-matrix",
  )?.path;
  const channelDriverSmokePath = transportEvidenceArtifacts.find(
    (artifact) => artifact.kind === "channel-driver-smoke",
  )?.path;
  const report = renderQaMarkdownReport({
    title: "OpenClaw QA Scenario Suite",
    inProgress: params.status === "running",
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
    scenarios: params.scenarios,
    notes: [
      ...params.transport.createReportNotes(params),
      ...(params.transportArtifacts?.reportNotes ?? []),
    ],
  });
  const evidence = qaEvidenceSummaryV3Schema.parse(params.recordedEvidence);
  const writeEvidenceFile = params.status !== "running" && (params.writeEvidenceFile ?? true);
  if (!writeEvidenceFile) {
    await fs.rm(evidencePath, { force: true });
  }
  await publishQaSuiteArtifactFiles({
    outputDir: params.outputDir,
    files: [
      { filePath: reportPath, content: report },
      ...(writeEvidenceFile
        ? [{ filePath: evidencePath, content: `${JSON.stringify(evidence, null, 2)}\n` }]
        : []),
      {
        filePath: summaryPath,
        content: `${JSON.stringify(
          buildQaSuiteSummaryJson({
            ...params,
            evidence,
            channelCapabilityMatrixPath: channelCapabilityMatrixPath ?? null,
            channelDriverSmokePath: channelDriverSmokePath ?? null,
          }),
          null,
          2,
        )}\n`,
      },
    ],
  });
  return { evidence, evidencePath, report, reportPath, summaryPath };
}
