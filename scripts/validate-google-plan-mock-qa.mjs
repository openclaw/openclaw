import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scenarioId = "google-ai-ultra-oauth-mock";

function readOccurrenceId(summary) {
  const id = summary?.scenarios?.[0]?.evidenceOccurrenceId;
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) {
    throw new Error("Google plan QA has no valid evidence occurrence");
  }
  return id;
}

export function validateGooglePlanMockQa(
  summary,
  proof,
  outcome,
  targetSha,
  { requireIsolation = false } = {},
) {
  if (outcome !== "success" || !/^[a-f0-9]{40}$/u.test(targetSha)) {
    throw new Error("Google plan QA suite did not succeed for an exact revision");
  }
  if (
    summary?.run?.status !== "completed" ||
    summary.run.providerMode !== "mock-openai" ||
    summary.run.scenarioIds?.length !== 1 ||
    summary.run.scenarioIds[0] !== scenarioId ||
    summary.scenarios?.length !== 1 ||
    summary.scenarios[0].status !== "pass" ||
    summary.counts?.total !== 1 ||
    summary.counts.passed !== 1 ||
    summary.counts.failed !== 0 ||
    summary.counts.skipped !== 0
  ) {
    throw new Error("Google plan QA did not complete its one required scenario");
  }
  readOccurrenceId(summary);
  if (requireIsolation && proof?.executionBoundary !== "isolated-frozen-gateway") {
    throw new Error("Hosted Google plan QA requires the isolated frozen Gateway evidence producer");
  }
  if (
    proof?.candidateSha !== targetSha ||
    proof.scenarioId !== scenarioId ||
    proof.refreshRequests !== 2 ||
    !Number.isSafeInteger(proof.planTurns) ||
    proof.planTurns < 1 ||
    proof.replyVerified !== true ||
    proof.unexpectedRequests !== 0
  ) {
    throw new Error("Google plan QA proof is missing, incomplete, or belongs to another revision");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [summaryFile, outcome, targetSha, mode] = process.argv.slice(2);
  if (mode !== undefined && mode !== "--require-isolation")
    throw new Error("Invalid Google plan QA receipt mode");
  if (outcome !== "success") {
    throw new Error("Google plan QA suite did not succeed");
  }
  const root = realpathSync(path.dirname(summaryFile));
  const summaryBytes = readFileSync(summaryFile);
  const summary = JSON.parse(summaryBytes);
  const evidenceOccurrenceId = readOccurrenceId(summary);
  const proofFile = path.join(
    root,
    "script",
    "occurrences",
    evidenceOccurrenceId,
    scenarioId,
    "google-plan-proof.json",
  );
  if (realpathSync(proofFile) !== proofFile) {
    throw new Error("Google plan QA proof path escaped the selected occurrence");
  }
  const proofBytes = readFileSync(proofFile);
  const proof = JSON.parse(proofBytes);
  validateGooglePlanMockQa(summary, proof, outcome, targetSha, {
    requireIsolation: mode === "--require-isolation",
  });
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  writeFileSync(
    path.join(root, "google-plan-validation-receipt.json"),
    JSON.stringify(
      {
        scenarioId,
        evidenceOccurrenceId,
        targetSha,
        executionBoundary: proof.executionBoundary,
        runId: process.env.GITHUB_RUN_ID,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT,
        workflowSha: process.env.GITHUB_WORKFLOW_SHA,
        summarySha256: sha256(summaryBytes),
        proofSha256: sha256(proofBytes),
      },
      null,
      2,
    ),
  );
}
