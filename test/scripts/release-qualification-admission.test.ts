import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { canonicalizeJsonValue } from "../../scripts/lib/canonical-json.mjs";
import {
  buildQualificationAdmissionRequest,
  produceQualificationAdmission,
  QUALIFICATION_WORKFLOW,
  resolveQualificationAdmissionDescriptor,
  revalidateQualificationAdmissionAuthority,
  verifyReleaseQualificationOperators,
  verifyQualificationAdmissionWithCapabilities,
  semanticQualificationInputs,
  QUALIFICATION_ADMISSION_WORKFLOW,
} from "../../scripts/release-qualification-admission.mjs";
import { makeStoredZip } from "./actions-artifact-zip.test-support.js";
import {
  evaluateWorkflowExpression,
  readWorkflow,
  requiredWorkflowStep,
} from "./ci-workflow.test-support.js";
import {
  candidateSha,
  publisherSha,
  request,
  fixture,
} from "./release-qualification-admission.test-support.js";

it.each([false, true])(
  "selects package-only evidence only when the pinned verifier supports it (%s)",
  (supported) => {
    const f = fixture();
    if (supported) {
      f.sources.set(
        `${publisherSha}:${QUALIFICATION_ADMISSION_WORKFLOW}`,
        readFileSync(QUALIFICATION_ADMISSION_WORKFLOW, "utf8"),
      );
    }
    const verified = verifyQualificationAdmissionWithCapabilities({
      ...f.selected,
      descriptor: f.descriptor,
      workflowRef: f.selected.transportRef,
      runGh: f.runGh,
      downloadArchive: f.archive,
    });
    expect(verified.receipt).toEqual(f.receipt);
    const { resolve_target } = readWorkflow(".github/workflows/full-release-validation.yml").jobs;
    const step = requiredWorkflowStep(
      resolve_target.steps,
      "Build canonical release candidate request",
    );
    for (const group of ["all", "build-only"]) {
      const packageOnly = evaluateWorkflowExpression(step.env.PACKAGE_ONLY, {
        eventName: "workflow_dispatch",
        repository: f.producer.repository,
        runAttempt: 1,
        inputs: { rerun_group: group },
        steps: {
          publication_dispatch: { outputs: { qualification_admission_json: "{}" } },
          tooling_identity: {
            outputs: { package_only_supported: String(verified.packageOnlySupported) },
          },
        },
      });
      expect(packageOnly).toBe(supported && group === "build-only");
    }
  },
);

it("rejects a Q revision without its ledger", () => {
  expect(() => fixture(false, { missingLedger: true })).toThrow("HTTP 404");
});

const envelope = (inputs = request().inputs) =>
  JSON.parse(expectDefined(inputs.trusted_workflow_json, "trusted workflow envelope"));
const withEnvelope = (trusted: Record<string, unknown>, inputs = request().inputs) => ({
  ...inputs,
  trusted_workflow_json: JSON.stringify(trusted),
});
const withBaselines = (override: Record<string, unknown> | null, inputs = request().inputs) => {
  const trusted = envelope(inputs);
  trusted.laneInputs.qualification_baselines_json =
    override === null
      ? ""
      : JSON.stringify({
          ...JSON.parse(trusted.laneInputs.qualification_baselines_json),
          ...override,
        });
  return withEnvelope(trusted, inputs);
};
type Fixture = ReturnType<typeof fixture>;
const revalidate = (f: Fixture, admission: ReturnType<Fixture["verify"]>, runGh = f.runGh) =>
  revalidateQualificationAdmissionAuthority({ descriptor: f.descriptor, admission, runGh });
const change =
  <K extends "run" | "authority" | "metadata">(target: K, values: Partial<Fixture[K]>) =>
  (f: Fixture) =>
    Object.assign(f[target], values);

it.each([
  [{ mode: "upgrade" }, "requires mode=both"],
  [
    { plugin_prerelease_node_exclude_patterns_json: '["extensions/codex/*.test.ts"]' },
    "cannot exclude Plugin Prerelease Node tests",
  ],
  [
    { release_profile: "stable", skip_package_telegram_e2e: "true" },
    "cannot skip Package Telegram E2E",
  ],
  [{ codex_plugin_spec: "npm:@openclaw/codex@latest" }, "codex_plugin_spec"],
] as const)("rejects narrowed qualification inputs %j", (inputs, error) => {
  expect(() => fixture(false, { inputs })).toThrow(error);
});

it.each([
  ["empty", null],
  [
    "future",
    {
      upgradeBaseline: "openclaw@2027.1.1",
      upgradeSurvivorBaselines: ["openclaw@2026.6.34", "openclaw@2027.1.1"],
    },
  ],
  ["altered-primary", { upgradeBaseline: "openclaw@2026.7.8" }],
] as const)("rejects %s baselines without a registry fallback", (_fault, override) => {
  expect(() => fixture(false, { inputs: withBaselines(override) })).toThrow(
    /baseline|predecessor/i,
  );
});

it("binds baseline support to C source data and rejects later evidence substitution", () => {
  expect(() => fixture(false, { candidateVersion: "2026.7.8" })).toThrow(/predecessor/);
  expect(() => fixture(false, { oldestSupportedBaseline: "2026.6.35" })).toThrow(
    /oldest-supported/,
  );
  const f = fixture();
  expect(f.receipt.baselinePolicy).toMatchObject({
    candidateVersion: "2026.8.1",
    oldestSupportedBaseline: "2026.6.34",
    packageSourceDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    policySourceDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  const substituted = withBaselines(
    {
      upgradeBaseline: "openclaw@2026.7.8",
      upgradeSurvivorBaselines: ["openclaw@2026.6.34", "openclaw@2026.7.8"],
    },
    f.selected.inputs,
  );
  expect(() => f.verify(substituted)).toThrow(/authenticated operator request/);
});
it.each([false, true])("authenticates P without Q main ancestry (protected=%s)", (protectedTag) => {
  const f = fixture(protectedTag);
  expect(f.verify()).toEqual(f.receipt);
  expect(f.calls.some((call) => call.includes("compare/" + candidateSha))).toBe(false);
  expect(
    resolveQualificationAdmissionDescriptor({
      ...f.producer,
      workflowRef: f.producer.workflowHeadBranch,
      runGh: f.runGh,
    }),
  ).toEqual(f.descriptor);
});

it("admits off-main Q while retaining P authority and C package and baseline identity", () => {
  const q = "c".repeat(40);
  const f = fixture(true, { qualificationSha: q, transportRef: "release-ci/cccccccccccc-123" });
  expect(f.verify()).toEqual(f.receipt);
  expect(f.receipt.request).toMatchObject({ candidateSha, qualificationSha: q });
  expect(f.calls).toContain("repos/openclaw/openclaw/contents/package.json?ref=" + candidateSha);
  expect(f.calls).not.toContain("repos/openclaw/openclaw/contents/package.json?ref=" + q);
  expect(f.calls.some((call) => call.includes("compare/" + q))).toBe(false);
  f.authority.tagSha = q;
  expect(() => f.verify()).toThrow(/protected release tooling tag/);
});

it("rejects mismatched Q in the reviewed workflow envelope", () => {
  const selected = request();
  const trusted = envelope(selected.inputs);
  trusted.trustedWorkflow.sha = publisherSha;
  expect(() =>
    buildQualificationAdmissionRequest({ ...selected, inputs: withEnvelope(trusted) }),
  ).toThrow(/envelope.*Q/);
});

it("removes only the self-referential locator and retains unknown semantic fields", () => {
  const original = request().inputs;
  const trusted = envelope(original);
  const withLocator = withEnvelope({ ...trusted, qualificationAdmission: { artifactId: 70 } });
  expect(semanticQualificationInputs(withLocator)).toEqual(original);
  trusted.laneInputs = { extension_test_exclude_patterns_json: '["changed"]' };
  trusted.qualificationAdmission = {};
  expect(semanticQualificationInputs(withEnvelope(trusted, withLocator))).not.toEqual(original);
});

it("accepts admitted empty strings omitted from the child run inputs context", () => {
  const f = fixture();
  const { codex_plugin_spec: _omitted, ...observed } = f.selected.inputs;
  expect(f.verify(observed)).toEqual(f.receipt);
});

it.each([{ reviewed: false }, { transportRef: "release-ci/bbbbbbbbbbbb-123" }])(
  "rejects an unattested or changed qualification tuple: %j",
  (override) => {
    expect(() => buildQualificationAdmissionRequest({ ...request(), ...override })).toThrow(
      /reviewed C\/Q/,
    );
  },
);

it.each([
  ["failed-run", change("run", { conclusion: "failure" })],
  ["wrong-P", change("authority", { ancestry: "behind" })],
  [
    "actions-bot",
    change("run", { actor: { id: 41898282, login: "github-actions[bot]", type: "Bot" } }),
  ],
  ["wrong-upload", change("metadata", { created_at: "2026-09-27T00:00:02Z" })],
  [
    "generic-success",
    (f: Fixture) =>
      f.sources.set(
        publisherSha + ":" + QUALIFICATION_ADMISSION_WORKFLOW,
        "name: Arbitrary success\n",
      ),
  ],
] as const)("rejects %s instead of trusting workflow success", (_failure, mutate) => {
  const f = fixture();
  mutate(f);
  expect(() => f.verify()).toThrow();
});

it("revalidates operator authority after artifact download", () => {
  const f = fixture();
  expect(() =>
    f.verify(f.selected.inputs, () => {
      f.authority.permission = "read";
      return f.archive();
    }),
  ).toThrow(/qualification authority/);
});

it("accepts GitHub's empty step inventory for a successful exact producer job", () => {
  const f = fixture();
  expectDefined(f.jobs.jobs[0], "admission job").steps = [];
  expect(() => f.verify()).not.toThrow();
});

it("accepts an artifact timestamp within the producer job when upload step times cross DST", () => {
  const f = fixture();
  expectDefined(f.jobs.jobs[0], "admission job").completed_at = "2026-09-28T01:00:04Z";
  f.metadata.created_at = "2026-09-28T01:00:02Z";
  expect(() => f.verify()).not.toThrow();
});

it("refuses changed archive bytes and UTF-8 archive adapters", () => {
  const f = fixture();
  expect(() => f.verify(f.selected.inputs, () => Buffer.from("not the exact ZIP"))).toThrow(
    /archive bytes/,
  );
  expect(() => f.verify(f.selected.inputs, () => new Uint8Array(0))).toThrow(/archive bytes/);
});

it.each([false, true])("reads each distinct operator grant once (distinct=%s)", (distinct) => {
  const actor = { id: 91, login: "release-operator", type: "User" };
  const triggering = distinct ? { ...actor, id: 92, login: "release-trigger" } : { ...actor };
  const calls: string[] = [];
  const runGh = (args: string[]) => {
    calls.push(args[1]!);
    return JSON.stringify({
      permission: "write",
      user: args[1]!.includes("release-trigger") ? triggering : actor,
    });
  };
  expect(
    verifyReleaseQualificationOperators("openclaw/openclaw", actor, triggering, runGh),
  ).toEqual({
    operator: { id: actor.id, login: actor.login },
    triggeringOperator: { id: triggering.id, login: triggering.login },
  });
  expect(calls).toHaveLength(distinct ? 2 : 1);
});

it("revalidates current authority without reacquiring immutable evidence (protected)", () => {
  const f = fixture(true);
  const admission = f.verify();
  const acquired = f.calls.length;
  expect(() => revalidate(f, admission)).not.toThrow();
  const rechecks = f.calls.slice(acquired);
  expect(rechecks.some((call) => call.includes("/permission"))).toBe(true);
  expect(rechecks.some((call) => call.includes("actions/artifacts/70"))).toBe(true);
  expect(rechecks.filter((call) => /\/contents\/|\/zip$/.test(call))).toEqual([]);
});

it.each([
  ["triggering-operator", (f: Fixture) => Object.assign(f.run.triggering_actor, { id: 999 })],
  ["protected-P", change("authority", { tagSha: candidateSha })],
  ["original-attempt", change("run", { run_attempt: 2 })],
  ["artifact-expiry", change("metadata", { expires_at: "2000-01-01T00:00:00Z" })],
  ["artifact-digest", change("metadata", { digest: "sha256:" + "f".repeat(64) })],
  [
    "seal-job",
    (f: Fixture) =>
      Object.assign(expectDefined(f.jobs.jobs[0], "seal job"), { conclusion: "failure" }),
  ],
  ["dispatch-title", change("run", { display_title: "different admission request" })],
] as const)("denies revoked %s authority after successful acquisition", (_fault, mutate) => {
  const f = fixture(true);
  const admission = f.verify();
  mutate(f);
  expect(() => revalidate(f, admission)).toThrow();
});

it("rechecks operator grants after publication metadata has been read", () => {
  const f = fixture();
  const admission = f.verify();
  const runGh = (args: string[]) => {
    const value = f.runGh(args);
    if (args.some((arg) => arg.endsWith("actions/artifacts/70"))) {
      f.authority.permission = "read";
    }
    return value;
  };
  expect(() => revalidate(f, admission, runGh)).toThrow(/qualification authority/);
});

it("keeps admission read-only and excludes package preparation", () => {
  const source = readFileSync(".github/workflows/openclaw-release-prepare.yml", "utf8");
  expect(source).toContain("inputs.operation == 'prepare'");
  const admissionJob = source.slice(source.indexOf("  admit_qualification:"));
  expect(admissionJob).toContain("actions: read");
  expect(admissionJob).not.toMatch(/actions: write|secrets:|dispatch-prepare/);
  expect(admissionJob).toContain("retention-days: 90");
});

it.each(["original", "changed", "extra"])(
  "authenticates only receipt-pinned historical exemption failures (%s)",
  (outcome) => {
    const policy = JSON.parse(
      readFileSync("scripts/lib/release-qualification-coverage.json", "utf8"),
    );
    const f = fixture(false, { inputs: { release_profile: "stable" }, policy });
    f.run.status = "in_progress";
    f.run.conclusion = null;
    const targetSha = "d".repeat(40);
    const workflowRef = "release-ci/dddddddddddd-123";
    const workload = {
      name: "Historical performance measurement",
      conclusion: "failure",
      url: "https://github.com/openclaw/openclaw/actions/runs/51/job/1",
    };
    const payload = {
      schema: "openclaw.full-release-child-evidence/v1",
      repository: "openclaw/openclaw",
      role: "productPerformance",
      targetSha,
      workflowSha: targetSha,
      workflowRef,
      runId: "51",
      effectiveRunAttempt: 1,
      sourceParentRunId: "50",
      sourceParentAttempt: 1,
      workloadConclusion: "failure",
      inputs: { publish_reports: "false" },
      jobs: [workload],
    };
    const sha256 = createHash("sha256")
      .update(JSON.stringify(canonicalizeJsonValue(payload)))
      .digest("hex");
    const archive = makeStoredZip({
      "full-release-child-evidence.json": JSON.stringify({ ...payload, sha256 }),
    });
    const evidence = {
      targetSha,
      runId: 51,
      runAttempt: 1,
      workflowRef,
      sourceParentRunId: "50",
      sourceParentAttempt: 1,
      artifactId: 71,
      artifactDigest: "sha256:" + createHash("sha256").update(archive).digest("hex"),
      artifactSizeBytes: archive.length,
      receiptSha256: sha256,
    };
    const key = candidateSha + ":" + QUALIFICATION_WORKFLOW;
    f.sources.set(
      key,
      'env:\n  FULL_RELEASE_QUALIFICATION_EXEMPTION_CONTRACT: "1"\n' + f.sources.get(key),
    );
    f.sources.set(
      candidateSha + ":scripts/lib/release-validation-waivers.json",
      JSON.stringify({
        schema: "openclaw.release-validation-waivers/v1",
        waivers: [
          {
            targetVersion: "2026.8.1",
            childRole: "productPerformance",
            reason: "Reviewed historical receipt; this lane is explicitly not run",
            qualificationExemption: evidence,
          },
        ],
      }),
    );
    const rawJob = (name: string, conclusion: string, html_url: string) => ({
      name,
      conclusion,
      html_url,
      status: "completed",
      run_id: 51,
      run_attempt: 1,
      head_sha: targetSha,
      steps: [],
    });
    const jobs = [
      rawJob(workload.name, outcome === "changed" ? "success" : "failure", workload.url),
      {
        ...rawJob("Seal full release child evidence / Seal child receipt", "success", "sealer"),
        steps: [
          "Checkout trusted child evidence tooling",
          "Seal exact child attempt evidence",
          "Upload sealed child evidence",
        ].map((name) => ({ name, status: "completed", conclusion: "success" })),
      },
    ];
    if (outcome === "extra") {
      jobs.push(rawJob("Unrecorded failed execution", "failure", "extra"));
    }
    const historicalRun = {
      id: 51,
      run_attempt: 1,
      head_sha: targetSha,
      head_branch: workflowRef,
      path: ".github/workflows/openclaw-performance.yml",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "failure",
      repository: { full_name: "openclaw/openclaw" },
      head_repository: { full_name: "openclaw/openclaw" },
    };
    const routes: Record<string, unknown> = {
      "actions/runs/51": historicalRun,
      "actions/artifacts/71": {
        id: 71,
        name: `full-release-child-evidence-${targetSha}-productPerformance-51-1`,
        digest: evidence.artifactDigest,
        size_in_bytes: archive.length,
        expired: false,
        expires_at: "2099-01-01T00:00:00Z",
        workflow_run: { id: 51, head_sha: targetSha },
      },
      "actions/runs/51/attempts/1/jobs?per_page=100": { total_count: jobs.length, jobs },
      "actions/runs/50/attempts/1": {
        ...historicalRun,
        id: 50,
        path: QUALIFICATION_WORKFLOW,
      },
    };
    const produce = () =>
      produceQualificationAdmission({
        request: f.selected,
        producer: f.producer,
        runGh: (args: string[]) => {
          const endpoint = args
            .find((arg) => arg.startsWith("repos/"))
            ?.slice("repos/openclaw/openclaw/".length);
          if (endpoint === "actions/artifacts/71/zip") {
            return archive;
          }
          return endpoint && Object.hasOwn(routes, endpoint)
            ? JSON.stringify(routes[endpoint])
            : f.runGh(args);
        },
      });
    if (outcome === "original") {
      const admitted = produce();
      expect(admitted.coverage.exemptions).toMatchObject([
        { disposition: "waived-not-run", supportingEvidence: evidence },
      ]);
      expect(admitted.coverage.children.some((child) => child.key === "productPerformance")).toBe(
        false,
      );
    } else {
      expect(produce).toThrow("Historical exemption job evidence changed or has another failure");
    }
  },
);
