import { execFileSync } from "node:child_process";
import { resolveRelayAuthRelease } from "../extensions/browser/scripts/relay-auth-release.mjs";
import {
  browserRelayAuthRecordJson,
  produceBrowserRelayAuthRecord,
} from "./lib/browser-relay-auth-record.mjs";
import { decodePublicationDispatchEnvelope } from "./lib/full-release-publication-inputs.mjs";
import { parseReleasePlanLockJson } from "./release-plan-contract.mjs";
import { verifyQualificationAdmission } from "./release-qualification-admission.mjs";

const runGh = (args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1024 * 1024,
    timeout: 60_000,
  });

export function qualifyBrowserRelayAuthBuild({
  planLockJson,
  descriptor,
  inputs,
  qualificationSha,
  workflowRef,
  candidateSha,
  runGh: github = runGh,
  downloadArchive,
  now = Date.now(),
}) {
  const { plan } = parseReleasePlanLockJson(planLockJson + "\n");
  if (
    plan.candidate_sha !== candidateSha ||
    !["beta-publish", "stable-publish"].includes(plan.purpose) ||
    !plan.browser_relay_auth
  ) {
    throw new Error("Browser relay build requires the exact publish release plan");
  }
  const admitted = verifyQualificationAdmission({
    descriptor,
    repository: "openclaw/openclaw",
    candidateSha,
    qualificationSha,
    workflowRef,
    inputs,
    runGh: github,
    ...(downloadArchive ? { downloadArchive } : {}),
  });
  const intent = decodePublicationDispatchEnvelope(admitted.request.inputs.trusted_workflow_json);
  const record = plan.browser_relay_auth;
  if (
    intent.validationPurpose !== "publish" ||
    intent.laneInputs?.browser_relay_auth_plan_lock_json !== planLockJson
  ) {
    throw new Error("Browser relay record differs from authenticated qualification publish intent");
  }
  const observed = produceBrowserRelayAuthRecord(
    {
      phase: record.phase,
      extensionTag: record.clients.extension.tag,
      mcporterTag: record.clients.mcporter.tag,
      v2ExpiresAt: record.v2ExpiresAt,
    },
    github,
    now,
  );
  if (browserRelayAuthRecordJson(observed) !== browserRelayAuthRecordJson(record)) {
    throw new Error("Browser relay public predecessor receipts changed");
  }
  return {
    minimumAuthVersion: record.phase === "grace" ? 2 : 3,
    v2ExpiresAt: record.v2ExpiresAt,
    phase: record.phase,
    rehearsal: false,
  };
}

export function resolveBrowserRelayAuthBuild(env = process.env, repoRoot = process.cwd()) {
  const qualified = env.OPENCLAW_BROWSER_RELAY_AUTH_QUALIFIED;
  const rehearsal = env.OPENCLAW_BROWSER_RELAY_AUTH_RELEASE;
  if (!qualified) {
    if (rehearsal && env.OPENCLAW_BUILD_PRIVATE_QA !== "1") {
      throw new Error("Browser relay rehearsal requires a private QA build");
    }
    return resolveRelayAuthRelease(
      rehearsal,
      env.OPENCLAW_BUILD_TIMESTAMP,
      env.OPENCLAW_CONTROL_UI_RELEASE_BUILD === "1",
    );
  }
  if (rehearsal) {
    throw new Error("Browser relay qualified and rehearsal inputs are mutually exclusive");
  }
  const candidateSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const { planLockJson, descriptor, inputs, qualificationSha, workflowRef } = JSON.parse(qualified);
  return qualifyBrowserRelayAuthBuild({
    planLockJson,
    descriptor,
    inputs,
    qualificationSha,
    workflowRef,
    candidateSha,
  });
}
