#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { releaseChildSpec } from "./full-release-validation-policy.mjs";
import {
  releaseChildDispatchInputs,
  releaseChildReuseSha256,
} from "./lib/full-release-child-request.mjs";
import { discoverReusableReleaseChild } from "./lib/full-release-child-reuse.mjs";
import { isWaived } from "./lib/release-validation-waivers.mjs";
import {
  QUALIFICATION_COVERAGE_PATH,
  qualificationProfileAdditionalJobs,
} from "./release-qualification-coverage.mjs";

const [workflow, ...args] = process.argv.slice(2);
const kind = process.env.CHILD_WORKFLOW_KIND;
const role = {
  ci: "normalCi",
  "stable-client": "stableClientCompatibility",
  "plugin-prerelease":
    process.env.PHASE === "candidate" ? "pluginPrereleaseCandidate" : "pluginPrereleaseIndependent",
  "release-checks":
    process.env.PHASE === "candidate" ? "releaseChecksCandidate" : "releaseChecksIndependent",
  "npm-telegram": "npmTelegram",
  performance: "productPerformance",
}[kind];

if (releaseChildSpec(role).workflow !== workflow) {
  throw new Error("Child workflow differs from its release role");
}
if (!process.env.TARGET_VERSION) {
  throw new Error("Child waiver policy requires the exact target version");
}

if (args[0] === "--waiver-only") {
  const waived = isWaived({
    childRole: role,
    targetSha: process.env.TARGET_SHA,
    targetVersion: process.env.TARGET_VERSION,
  });
  if (waived) {
    console.log(`Waived ${workflow}; no child run is required.`);
  }
  process.exit(waived ? 0 : 3);
}

const sourcePath = process.env.CHILD_WORKFLOW_DIRECTORY
  ? resolve(process.env.CHILD_WORKFLOW_DIRECTORY, workflow)
  : new URL(`../.github/workflows/${workflow}`, import.meta.url);
const source = readFileSync(sourcePath, "utf8");
let selection;
try {
  const inputs = releaseChildDispatchInputs(source, args);
  const purpose = args.some(
    (arg, index) => index % 2 === 1 && arg.startsWith("validation_purpose="),
  )
    ? inputs.validation_purpose
    : undefined;
  const transport = process.env.GITHUB_REF ?? "";
  const eligible =
    inputs.release_profile === "beta"
      ? ["all", "qa-parity"].includes(inputs.rerun_group)
      : ["stable", "full"].includes(inputs.release_profile) &&
        purpose === "publish" &&
        process.env.GITHUB_REPOSITORY === "openclaw/openclaw" &&
        /^refs\/heads\/release-ci\/[0-9a-f]{12}-[0-9]+$/u.test(transport) &&
        transport.startsWith(
          "refs/heads/release-ci/" + process.env.PARENT_WORKFLOW_SHA?.slice(0, 12) + "-",
        ) &&
        ["all", "live-e2e"].includes(inputs.rerun_group) &&
        !inputs.live_suite_filter;
  const requiredJobs =
    role === "releaseChecksIndependent" && eligible
      ? qualificationProfileAdditionalJobs(
          JSON.parse(
            readFileSync(
              process.env.CHILD_WORKFLOW_DIRECTORY
                ? resolve(
                    process.env.CHILD_WORKFLOW_DIRECTORY,
                    "../..",
                    QUALIFICATION_COVERAGE_PATH,
                  )
                : new URL("../" + QUALIFICATION_COVERAGE_PATH, import.meta.url),
              "utf8",
            ),
          ),
          inputs.release_profile,
          role,
          purpose,
        )
      : undefined;
  selection = await discoverReusableReleaseChild({
    repository: process.env.GITHUB_REPOSITORY,
    targetSha: process.env.TARGET_SHA,
    policyTargetVersion: process.env.TARGET_VERSION,
    workflowSha: process.env.PARENT_WORKFLOW_SHA,
    role,
    inputs,
    requiredJobs,
    excludeRunId: process.env.GITHUB_RUN_ID,
  });
} catch (error) {
  console.error(`${role} reuse verification failed: ${error.message}`);
  process.exit(1);
}
if (selection) {
  const json = JSON.stringify(selection);
  console.log(`FRV_CHILD_REUSE_SHA256=${releaseChildReuseSha256(selection)}`);
  console.log(`Reused ${workflow}: ${selection.url} (attempt 1)`);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `run_id=${selection.runId}\nrun_attempt=1\nurl=${selection.url}\nchild_reuse=${json}\n`,
  );
} else {
  process.exitCode = 3;
}
