import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createReleaseEvidenceClient, validateReleaseRunEvidence } from "../release-ci-summary.mjs";
import { isRecord } from "./record-shared.mjs";

export type AuthenticatedReleaseEvidence = Awaited<ReturnType<typeof validateReleaseRunEvidence>>;

export async function authenticateManifestRecovery(
  manifest: unknown,
  manifestPath: string | undefined,
  client?: ReturnType<typeof createReleaseEvidenceClient>,
) {
  if (!isRecord(manifest) || manifest.receiptRecovery === undefined) {
    return undefined;
  }
  const repository = process.env.GITHUB_REPOSITORY ?? "openclaw/openclaw";
  const verifierSourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
  }).trim();
  return validateReleaseRunEvidence(
    { repository, runId: String(manifest.runId), manifestPath, verifierSourceSha },
    client ?? createReleaseEvidenceClient(repository),
  );
}
