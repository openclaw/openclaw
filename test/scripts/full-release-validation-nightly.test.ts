import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import * as publication from "../../scripts/full-release-publication-contract.mjs";
import * as validation from "../../scripts/full-release-validation-at-sha.mts";
import { runAuthFixture } from "./ci-checkout-auth.test-support.js";
import * as workflow from "./ci-workflow.test-support.js";

const nightlyPath = ".github/workflows/full-release-validation-nightly.yml";
const nightly = workflow.readWorkflow(nightlyPath);
const frv = workflow.readWorkflow(".github/workflows/full-release-validation.yml");
const watcher = workflow.readWorkflow(".github/workflows/full-release-state-watcher.yml").jobs
  .watch;
const job = nightly.jobs.validate;
const steps: workflow.WorkflowStep[] = job.steps;
const helperStep = steps.find((step) => step.run?.includes("pnpm ci:full-release"));
const waitMinutes = validation.FULL_RELEASE_WAIT_TIMEOUT_MINUTES;

it.each([
  ["openclaw/openclaw", "refs/heads/main", "decision", "workflow_dispatch", true],
  ["openclaw/openclaw", "refs/heads/release-ci/abcdef-123", "drain", "workflow_dispatch", true],
  ["openclaw/openclaw", "refs/heads/topic", "decision", "workflow_dispatch", false],
  ["fork/openclaw", "refs/heads/main", "decision", "workflow_dispatch", false],
  ["openclaw/openclaw", "refs/heads/main", "unknown", "workflow_dispatch", false],
  ["openclaw/openclaw", "refs/heads/main", "decision", "pull_request", false],
] as const)(
  "restricts the reusable watcher to its release caller: %s %s %s %s",
  (repository, ref, mode, eventName, allowed) => {
    expect(
      workflow.evaluateWorkflow("${{ " + watcher.if + " }}", {
        repository,
        ref,
        eventName,
        workflowRef: repository + "/.github/workflows/full-release-validation.yml@" + ref,
        inputs: { mode, source_admitted: true, runner_label: "boat" },
        additionalNeeds: { provision: { result: "success", outputs: {} } },
      }),
    ).toBe(allowed);
  },
);

it("keeps two Boat qualifications per day and preserves the other backend schedules", () => {
  const primary = "7 6,18 * * *";
  const extra = "7 0,3,9,12,15,21 * * *";
  expect(nightly.on.schedule).toEqual([{ cron: primary }, { cron: extra }]);
  expect(nightly.concurrency["cancel-in-progress"]).toBe(false);
  for (const [runnerBackend, schedule, provision, validate] of [
    ["boat", primary, true, true],
    ["boat", extra, false, false],
    ["boat", undefined, true, true],
    ["github", primary, false, true],
    ["hybrid", extra, false, true],
    ["blacksmith", undefined, false, true],
  ] as const) {
    const context = {
      runnerBackend,
      eventName: schedule ? "schedule" : "workflow_dispatch",
      githubEvent: { schedule },
      jobResults: { boat_nightly_runner: provision ? "success" : "skipped" },
    } as const;
    const admits = (name: string) =>
      workflow.evaluateWorkflow("${{ " + nightly.jobs[name].if + " }}", context);
    expect(admits("boat_nightly_runner")).toBe(provision);
    expect(admits("validate")).toBe(validate);
    expect(admits("cleanup_boat_nightly_runner")).toBe(provision);
    expect(workflow.evaluateWorkflow(nightly.concurrency.group, context)).toBe(
      validate ? "full-release-validation-nightly" : "full-release-validation-nightly-idle",
    );
    expect(workflow.evaluateWorkflow(helperStep?.env?.HOSTED_NPM, context)).toBe(
      runnerBackend === "boat" && schedule !== undefined,
    );
  }
  expect(nightly.on.workflow_dispatch?.inputs?.operation).toMatchObject({
    default: "full-release-validation",
    options: ["full-release-validation", "runner-canary"],
  });
});

it("isolates the main-only scheduling canary while preserving cleanup admission", () => {
  const canary = nightly.jobs.runner_canary;
  const context = {
    eventName: "workflow_dispatch" as const,
    runnerBackend: "hybrid" as const,
    inputs: { operation: "runner-canary" },
    boatReleaseRunnerGroup: "boat-watchers",
    additionalNeeds: {
      boat_nightly_runner: {
        result: "success" as const,
        outputs: { nightly_label: "owned-label" },
      },
    },
  };
  expect(workflow.evaluateWorkflow(nightly.concurrency.group, context)).toBe(
    "full-release-validation-nightly-canary",
  );
  expect(workflow.evaluateWorkflow(canary["runs-on"], context)).toEqual({
    group: "boat-watchers",
    labels: "owned-label",
  });
  expect(canary["timeout-minutes"]).toBe(10);
  expect(canary.permissions).toEqual({ contents: "read" });
  const provisionSteps: workflow.WorkflowStep[] = nightly.jobs.boat_nightly_runner.steps;
  const provision = workflow.requiredWorkflowStep(provisionSteps, "Provision nightly runner");
  expect(provision.with).toMatchObject({ operation: "provision", role: "nightly" });
  const recover = workflow.requiredWorkflowStep(provisionSteps, "Recover earlier Boat allocations");
  expect(recover.uses).toBe(provision.uses);
  expect(recover.with).toMatchObject({ operation: "recover", role: "nightly" });
  expect(recover.with?.["runner-group"]).toBe("${{ vars.BOAT_RELEASE_RUNNER_GROUP }}");
  expect(recover.id).toBe("recovery");
  expect(provision.with?.["runner-token"]).toBe("${{ steps.recovery.outputs.token }}");
  expect(provisionSteps.indexOf(recover)).toBeLessThan(provisionSteps.indexOf(provision));
  expect(recover.if).toBeUndefined();
  expect(recover["continue-on-error"]).toBeUndefined();
  expect(provision.if).toBeUndefined();
  expect(recover["timeout-minutes"]).toBe(10);
  expect(nightly.jobs.boat_nightly_runner["timeout-minutes"]).toBe(40);
  expect(nightly.jobs.boat_nightly_runner.name).toBe("Provision Boat nightly runner");
  expect(nightly.jobs.boat_nightly_runner.permissions).toEqual({
    actions: "read",
    contents: "read",
  });
  expect(canary.steps.slice(1, 3)).toEqual(steps.slice(0, 2));
  const admits = (name: string, override = {}) =>
    workflow.evaluateWorkflow(`\${{ ${nightly.jobs[name].if} }}`, { ...context, ...override });
  expect(admits("boat_nightly_runner")).toBe(true);
  expect(admits("runner_canary")).toBe(true);
  expect(admits("validate")).toBe(false);
  expect(admits("cleanup_boat_nightly_runner", { cancelled: true, failed: true })).toBe(true);
  for (const override of [
    { repository: "fork/openclaw" },
    { ref: "refs/heads/topic" },
    { eventName: "schedule" },
    { additionalNeeds: { boat_nightly_runner: { result: "failure", outputs: {} } } },
  ]) {
    expect(admits("runner_canary", override)).toBe(false);
  }
});

it("skips the canary watchdog after failed provisioning but still cleans up and fails the canary", () => {
  const cleanupSteps: workflow.WorkflowStep[] = nightly.jobs.cleanup_boat_nightly_runner.steps;
  const context = {
    eventName: "workflow_dispatch" as const,
    inputs: { operation: "runner-canary" },
    additionalNeeds: { boat_nightly_runner: { result: "failure" as const, outputs: {} } },
    steps: { canary_wait: { outcome: "skipped" as const, outputs: {} } },
  };
  const admits = (name: string) =>
    workflow.evaluateWorkflow(
      "${{ " + workflow.requiredWorkflowStep(cleanupSteps, name).if + " }}",
      context,
    );
  expect(admits("Await the managed runner canary")).toBe(false);
  expect(admits("Cancel an unfinished canary before cleanup")).toBe(false);
  expect(admits("Cleanup nightly runner")).toBe(true);
  expect(admits("Require successful canary completion")).toBe(true);
  const verdict = workflow.requiredWorkflowStep(
    cleanupSteps,
    "Require successful canary completion",
  );
  expect(
    workflow.runWorkflowShellScript(verdict.run!, { env: { CANARY_SUCCEEDED: "" } }).status,
  ).toBe(1);
});

it.each([
  ["watch", "queued", true, undefined],
  ["watch", "queued", false, undefined],
  ["watch", "in_progress", false, undefined],
  ["cancel", "in_progress", true, undefined],
  ["cancel", "in_progress", false, undefined],
  ["cancel", "in_progress", false, "wrong-label"],
] as const)("bounds canary %s from %s (completes=%s)", async (phase, status, completes, label) => {
  const cleanup = nightly.jobs.cleanup_boat_nightly_runner;
  const cleanupSteps: workflow.WorkflowStep[] = cleanup.steps;
  const step = cleanupSteps.find((candidate) =>
    phase === "watch"
      ? candidate.id === "canary_wait"
      : candidate.name === "Cancel an unfinished canary before cleanup",
  )!;
  if (phase === "cancel") {
    expect(
      workflow.evaluateWorkflow("${{ " + step.if + " }}", {
        eventName: "workflow_dispatch",
        inputs: { operation: "runner-canary" },
        additionalNeeds: {
          boat_nightly_runner: { result: "success", outputs: { nightly_label: "owned-label" } },
        },
        steps: { canary_wait: { outputs: { terminal: "false" } } },
      }),
    ).toBe(true);
  }
  const outputs = new Map<string, unknown>();
  const failures: string[] = [];
  let now = 0;
  let calls = 0;
  let cancelled = false;
  const script = step.with?.script;
  if (typeof script !== "string") {
    throw new Error("Missing canary script");
  }
  const execution = runInNewContext(`(async () => { ${script} })()`, {
    context: { repo: { owner: "openclaw", repo: "openclaw" }, runId: 123, sha: "source" },
    process: { env: { GITHUB_RUN_ATTEMPT: "2", CANARY_LABEL: "owned-label" } },
    Date: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => {
      now += delay;
      callback();
    },
    core: {
      setOutput: (key: string, value: unknown) => outputs.set(key, value),
      setFailed: (message: string) => failures.push(message),
    },
    github: {
      rest: {
        actions: {
          cancelWorkflowRun: async (request: unknown) => {
            expect(request).toMatchObject({ run_id: 123, request: { timeout: 10_000 } });
            cancelled = true;
          },
          listJobsForWorkflowRunAttempt: async (request: unknown) => {
            expect(request).toMatchObject({
              run_id: 123,
              attempt_number: 2,
              request: { timeout: 10_000 },
            });
            return {
              data: {
                jobs: [
                  {
                    name: "Verify Boat runner scheduling",
                    head_sha: "source",
                    labels: [label ?? "owned-label"],
                    status: completes && calls++ > 0 ? "completed" : status,
                    conclusion: "success",
                    runner_id: 7,
                    runner_name: "owned-label",
                  },
                ],
              },
            };
          },
        },
      },
    },
  });
  if (label) {
    await expect(execution).rejects.toThrow("Canary job does not match this workflow's runner.");
  } else if (phase === "cancel" && !completes) {
    await expect(execution).rejects.toThrow("Canary cancellation did not settle");
  } else {
    await execution;
  }
  if (phase === "watch") {
    expect(outputs.get("terminal")).toBe(String(completes));
    expect(outputs.get("succeeded")).toBe(completes || "false");
    expect(failures).toHaveLength(completes ? 0 : 1);
  }
  expect(cancelled).toBe(phase === "cancel");
  expect(now).toBe(label ? 0 : completes ? 5_000 : 300_000);
  expect(cleanup.needs).not.toContain("runner_canary");
  const cancel = cleanupSteps.findIndex(
    (candidate) => candidate.name === "Cancel an unfinished canary before cleanup",
  );
  expect(cancel).toBeLessThan(cleanupSteps.findIndex((candidate) => candidate.id === "nightly"));
  expect(cleanupSteps[cancel]?.if).toContain("always()");
  expect(cleanupSteps.find((candidate) => candidate.id === "nightly")!.if).toBe("always()");
});

it.each(["schedule", "workflow_dispatch"] as const)("restricts %s to main", (eventName) => {
  expect(
    [
      { ref: "refs/heads/main" },
      { ref: "refs/heads/main", repository: "fork/openclaw" },
      { ref: "refs/heads/topic" },
    ].map((context) =>
      workflow.evaluateWorkflow("${{ " + job.if + " }}", { eventName, ...context }),
    ),
  ).toEqual([true, false, false]);
});

it("pins candidate, tooling and qualification inputs through the SHA-pinned helper", () => {
  const text = workflow.readTrackedText(nightlyPath);
  expect(text).not.toMatch(/createWorkflowDispatch|gh workflow run/u);
  expect(text).toContain("--trusted-workflow-ref main");
  expect(text).not.toMatch(/--ref\s+main|ref:\s*["']?main["']?\s*$/mu);
  expect(Object.keys(nightly.jobs)).toEqual([
    "boat_nightly_runner",
    "runner_canary",
    "validate",
    "cleanup_boat_nightly_runner",
  ]);
  expect(job.permissions).toEqual({ actions: "write", contents: "write" });
  expect(workflow.evaluateWorkflow(job["runs-on"], { runnerBackend: "github" })).toBe(
    "ubuntu-24.04",
  );
  expect(job["timeout-minutes"]).toBe(waitMinutes);
  expect(watcher["timeout-minutes"]).toBe(waitMinutes);
  expect(steps[0]).toMatchObject({
    uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/u),
    with: {
      ref: "${{ github.sha }}",
      "fetch-depth": 0,
      filter: "blob:none",
      "persist-credentials": false,
    },
  });
  expect(helperStep?.env).toEqual({
    GH_TOKEN: "${{ github.token }}",
    HOSTED_NPM: expect.any(String),
    VALIDATION_SHA: "${{ github.sha }}",
  });
  const sha = "a".repeat(40);
  const command = helperStep!.run!.replaceAll("\\\n", " ").trim();
  const [pnpm, script, ...argv] = command.split(/\s+/u);
  expect([pnpm, script]).toEqual(["pnpm", "ci:full-release"]);
  const args = validation.parseArgs(
    argv.map((arg) => arg.replaceAll('"$VALIDATION_SHA"', sha).replaceAll('"$HOSTED_NPM"', "true")),
  );
  expect(args).toMatchObject({
    sha,
    workflowSha: sha,
    targetRef: "",
    trustedWorkflowRef: "main",
    keepBranch: false,
    failOnBlocked: true,
    dryRun: false,
  });
  const { validation_purpose, ...wireInputs } = args.inputs;
  expect(wireInputs).toEqual({
    provider: "openai",
    mode: "both",
    release_profile: "stable",
    npm_preflight_use_github_hosted_runners: "true",
    run_release_soak: "true",
    reuse_evidence: "true",
    rerun_group: "all",
    allow_unreleased_changelog: "true",
    fail_fast: "false",
  });
  for (const [key, value] of Object.entries(wireInputs)) {
    const declared = frv.on.workflow_dispatch?.inputs?.[key];
    expect(declared, key).toBeDefined();
    if (declared?.type === "choice") {
      expect(declared.options, key).toContain(value);
    }
  }
  const purpose = publication.normalizePublicationIntent(validation_purpose, undefined);
  expect(publication.publicationDispatchEnvelope(null, purpose)).toBe(
    '{"publicationSelection":null,"trustedWorkflow":null,"validationPurpose":"main-qualification"}',
  );
});

it.skipIf(process.platform === "win32")(
  "keeps full nightly ancestry and reads omitted history without retaining credentials",
  async () => {
    const report = await runAuthFixture("public-history", JSON.stringify(steps[0]?.with));
    expect(report).toMatchObject({
      shallow: false,
      missingHistoricalBlob: true,
      verifierFetched: false,
      historicalReadSucceeded: true,
      nextMainBlobOmitted: true,
      credentialPersisted: false,
    });
    expect(report.postCheckoutRequests.length).toBeGreaterThan(0);
    expect(
      report.postCheckoutRequests.every(
        (request: { authorizationPresent: boolean }) => !request.authorizationPresent,
      ),
    ).toBe(true);
  },
  50_000,
);

it("keeps the nightly watcher on its own Boat runner and always cleans up", () => {
  expect(nightly.jobs.boat_nightly_runner.outputs.nightly_attempt).toBe(
    "${{ github.run_attempt }}",
  );
  expect(
    workflow.requiredWorkflowStep(
      nightly.jobs.cleanup_boat_nightly_runner.steps,
      "Cleanup nightly runner",
    ),
  ).toMatchObject({
    with: { "runner-attempt": "${{ needs.boat_nightly_runner.outputs.nightly_attempt }}" },
  });
  const failedProvision = {
    runnerBackend: "boat" as const,
    ref: "refs/heads/main",
    additionalNeeds: { boat_nightly_runner: { result: "failure" as const, outputs: {} } },
  };
  const waiter = nightly.jobs.validate;
  expect(waiter.needs).toContain("boat_nightly_runner");
  expect(waiter["timeout-minutes"]).toBe(720);
  expect(
    workflow.evaluateWorkflow(waiter["runs-on"], {
      runnerBackend: "boat",
      releaseRunnerGroup: "hosted-controls",
      boatReleaseRunnerGroup: "boat-watchers",
      additionalNeeds: {
        boat_nightly_runner: {
          result: "success",
          outputs: {
            nightly_label: "nightly",
          },
        },
      },
    }),
  ).toMatchObject({ group: "boat-watchers" });
  expect(workflow.evaluateWorkflow(`\${{ ${waiter.if} }}`, failedProvision)).toBe(false);
  expect(
    workflow.evaluateWorkflow(`\${{ ${waiter.if} }}`, {
      ...failedProvision,
      additionalNeeds: { boat_nightly_runner: { result: "success", outputs: {} } },
    }),
  ).toBe(true);
  expect(nightly.jobs.cleanup_boat_nightly_runner.needs).toEqual([
    "boat_nightly_runner",
    "validate",
  ]);
  expect(
    workflow.evaluateWorkflow(`\${{ ${nightly.jobs.cleanup_boat_nightly_runner.if} }}`, {
      ...failedProvision,
      failed: true,
      cancelled: true,
    }),
  ).toBe(true);
  expect(
    workflow.evaluateWorkflow(`\${{ ${nightly.jobs.boat_nightly_runner.if} }}`, {
      ...failedProvision,
      cancelled: true,
    }),
  ).toBe(false);
});

it.each([true, false])("honors child evidence reuse=%s on the helper ref", (reuseEvidence) => {
  expect(
    workflow.evaluateWorkflow(frv.env.CHILD_EVIDENCE_REUSE, {
      inputs: { reuse_evidence: reuseEvidence, rerun_group: "all" },
      ref: "refs/heads/release-ci/aaaaaaaaaaaa-1790000000000",
    }),
  ).toBe(reuseEvidence);
});
