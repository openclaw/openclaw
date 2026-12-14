import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { canonicalizeJsonValue } from "../../scripts/lib/canonical-json.mjs";
import { semanticQualificationInputs } from "../../scripts/release-qualification-admission.mjs";
import {
  canonicalTestSha256,
  fullReleaseCandidateBindingFixture,
} from "../helpers/full-release-candidate.js";
import {
  createDispatchFixture,
  ghApiEndpoint,
  ghApiMethod,
  isWorkflowDispatch,
  runGit,
  expectDispatchFailure,
} from "./full-release-validation-at-sha.test-support.js";
import { publicationSelectionFixture } from "./full-release-validation-state.test-support.js";

const P = "repos/openclaw/openclaw/actions/workflows/openclaw-release-prepare.yml/dispatches";
const Q = "repos/openclaw/openclaw/actions/workflows/full-release-validation.yml/dispatches";
const frozenBaselines = {
  upgradeBaseline: "openclaw@2026.7.35",
  upgradeSurvivorBaselines: ["openclaw@2026.7.35", "openclaw@2026.7.8", "openclaw@2026.7.9"],
};
const npmVersionsArgs = ["view", "openclaw", "versions", "--json", "--silent", "--prefer-online"];
const promotionPreview =
  "Evidence reuse preview: reuse run 123 (stable-qualified-beta-final-v1), pending authenticated admission";

function dispatchCandidateBinding(id: number, request: Record<string, unknown>) {
  const binding = fullReleaseCandidateBindingFixture(request);
  for (const [offset, artifact] of [
    binding.evidenceArtifact,
    binding.package.artifact,
    binding.prepublishPluginRegistry.artifact,
    binding.sharedImage.artifact,
  ].entries()) {
    artifact.id = String(2000 + id * 10 + offset);
    artifact.expiresAt = "2099-01-01T00:00:00Z";
  }
  const {
    schema: _schema,
    evidenceArtifact: _evidence,
    manifestSha256: _hash,
    ...manifest
  } = binding;
  binding.manifestSha256 = canonicalTestSha256({
    ...manifest,
    schema: "openclaw.full-release-candidate/v2",
  });
  return binding;
}

function dispatches(fixture: ReturnType<typeof createDispatchFixture>) {
  return fixture.readCalls(fixture.ghCallsPath).filter(isWorkflowDispatch).map(ghApiEndpoint);
}

describe("candidate-owned full release dispatch entry point", () => {
  it.each([
    { dryRun: false, preview: "miss" },
    { dryRun: true, preview: "miss" },
    { dryRun: true, preview: "changed baseline" },
    { dryRun: true, preview: "expired image" },
    { dryRun: true, preview: "missing evidence" },
    { dryRun: true, preview: "unavailable" },
    { dryRun: true, preview: "inventory unavailable" },
    { dryRun: true, preview: "changelog-only" },
    { dryRun: true, preview: "stable promotion" },
    { dryRun: false, preview: "exact" },
  ] as const)("selects release reuse ($dryRun, $preview)", ({ dryRun, preview }) => {
    const aggregatePreview = {
      miss: undefined,
      "changed baseline": undefined,
      "expired image": undefined,
      "missing evidence": undefined,
      unavailable: null,
      "inventory unavailable":
        "Evidence reuse preview: start fresh — could not list prior successful validation runs",
      "changelog-only":
        "Evidence reuse preview: reuse run 123 (changelog-only-release-v1), pending authenticated admission",
      "stable promotion": promotionPreview,
      exact:
        "Evidence reuse preview: reuse run 123 (exact-target-full-validation-v1), pending authenticated admission",
    }[preview];
    const publicationSelection = publicationSelectionFixture();
    const priorQ = "b".repeat(40);
    const changedBaseline = ["changed baseline", "expired image", "missing evidence"].includes(
      preview,
    );
    const staleParent = preview === "expired image" || preview === "missing evidence";
    const f = createDispatchFixture({
      candidateOwned: true,
      ghRoute: "path",
      aggregatePreview,
      publicationParents: (targetSha) =>
        [
          59,
          58,
          57,
          56,
          ...(staleParent ? [54] : []),
          ...(preview === "missing evidence" ? [] : [52]),
        ].map((id) => ({
          unavailableCandidateArtifact: id === 54 ? preview : undefined,
          id,
          run_attempt: 3,
          head_sha: priorQ,
          plan: {
            parentRunId: String(id),
            gates: [
              "Prepare release npm artifacts",
              "Qualify release npm artifacts",
              "Prepare exact plugin npm artifacts",
              "Prepare release Docker artifacts",
            ].map((name) => ({
              name,
              result: id === 57 && name.includes("Docker") ? "failure" : "success",
            })),
            sourceAdmission: {
              runId: String(id),
              candidateSha: targetSha,
              repository: "openclaw/openclaw",
              targetContextRef: "release/2026.8.1",
              validationPurpose: "publish",
              qualificationAdmission: {},
              publicationSelection,
            },
            candidate: dispatchCandidateBinding(id, {
              targetSha,
              toolingSha: priorQ,
              releaseProfile: id === 59 ? "full" : "stable",
              packagePublished: id === 58,
              upgradeSurvivorBaseline: changedBaseline
                ? "openclaw@2026.7.9"
                : frozenBaselines.upgradeBaseline,
              upgradeSurvivorBaselines: (changedBaseline
                ? ["openclaw@2026.7.8", "openclaw@2026.7.9"]
                : frozenBaselines.upgradeSurvivorBaselines
              ).join(" "),
            }),
          },
        })),
    });
    const result = f.run([
      ...(dryRun ? ["--dry-run"] : []),
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelection),
      "-f",
      "qualification_baselines_json=" + JSON.stringify(frozenBaselines),
    ]);
    expect(result.status, result.stderr).toBe(0);
    if (preview === "exact") {
      expect(result.stdout).not.toContain("Pinned publication artifacts");
      expect(dispatches(f)).toEqual([P, Q]);
      const envelope = JSON.parse(f.record().admission.request.inputs.trusted_workflow_json);
      expect(envelope.laneInputs).not.toHaveProperty("publication_artifact_source_json");
      return;
    }
    if (staleParent) {
      expect(result.stderr).toContain("Skipping unavailable publication artifact source 54");
      expect(result.stdout).not.toContain("actions/runs/54 (attempt 3)");
    }
    if (preview === "missing evidence") {
      expect(result.stdout).not.toContain("Pinned publication artifacts");
      expect(dispatches(f)).toEqual([]);
      expect(f.refs()).toEqual([]);
      return;
    }
    expect(result.stdout, result.stderr).toContain("actions/runs/52 (attempt 3)");
    expect(result.stderr).toContain("packagePublished differs: retained=true, requested=false");
    expect(result.stderr).not.toContain("Pinned recovery unavailable");
    if (preview === "unavailable") {
      expect(result.stderr).toContain("Evidence reuse preview unavailable: lookup exited 1");
    }
    if (dryRun) {
      expect(result.stdout).toContain("publication artifacts were automatically selected");
      if (aggregatePreview === undefined) {
        expect(f.calls().some((args) => args.includes("status=success"))).toBe(true);
      }
      expect(dispatches(f)).toEqual([]);
      expect(f.refs()).toEqual([]);
      return;
    }
    expect(dispatches(f)).toEqual([P, Q]);
    const envelope = JSON.parse(f.record().admission.request.inputs.trusted_workflow_json);
    expect(JSON.parse(envelope.laneInputs.publication_artifact_source_json)).toEqual({
      runId: "52",
      runAttempt: 3,
    });
  });

  it("keeps stable promotion available when no matching final producer exists", () => {
    const f = createDispatchFixture({ candidateOwned: true, aggregatePreview: promotionPreview });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelectionFixture()),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(promotionPreview);
    expect(result.stdout).not.toContain("Pinned publication artifacts");
    expect(dispatches(f)).toEqual([]);
    expect(f.refs()).toEqual([]);
  });

  it.each([false, true])("keeps ordinary reuse without a pin (opt-out: %s)", (optOut) => {
    const f = createDispatchFixture({ candidateOwned: true });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelectionFixture()),
      ...(optOut ? ["-f", "publication_artifact_source_json="] : []),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "Pinned recovery unavailable: no publication_artifact_source_json",
    );
    expect(result.stdout).toContain(
      "Evidence reuse preview: start fresh — no prior successful validation runs",
    );
    expect(f.calls().some((args) => args.includes("status=success"))).toBe(true);
    expect(
      f
        .calls()
        .some(
          (args) =>
            ghApiEndpoint(args) === Q.replace("/dispatches", "/runs") &&
            args.includes("status=completed"),
        ),
    ).toBe(!optOut);
    expect(dispatches(f)).toEqual([]);
  });

  it.each(["P", "Q", "advancing P"])(
    "requires the declared artifact contract on %s only for pins",
    (reader) => {
      const path =
        reader === "Q"
          ? ".github/workflows/full-release-validation.yml"
          : ".github/workflows/openclaw-release-prepare.yml";
      const oldWorkflow = readFileSync(path, "utf8").replace(
        '  RELEASE_RETAINED_PUBLICATION_ARTIFACTS_CONTRACT: "1"\n',
        "",
      );
      const fixture = createDispatchFixture({
        candidateOwned: true,
        targetSource: reader === "Q" ? { [path]: oldWorkflow } : undefined,
      });
      if (reader !== "Q") {
        writeFileSync(join(fixture.checkout, path), oldWorkflow);
        runGit(fixture.checkout, [
          "commit",
          "-am",
          "fixture: admission before retained artifact contract",
        ]);
        runGit(fixture.checkout, ["push", "origin", "main"]);
      }
      const args = [
        ...(reader === "P"
          ? ["--admission-workflow-sha", runGit(fixture.checkout, ["rev-parse", "HEAD"])]
          : []),
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
      ];
      const rejected = fixture.run([
        ...args,
        "-f",
        'publication_artifact_source_json={"runId":"51","runAttempt":1}',
      ]);
      expectDispatchFailure(
        rejected,
        reader === "advancing P"
          ? "dropped the retained publication artifact contract"
          : "Publication artifact pins require",
      );
      expect(dispatches(fixture)).toEqual([]);
      expect(fixture.refs()).toEqual([]);
      if (reader === "advancing P") {
        return;
      }
      const fresh = fixture.run([...args, "--dry-run"]);
      expect(fresh.status, fresh.stderr).toBe(0);
      expect(fresh.stdout).toContain("Evidence reuse preview: start fresh");
      expect(dispatches(fixture)).toEqual([]);
      expect(
        fixture
          .calls()
          .some(
            (call) =>
              ghApiEndpoint(call) === Q.replace("/dispatches", "/runs") &&
              call.includes("status=completed"),
          ),
      ).toBe(false);
    },
  );

  it("rejects an invalid frozen mock before dispatch unless the local preflight is skipped", () => {
    const f = createDispatchFixture({
      candidateOwned: true,
      targetSource: {
        "mock-target.ts": "export const read = () => 1;\n",
        "mock-target.test.ts": 'vi.mock("./mock-target.js", () => ({ read: vi.fn() }));\n',
      },
    });
    const rejected = f.run();
    expectDispatchFailure(rejected, "First-party mock factories must preserve real exports");
    expect(rejected.stderr).toContain("mock-target.test.ts:1");
    expect(dispatches(f)).toEqual([]);

    const skipped = f.run(["--skip-local-mock-preflight"]);
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stderr).toContain(
      `Skipping local mock-export preflight for ${f.targetSha} (--skip-local-mock-preflight)`,
    );
    expect(dispatches(f)).toEqual([P, Q]);
  });

  it("admits repaired P while retaining existing Q, original artifacts, and baselines", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainBeforeAdmission: 1 });
    const artifacts = { runId: "51", runAttempt: 1 };
    const result = f.run([
      "--workflow-sha",
      f.workflowSha,
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelectionFixture()),
      "-f",
      "qualification_baselines_json=" + JSON.stringify(frozenBaselines),
      "-f",
      "publication_artifact_source_json=" + JSON.stringify(artifacts),
      "-f",
      "reuse_evidence=true",
      "-f",
      "rerun_group=all",
      "-f",
      "fail_fast=false",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
    expect(
      f.calls().some((args) => ghApiEndpoint(args) === Q.replace("/dispatches", "/runs")),
    ).toBe(false);
    const repairedP = runGit(f.origin, ["rev-parse", "refs/heads/main"]);
    expect(result.stderr).not.toContain("Pinned recovery unavailable");
    expect(repairedP).not.toBe(f.workflowSha);
    const retained = f.record();
    expect(retained.admission.workflowSha).toBe(repairedP);
    expect(retained.request.workflowSha).toBe(f.workflowSha);
    expect(retained.request.targetSha).toBe(f.targetSha);
    const envelope = JSON.parse(f.readPayload().body.inputs.trusted_workflow_json!);
    expect(envelope.qualificationAdmission.workflowSha).toBe(repairedP);
    expect(envelope.trustedWorkflow.sha).toBe(f.workflowSha);
    expect(JSON.parse(envelope.laneInputs.qualification_baselines_json)).toEqual(frozenBaselines);
    expect(JSON.parse(envelope.laneInputs.publication_artifact_source_json)).toEqual(artifacts);
  });
  it("admits explicit Q without substituting the frozen candidate", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainAfterAdmission: true });
    const result = f.run([
      "--workflow-sha",
      f.workflowSha,
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
    const retained = f.record();
    const admitted = JSON.parse(readFileSync(f.admissionReceiptPath, "utf8"));
    const sent = f.readPayload().body;
    expect(result.stdout).not.toContain("WARNING: Cross-revision runs");
    expect(retained.request).toMatchObject({
      targetSha: f.targetSha,
      workflowSha: f.workflowSha,
      trustedWorkflowRef: "candidate",
    });
    expect(admitted.request).toMatchObject({
      candidateSha: f.targetSha,
      qualificationSha: f.workflowSha,
      reviewed: true,
    });
    expect(sent.inputs.ref).toBe(f.targetSha);
    expect(sent.inputs.expected_sha).toBe(f.targetSha);
    expect(
      JSON.parse(expectDefined(sent.inputs.trusted_workflow_json, "trusted workflow envelope"))
        .trustedWorkflow.sha,
    ).toBe(f.workflowSha);
    expect(f.readCalls(f.gitCallsPath)).toContainEqual([
      "show",
      `${f.targetSha}:scripts/lib/upgrade-survivor-scenarios.json`,
    ]);
    retained.admission.request.qualificationSha = f.targetSha;
    writeFileSync(f.requestPath(), `${JSON.stringify(retained)}\n`);
    const reopened = f.run(["--reconcile-request", f.requestPath()], true);
    expectDispatchFailure(
      reopened,
      "Qualification request must attest the exact reviewed C/Q tuple and transport",
    );
    expect(dispatches(f)).toEqual([P, Q]);
  });

  it.each([true, false])(
    "requires canonical off-main Q without changing C or P (pushed=%s)",
    (pushed) => {
      const f = createDispatchFixture({ candidateOwned: true });
      runGit(f.checkout, ["checkout", "--detach", f.targetSha]);
      runGit(f.checkout, ["commit", "--allow-empty", "-m", "qualification-only repair"]);
      const qualificationSha = runGit(f.checkout, ["rev-parse", "HEAD"]);
      if (pushed) {
        runGit(f.checkout, [
          "push",
          "origin",
          `${qualificationSha}:refs/heads/qualification-repair`,
        ]);
      }
      const result = f.run(["--workflow-sha", qualificationSha]);
      if (!pushed) {
        expectDispatchFailure(result, "Qualification admission did not succeed");
        expect(dispatches(f)).toEqual([P]);
        return;
      }
      expect(result.status, result.stderr).toBe(0);
      expect(dispatches(f)).toEqual([P, Q]);
      const admitted = JSON.parse(readFileSync(f.admissionReceiptPath, "utf8"));
      expect(admitted.request).toMatchObject({
        candidateSha: f.targetSha,
        qualificationSha,
        transportRef: expect.stringMatching(
          new RegExp(`^release-ci/${qualificationSha.slice(0, 12)}-`),
        ),
      });
      expect(admitted.producer.workflowSha).toBe(f.workflowSha);
      expect(f.readPayload().body.inputs.expected_sha).toBe(f.targetSha);
      expect(runGit(f.origin, ["rev-parse", "refs/heads/main"])).toBe(f.workflowSha);
    },
  );

  it("rejects an incompatible publication selector before qualification or registry work", () => {
    const f = createDispatchFixture({ candidateOwned: true });
    const result = f.run([
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify({
        route: "extended-stable",
        npmDistTag: "extended-stable",
        publishOpenclawNpm: true,
        pluginPublishScope: "all-publishable",
        plugins: [],
      })}`,
    ]);
    expectDispatchFailure(
      result,
      "publication selection does not match the committed release version",
    );
    expect(dispatches(f)).toEqual([]);
    expect(f.readCalls(f.npmCallsPath)).toEqual([]);
    expect(f.readCalls(f.ghCallsPath).filter((args) => ghApiMethod(args) !== "GET")).toEqual([]);
  });

  it("warns about a retired publication line without replacing the publisher approval", () => {
    const f = createDispatchFixture({
      candidateOwned: true,
      includeTargetRef: false,
      targetSource: {
        "package.json": JSON.stringify({
          name: "openclaw",
          version: "2026.6.37",
          dependencies: { "@openclaw/ai": "workspace:*" },
        }),
        "packages/ai/package.json": JSON.stringify({
          name: "@openclaw/ai",
          version: "2026.6.37",
          dependencies: {},
        }),
      },
      releaseNotes: "Maintenance release for the frozen Gateway line.",
    });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify({
        route: "extended-stable",
        npmDistTag: "extended-stable",
        publishOpenclawNpm: true,
        pluginPublishScope: "all-publishable",
        plugins: [],
      })}`,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("protected main 2026.8.1 allows 2026.7.PATCH, not 2026.6.37");
    expect(result.stderr).toContain("Qualification does not authorize publication");
    expect(dispatches(f)).toEqual([]);
  });

  it("rejects an invalid candidate signature before publication dispatch", () => {
    const f = createDispatchFixture({
      candidateOwned: true,
      candidateSignature: "invalid",
    });
    try {
      const result = f.run([
        "--workflow-sha",
        f.targetSha,
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
      ]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("has an invalid commit signature");
      expect(dispatches(f)).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it.each(["main", "protected"])("rejects fresh %s publication before remote mutation", (route) => {
    const f = createDispatchFixture();
    const result = f.run([
      "--workflow-sha",
      f.workflowSha,
      "--trusted-workflow-ref",
      route === "main" ? "main" : f.trustedWorkflowTag,
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
    ]);
    expectDispatchFailure(
      result,
      "Fresh publication qualification must use admitted candidate qualification",
    );
    expect(dispatches(f)).toEqual([]);
    expect(f.readCalls(f.ghCallsPath).filter((args) => ghApiMethod(args) !== "GET")).toEqual([]);
  });

  it("does not admit excluded candidate tests even when the lane input is explicit", () => {
    const f = createDispatchFixture({ candidateOwned: true });
    const result = f.run([
      "-f",
      'extension_test_exclude_patterns_json=["extensions/example/src/example.test.ts"]',
    ]);
    expectDispatchFailure(result, "Qualification admission did not succeed");
    expect(readFileSync(f.admissionReceiptPath + ".failure", "utf8")).toContain(
      "cannot exclude extension tests",
    );
    expect(dispatches(f)).toEqual([P]);
  });
  it("advances main-selected P to a verified descendant before the admission POST", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainBeforeAdmission: 3 });
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
    const advancedP = runGit(f.origin, ["rev-parse", "refs/heads/main"]);
    expect(advancedP).not.toBe(f.workflowSha);
    expect(result.stdout.match(/Admission P advanced with main/gu)).toHaveLength(3);
    expect(result.stdout).not.toContain("WARNING: Cross-revision runs");
    const retained = f.record();
    expect(retained.admission.workflowSha).toBe(advancedP);
    expect(retained.request.workflowSha).toBe(f.targetSha);
    const envelope = JSON.parse(
      expectDefined(f.readPayload().body.inputs.trusted_workflow_json, "dispatched envelope"),
    );
    expect(envelope.qualificationAdmission).toMatchObject({
      workflowSha: advancedP,
      workflowFullRef: "refs/heads/main",
    });
  });

  it("refuses to override an explicitly pinned admission workflow SHA", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainBeforeAdmission: 1 });
    const result = f.run(["--pin-admission-workflow"]);
    expectDispatchFailure(result, "Admission tooling ref moved before dispatch");
    expect(result.stdout).not.toContain("Admission P advanced with main");
    expect(dispatches(f)).toEqual([]);
    expect(f.record().admission.workflowShaPolicy).toBe("pinned");
    const retained = readFileSync(f.requestPath(), "utf8");
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expectDispatchFailure(resumed, "Admission tooling ref moved before dispatch");
    expect(readFileSync(f.requestPath(), "utf8")).toBe(retained);
    expect(dispatches(f)).toEqual([]);
  });

  it("resumes a legacy retained admission record without a workflow SHA policy", () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "admission" });
    expect(f.run().status).toBe(78);
    const legacy = f.record();
    delete legacy.admission.workflowShaPolicy;
    writeFileSync(f.requestPath(), `${JSON.stringify(legacy)}\n`);

    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
  });

  it("refuses main that keeps moving past the admission advance bound", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainBeforeAdmission: 4 });
    const result = f.run();
    expectDispatchFailure(result, "Admission tooling ref moved before dispatch");
    expect(dispatches(f)).toEqual([]);
  });

  it("keeps divergent C=Q frozen while independent P admits and main advances", () => {
    const f = createDispatchFixture({ candidateOwned: true, advanceMainAfterAdmission: true });
    expect(f.targetSha).not.toBe(f.workflowSha);
    expect(() =>
      runGit(f.checkout, ["merge-base", "--is-ancestor", f.targetSha, "origin/main"]),
    ).toThrow();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
    const retained = f.record();
    const admitted = JSON.parse(readFileSync(f.admissionReceiptPath, "utf8"));
    const sent = f.readPayload().body;
    const envelope = JSON.parse(
      expectDefined(sent.inputs.trusted_workflow_json, "dispatched envelope"),
    );
    expect(sent.ref).toBe(retained.request.workflowRef);
    expect(retained.request.workflowSha).toBe(f.targetSha);
    expect(retained.request.targetSha).toBe(f.targetSha);
    expect(retained.admission.workflowSha).toBe(f.workflowSha);
    expect(envelope.trustedWorkflow).toEqual({
      ref: sent.ref,
      fullRef: "refs/heads/" + sent.ref,
      sha: f.targetSha,
    });
    expect(envelope.qualificationAdmission).toMatchObject({
      runId: 321,
      runAttempt: 1,
      workflowSha: f.workflowSha,
      workflowFullRef: "refs/heads/main",
      artifactId: 9002,
    });
    expect(admitted.request.inputs).toEqual(semanticQualificationInputs(sent.inputs));
    expect(JSON.parse(envelope.laneInputs.qualification_baselines_json)).toEqual(frozenBaselines);
    expect(admitted.baselinePolicy).toMatchObject({
      candidateVersion: "2026.8.1",
      oldestSupportedBaseline: null,
    });
    expect(f.readCalls(f.npmCallsPath)).toEqual([npmVersionsArgs]);
    expect(admitted.coverage.profile).toBe("stable");
    expect(result.stderr).not.toContain("packages/ai/package.json");
    expect(admitted.request).toMatchObject({
      candidateSha: f.targetSha,
      qualificationSha: f.targetSha,
      transportRef: sent.ref,
      reviewed: true,
    });
    expect(runGit(f.origin, ["rev-parse", "refs/heads/main"])).not.toBe(f.workflowSha);
    expect(() =>
      runGit(f.origin, ["merge-base", "--is-ancestor", f.targetSha, "refs/heads/main"]),
    ).toThrow();
    const reads = f
      .readCalls(f.ghCallsPath)
      .filter((call) => ghApiMethod(call) === "GET")
      .map(ghApiEndpoint);
    expect(
      reads.some((endpoint) =>
        endpoint.includes(
          "/contents/.github/workflows/openclaw-release-prepare.yml?ref=" + f.workflowSha,
        ),
      ),
    ).toBe(true);
    expect(reads.some((endpoint) => endpoint.endsWith("/actions/artifacts/9002/zip"))).toBe(true);
    expect(reads.some((endpoint) => endpoint.includes("/actions/runs/321/attempts/1/jobs"))).toBe(
      true,
    );
    expect(reads.some((endpoint) => endpoint.includes("/compare/" + f.targetSha))).toBe(false);
    expect(readFileSync(f.pathGhCallsPath, "utf8")).toBe("");
    expect(readFileSync(f.fetchCallsPath, "utf8")).toBe("");
  });

  it("admits the explicit original baseline tuple and retains it after npm advances", () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "admission" });
    const selected = {
      upgradeBaseline: "openclaw@2026.7.9",
      upgradeSurvivorBaselines: ["openclaw@2026.6.34", "openclaw@2026.7.8", "openclaw@2026.7.9"],
    };
    const result = f.run(["-f", "qualification_baselines_json=" + JSON.stringify(selected)]);
    expect(result.status, result.stderr).toBe(78);
    const admitted = JSON.parse(readFileSync(f.admissionReceiptPath, "utf8"));
    expect(
      JSON.parse(
        JSON.parse(admitted.request.inputs.trusted_workflow_json).laneInputs
          .qualification_baselines_json,
      ),
    ).toEqual(selected);
    writeFileSync(f.publishedVersionsPath, JSON.stringify(["2027.1.1"]));
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    const envelope = JSON.parse(f.readPayload().body.inputs.trusted_workflow_json!);
    expect(JSON.parse(envelope.laneInputs.qualification_baselines_json)).toEqual(selected);
    expect(dispatches(f)).toEqual([P, Q]);
    expect(f.readCalls(f.npmCallsPath)).toEqual([npmVersionsArgs]);
  });

  it.each([
    { upgradeBaseline: "openclaw@2026.7.7", upgradeSurvivorBaselines: ["openclaw@2026.7.7"] },
    { upgradeBaseline: "openclaw@2026.9.6", upgradeSurvivorBaselines: ["openclaw@2026.9.6"] },
    { upgradeBaseline: "openclaw@latest", upgradeSurvivorBaselines: ["openclaw@latest"] },
  ])("rejects an unpublished, future or nonexact baseline before admission: %j", (selected) => {
    const f = createDispatchFixture({ candidateOwned: true });
    expect(f.run(["-f", "qualification_baselines_json=" + JSON.stringify(selected)]).status).toBe(
      1,
    );
    expect(dispatches(f)).toEqual([]);
  });

  it("waits for the candidate witness without redispatch or baseline resolution", () => {
    const queued = { conclusion: null, status: "queued" };
    const f = createDispatchFixture({
      candidateOwned: true,
      dispatchReturnsRunUrl: false,
      parentRunStates: [
        ...Array.from({ length: 6 }, () => queued),
        { conclusion: "success", status: "completed" },
      ],
      witnessMissingReads: 6,
    });
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("dispatch=pending-witness: run 123 (queued)");
    expect(f.readWaits()).toEqual([30_000, 60_000, 120_000, 120_000, 120_000, 120_000]);
    expect(dispatches(f)).toEqual([P, Q]);
    expect(f.readCalls(f.npmCallsPath)).toEqual([npmVersionsArgs]);
    expect(f.record()).toMatchObject({
      phase: "observed",
      request: { targetSha: f.targetSha, workflowSha: f.targetSha },
      run: { id: 123, attempt: 1 },
    });
  });

  it.each(["admission", "qualification"] as const)(
    "reconciles an accepted uncertain %s response without another POST",
    (stage) => {
      const f = createDispatchFixture({
        candidateOwned: true,
        admissionAcceptedFailure: stage === "admission",
        acceptedDispatchFailure: stage === "qualification",
      });
      const result = f.run();
      expect(result.status, result.stderr).toBe(0);
      expect(dispatches(f)).toEqual([P, Q]);
      const before = readFileSync(f.requestPath(), "utf8");
      const reopened = f.run(["--reconcile-request", f.requestPath()], true);
      expect(reopened.status, reopened.stderr).toBe(0);
      expect(dispatches(f)).toEqual([P, Q]);
      expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
    },
  );

  it("resumes the retained pre-Q request after a crash following accepted P", () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "admission" });
    expect(f.run().status).toBe(78);
    expect(dispatches(f)).toEqual([P]);
    const pending = f.record();
    expect(f.readCalls(f.npmCallsPath)).toEqual([npmVersionsArgs]);
    writeFileSync(f.publishedVersionsPath, JSON.stringify(["2027.1.1"]));
    expect(pending).toMatchObject({
      phase: "prepared",
      refs: { workflow: "intended" },
      admission: { phase: "attempted" },
    });
    const before = readFileSync(f.requestPath(), "utf8");
    const reconcile = f.run(["--reconcile-request", f.requestPath()], true);
    expect(reconcile.status, reconcile.stderr).toBe(0);
    expect(reconcile.stdout).toContain("Qualification has not dispatched");
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
    expect(dispatches(f)).toEqual([P]);
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
    expect(f.record().request.id).toBe(pending.request.id);
    expect(f.record().request.workflowRef).toBe(pending.request.workflowRef);
    expect(
      JSON.parse(
        JSON.parse(f.record().request.inputs.trusted_workflow_json).laneInputs
          .qualification_baselines_json,
      ),
    ).toEqual(frozenBaselines);
    expect(f.readCalls(f.npmCallsPath)).toEqual([npmVersionsArgs]);
    const again = f.run(["--resume-request", f.requestPath()], true);
    expect(again.status, again.stderr).toBe(0);
    expect(dispatches(f)).toEqual([P, Q]);
  });

  it("rejects an incompatible retained publication before resuming qualification", async () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "admission" });
    expect(f.run().status).toBe(78);
    const pending = f.record();
    // Recreate the internally consistent pre-Q intent accepted by the old CLI.
    const envelope = JSON.parse(pending.request.inputs.trusted_workflow_json);
    envelope.validationPurpose = "publish";
    envelope.publicationSelection = {
      ...publicationSelectionFixture(),
      route: "extended-stable",
      npmDistTag: "extended-stable",
    };
    const packed = JSON.stringify(envelope);
    pending.request.inputs.trusted_workflow_json = packed;
    pending.request.wireInputs.trusted_workflow_json = packed;
    pending.admission.request.inputs = semanticQualificationInputs(pending.request.wireInputs);
    const receipt = JSON.parse(readFileSync(f.admissionReceiptPath, "utf8"));
    receipt.request = pending.admission.request;
    receipt.inputsDigest = `sha256:${createHash("sha256")
      .update(JSON.stringify(canonicalizeJsonValue(receipt.request.inputs)))
      .digest("hex")}`;
    const zip = new JSZip();
    zip.file("qualification-admission.json", JSON.stringify(receipt));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    const metadataPath = `${f.admissionReceiptPath}.artifact.json`;
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    metadata.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    metadata.size_in_bytes = bytes.length;
    writeFileSync(`${f.admissionReceiptPath}.zip`, bytes);
    writeFileSync(metadataPath, JSON.stringify(metadata));
    const before = `${JSON.stringify(pending)}\n`;
    writeFileSync(f.requestPath(), before);
    const start = f.calls().length;
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expectDispatchFailure(
      resumed,
      "publication selection does not match the committed release version",
    );
    expect(dispatches(f)).toEqual([P]);
    expect(
      f
        .calls()
        .slice(start)
        .filter((args) => ghApiMethod(args) !== "GET"),
    ).toEqual([]);
    expect(f.refs()).toEqual([]);
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
  });

  it("resumes an accepted ref creation after its verification read failed", () => {
    const f = createDispatchFixture({ candidateOwned: true, qualificationRefReadFailure: true });
    expectDispatchFailure(f.run(), "gh: Bad credentials (HTTP 401)");
    const pending = f.record();
    expect(pending).toMatchObject({ phase: "prepared", refs: { workflow: "uncertain" } });
    expect(f.refs()).toEqual([`refs/heads/${pending.request.workflowRef}`]);
    expect(dispatches(f)).toEqual([P]);
    const before = readFileSync(f.requestPath(), "utf8");
    const reconcileStart = f.calls().length;
    const gitStart = f.gitCalls().length;
    const reconcile = f.run(["--reconcile-request", f.requestPath()], true);
    expect(reconcile.status, reconcile.stderr).toBe(0);
    expect(
      f
        .calls()
        .slice(reconcileStart)
        .every((args) => ghApiMethod(args) === "GET"),
    ).toBe(true);
    expect(
      f
        .gitCalls()
        .slice(gitStart)
        .some((args) => args.includes("fetch")),
    ).toBe(false);
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
    const start = f.calls().length;
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(reconcile.stdout).toContain("resume will reuse it without another ref POST");
    expect(dispatches(f)).toEqual([P, Q]);
    expect(f.record()).toMatchObject({
      phase: "observed",
      request: pending.request,
      admission: pending.admission,
      run: { id: 123, attempt: 1 },
    });
    const observedBytes = readFileSync(f.requestPath(), "utf8");
    const observedRefs = f.refs();
    const secondStart = f.calls().length;
    const second = f.run(["--resume-request", f.requestPath()], true);
    expect(second.status, second.stderr).toBe(0);
    expect(
      f
        .calls()
        .slice(secondStart)
        .every((args) => ghApiMethod(args) === "GET"),
    ).toBe(true);
    expect(readFileSync(f.requestPath(), "utf8")).toBe(observedBytes);
    expect(f.refs()).toEqual(observedRefs);
    const calls = f.calls();
    expect(
      calls.filter(
        (args) => ghApiMethod(args) === "POST" && ghApiEndpoint(args).endsWith("/git/refs"),
      ),
    ).toHaveLength(1);
    const resumedCalls = calls.slice(start);
    const post = resumedCalls.findIndex(isWorkflowDispatch);
    expect(ghApiEndpoint(resumedCalls[post - 1]!)).toBe(
      `repos/openclaw/openclaw/git/ref/heads/${pending.request.workflowRef}`,
    );
  });

  it.each([
    "missing",
    "moved",
    "existing run",
    "ambiguous runs",
    "incomplete inventory",
    "revoked operator",
    "revoked signer",
  ])("refuses prepared transport recovery with %s", (failure) => {
    const f = createDispatchFixture({
      candidateOwned: true,
      qualificationRefReadFailure: true,
      candidateAuthorityActor: "candidate-signer",
      duplicateOnSecondPage: ["ambiguous runs", "incomplete inventory"].includes(failure),
      incompletePagination: failure === "incomplete inventory",
      admissionRevokedActor: failure === "revoked operator",
      candidateAuthorityRevoked: failure === "revoked signer",
    });
    const publication = [
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
    ];
    expectDispatchFailure(f.run(publication), "gh: Bad credentials (HTTP 401)");
    const pending = f.record();
    const ref = `refs/heads/${pending.request.workflowRef}`;
    if (failure === "missing") {
      runGit(f.origin, ["update-ref", "-d", ref]);
    }
    if (failure === "moved") {
      runGit(f.origin, ["update-ref", ref, f.workflowSha]);
    }
    if (["existing run", "ambiguous runs", "incomplete inventory"].includes(failure)) {
      writeFileSync(
        f.acceptedRunPath,
        JSON.stringify({
          ref: pending.request.workflowRef,
          inputs: pending.request.wireInputs,
        }),
      );
    }
    const before = readFileSync(f.requestPath(), "utf8");
    const refsBefore = runGit(f.origin, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    // Revoke during the resume inventory, after its initial authority checks.
    if (!failure.startsWith("revoked")) {
      const reconcile = f.run(["--reconcile-request", f.requestPath()], true);
      expect(reconcile.status).toBe(1);
      expect(reconcile.stdout).not.toContain("Continue the same retained request");
    }
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status).toBe(1);
    expect(resumed.stderr).not.toContain("unexpected gh call");
    if (failure === "missing") {
      expect(resumed.stderr).toContain("unknown revision");
    }
    if (failure === "moved") {
      expect(resumed.stderr).toContain("transport ref moved");
    }
    if (["existing run", "ambiguous runs"].includes(failure)) {
      expect(resumed.stderr).toContain("already has workflow runs");
    }
    if (failure === "incomplete inventory") {
      expect(resumed.stderr).toContain("inventory omitted its next page");
    }
    if (failure === "revoked operator") {
      expect(resumed.stderr).toContain("no longer has repository qualification authority");
    }
    if (failure === "revoked signer") {
      expect(resumed.stderr).toContain("lacks maintain/admin access");
    }
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
    expect(runGit(f.origin, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
      refsBefore,
    );
    expect(dispatches(f)).toEqual([P]);
    expect(
      f
        .calls()
        .filter(
          (args) => ghApiMethod(args) === "POST" && ghApiEndpoint(args).endsWith("/git/refs"),
        ),
    ).toHaveLength(1);
  });

  it("refuses publication resume when the retained candidate actor lost authority", () => {
    const f = createDispatchFixture({
      candidateOwned: true,
      candidateAuthorityActor: "candidate-signer",
      candidateAuthorityRevoked: true,
      stopAfterAccepted: "admission",
    });
    try {
      const prepared = f.run([
        "--workflow-sha",
        f.targetSha,
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
      ]);
      expect(prepared.status, prepared.stderr).toBe(78);
      expect(dispatches(f)).toEqual([P]);

      const resumed = f.run(["--resume-request", f.requestPath()], true);
      expect(resumed.status).toBe(1);
      expect(resumed.stderr).toContain(
        "Release candidate actor candidate-signer lacks maintain/admin access",
      );
      expect(dispatches(f)).toEqual([P]);
      expect(f.record().refs).toEqual({ workflow: "intended" });
      expect(f.refs()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it.each([
    {
      name: "release branch moved off the candidate",
      releaseRef: "release/2026.8.1",
      moveContext: (fixture: ReturnType<typeof createDispatchFixture>, releaseRef: string) => {
        runGit(fixture.origin, ["update-ref", `refs/heads/${releaseRef}`, fixture.workflowSha]);
      },
      error: "is not reachable from release branch",
    },
    {
      name: "release tag reassigned",
      releaseRef: "v2026.8.1",
      prepareContext: (fixture: ReturnType<typeof createDispatchFixture>, releaseRef: string) => {
        runGit(fixture.origin, ["update-ref", `refs/tags/${releaseRef}`, fixture.targetSha]);
      },
      moveContext: (fixture: ReturnType<typeof createDispatchFixture>, releaseRef: string) => {
        runGit(fixture.origin, ["update-ref", `refs/tags/${releaseRef}`, fixture.workflowSha]);
      },
      error: "does not resolve to",
    },
  ])("refuses resume when the $name", ({ releaseRef, prepareContext, moveContext, error }) => {
    const f = createDispatchFixture({
      candidateOwned: true,
      includeTargetRef: false,
      stopAfterAccepted: "admission",
    });
    try {
      prepareContext?.(f, releaseRef);
      expect(f.run(["--target-ref", releaseRef]).status).toBe(78);
      expect(dispatches(f)).toEqual([P]);
      expect(f.record().request.targetContextRef).toBe(releaseRef);
      moveContext(f, releaseRef);

      const resumed = f.run(["--resume-request", f.requestPath()], true);
      expect(resumed.status, resumed.stderr).toBe(1);
      expect(resumed.stderr).toContain(error);
      expect(dispatches(f)).toEqual([P]);
      expect(f.refs()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("resumes when the retained release branch advances to a remote-only descendant", () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "admission" });
    try {
      expect(f.run().status).toBe(78);
      expect(dispatches(f)).toEqual([P]);
      const descendant = runGit(f.origin, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit-tree",
        `${f.targetSha}^{tree}`,
        "-p",
        f.targetSha,
        "-m",
        "advance release branch",
      ]);
      runGit(f.origin, ["update-ref", `refs/heads/${f.releaseRef}`, descendant]);
      expect(() => runGit(f.checkout, ["cat-file", "-e", `${descendant}^{commit}`])).toThrow();

      const resumed = f.run(["--resume-request", f.requestPath()], true);
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(dispatches(f)).toEqual([P, Q]);
      expect(f.gitCalls()).toContainEqual([
        "fetch",
        "--no-tags",
        "origin",
        `refs/heads/${f.releaseRef}`,
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("does not reinterpret an accepted uncertain Q as resumable pre-Q work", () => {
    const f = createDispatchFixture({ candidateOwned: true, stopAfterAccepted: "qualification" });
    expect(f.run().status).toBe(78);
    expect(f.record().phase).toBe("attempted");
    expect(dispatches(f)).toEqual([P, Q]);
    const before = readFileSync(f.requestPath(), "utf8");
    const resumed = f.run(["--resume-request", f.requestPath()], true);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain("dispatch=observed");
    expect(dispatches(f)).toEqual([P, Q]);
    expect(readFileSync(f.requestPath(), "utf8")).toBe(before);
  });

  it.each([
    {
      name: "moved P transport",
      options: { admissionMovedRef: true },
      expected: [],
      error: "Admission tooling ref moved before dispatch",
    },
    {
      name: "wrong P run SHA",
      options: { admissionWrongRunSha: true },
      expected: [P],
      error: "Admission workflow identity changed",
    },
    {
      name: "revoked operator",
      options: { admissionRevokedActor: true },
      expected: [P],
      error: "Qualification operator no longer has repository qualification authority",
    },
    {
      name: "failed exact upload",
      options: { admissionFailedUpload: true },
      expected: [P],
      error: "Actions artifact producer step did not complete successfully",
    },
    {
      name: "moved Q transport",
      options: { qualificationMovedRef: true },
      expected: [P],
      error: "Candidate qualification transport ref moved before dispatch",
    },
  ])(
    "refuses $name without substituting tooling or dispatching Q",
    ({ options, expected, error }) => {
      const f = createDispatchFixture({ candidateOwned: true, ...options });
      const result = f.run();
      expectDispatchFailure(result, error);
      expect(result.stderr).not.toContain("unexpected gh call");
      expect(dispatches(f)).toEqual(expected);
      expect(f.record().request.workflowSha).toBe(f.targetSha);
      expect(f.record().request.targetSha).toBe(f.targetSha);
    },
  );
  it("rejects supporting Q with old admission tooling before creating a ref or dispatching", () => {
    const fixture = createDispatchFixture({ candidateOwned: true });
    const path = ".github/workflows/openclaw-release-prepare.yml";
    const original = readFileSync(join(fixture.checkout, path), "utf8");
    writeFileSync(
      join(fixture.checkout, path),
      original.replace('  RELEASE_PREFLIGHT_FIRST_CONTRACT: "1"\n', ""),
    );
    runGit(fixture.checkout, ["commit", "-am", "fixture: older admission contract"]);
    const admissionSha = runGit(fixture.checkout, ["rev-parse", "HEAD"]);
    runGit(fixture.checkout, ["push", "origin", "main"]);
    const result = fixture.run([
      "--admission-workflow-sha",
      admissionSha,
      "-f",
      "preflight_first=true",
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
    ]);
    expectDispatchFailure(result, `Admission SHA ${admissionSha} does not support preflight_first`);
    expect(fixture.refs()).toEqual([]);
    expect(dispatches(fixture)).toEqual([]);
  });
  it("retains publication and lane inputs in the envelope and reopens the same request read-only", () => {
    const fixture = createDispatchFixture({ candidateOwned: true });
    const excluded: string[] = [];
    const excludedJson = JSON.stringify(excluded, null, 1);
    const selection = JSON.stringify(publicationSelectionFixture(), null, 1);
    const result = fixture.run([
      "--workflow-sha",
      fixture.targetSha,
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${selection}`,
      "-f",
      "preflight_first=true",
      "-f",
      `extension_test_exclude_patterns_json=${excludedJson}`,
    ]);
    expect(result.status, result.stderr).toBe(0);
    const record = JSON.parse(readFileSync(fixture.requestPath(), "utf8"));
    const wire = record.request.wireInputs.trusted_workflow_json;
    expect(JSON.parse(wire)).toEqual({
      trustedWorkflow: {
        ref: record.request.workflowRef,
        fullRef: "refs/heads/" + record.request.workflowRef,
        sha: fixture.targetSha,
      },
      qualificationAdmission: record.admission.descriptor,
      validationPurpose: "publish",
      publicationSelection: JSON.parse(selection),
      laneInputs: {
        extension_test_exclude_patterns_json: JSON.stringify(excluded),
        qualification_baselines_json: JSON.stringify(frozenBaselines),
        preflight_first: "true",
      },
    });
    expect(record.request.inputs.trusted_workflow_json).toBe(wire);
    expect(fixture.readPayload().body.inputs.trusted_workflow_json).toBe(wire);
    expect(record.request.inputs).not.toHaveProperty("validation_purpose");
    expect(record.request.wireInputs).not.toHaveProperty("publication_selection_json");
    expect(record.request.wireInputs).not.toHaveProperty("extension_test_exclude_patterns_json");
    expect(record.request.wireInputs).not.toHaveProperty("preflight_first");
    expect(record.request.wireInputs).not.toHaveProperty("known_flaky_jobs_json");
    expect(Object.keys(fixture.readPayload().body.inputs)).toHaveLength(25);
    const before = readFileSync(fixture.requestPath());
    const callsBefore = fixture.readCalls(fixture.ghCallsPath).length;
    const reopened = fixture.run(
      [
        "--request-file",
        fixture.requestPath(),
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify(JSON.parse(selection))}`,
        "-f",
        `extension_test_exclude_patterns_json=${excludedJson}`,
      ],
      true,
    );
    expect(reopened.status, reopened.stderr).toBe(0);
    expect(readFileSync(fixture.requestPath())).toEqual(before);
    expectDispatchFailure(
      fixture.run(["--request-file", fixture.requestPath(), "-f", "preflight_first=false"], true),
      "conflict with the retained request",
    );
    const changedExclusion = fixture.run(
      [
        "--request-file",
        fixture.requestPath(),
        "-f",
        'extension_test_exclude_patterns_json=["extensions/example/src/example.test.ts"]',
      ],
      true,
    );
    expectDispatchFailure(changedExclusion, "conflict with the retained request");
    expect(readFileSync(fixture.requestPath())).toEqual(before);
    expect(
      fixture
        .readCalls(fixture.ghCallsPath)
        .slice(callsBefore)
        .filter((args) => ghApiMethod(args) !== "GET"),
    ).toEqual([]);
    const mismatch = fixture.run(
      ["--request-file", fixture.requestPath(), "-f", "validation_purpose=main-qualification"],
      true,
    );
    expectDispatchFailure(mismatch, "conflict with the retained request");
    expect(readFileSync(fixture.requestPath())).toEqual(before);
  });

  it.each([
    { version: "2026.8.1", route: "normal", npmDistTag: "latest" },
    { version: "2026.8.1-beta.2", route: "normal", npmDistTag: "beta" },
    { version: "2026.6.37", route: "extended-stable", npmDistTag: "extended-stable" },
  ])(
    "refuses a stale $version audit before dispatch and accepts an audit-only refresh",
    ({ version, route, npmDistTag }) => {
      const releaseRef =
        route === "extended-stable" ? "extended-stable/2026.6.33" : "release/2026.8.1";
      const fixture = createDispatchFixture({
        candidateOwned: true,
        releaseRef,
        targetSource: {
          "package.json": JSON.stringify({
            name: "openclaw",
            version,
            dependencies: { "@openclaw/ai": "workspace:*" },
          }),
          "packages/ai/package.json": JSON.stringify({
            name: "@openclaw/ai",
            version,
            dependencies: {},
          }),
        },
      });
      try {
        const args = [
          "--dry-run",
          "-f",
          "validation_purpose=publish",
          "-f",
          "publication_selection_json=" +
            JSON.stringify({
              ...publicationSelectionFixture(),
              route,
              npmDistTag,
            }),
        ];
        runGit(fixture.checkout, ["checkout", "release/2026.8.1"]);
        writeFileSync(join(fixture.checkout, "target.txt"), "late product change\n");
        runGit(fixture.checkout, ["commit", "-am", "fix: late product change"]);
        const changed = runGit(fixture.checkout, ["rev-parse", "HEAD"]);
        runGit(fixture.checkout, ["push", "origin", "HEAD:refs/heads/" + releaseRef]);
        const select = (sha: string) => fixture.run([...args, "--sha", sha]);
        expectDispatchFailure(select(changed), "fix: late product change");
        expect(dispatches(fixture)).toEqual([]);

        const changelog = join(fixture.checkout, "CHANGELOG.md");
        const original = readFileSync(changelog, "utf8");
        writeFileSync(changelog, original.replace(/(?<=\.\.)[a-f0-9]{40}(?= history:)/u, changed));
        runGit(fixture.checkout, ["commit", "-am", "docs: audit final release source"]);
        const refreshed = runGit(fixture.checkout, ["rev-parse", "HEAD"]);
        runGit(fixture.checkout, ["push", "origin", "HEAD:refs/heads/" + releaseRef]);
        const accepted = select(refreshed);
        expect(accepted.status, accepted.stderr).toBe(0);
        expect(accepted.stdout).toContain("candidate gates");
        expect(dispatches(fixture)).toEqual([]);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("refuses publish qualification when a squash left the contribution record target unreachable", () => {
    const fixture = createDispatchFixture({
      candidateOwned: true,
      unreachableContributionRecord: true,
    });
    try {
      const result = fixture.run([
        "--workflow-sha",
        fixture.targetSha,
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify({
          route: "normal",
          npmDistTag: "beta",
          publishOpenclawNpm: true,
          pluginPublishScope: "all-publishable",
          plugins: [],
        })}`,
      ]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `Candidate ${fixture.targetSha} would fail the pnpm release:candidate changelog gates for v2026.8.1`,
      );
      expect(result.stderr).toMatch(
        new RegExp(
          `contribution record target [0-9a-f]{40} is not reachable from release tag ${fixture.targetSha}`,
          "u",
        ),
      );
      expect(
        fixture.readCalls(fixture.ghCallsPath).filter((args) => ghApiMethod(args) !== "GET"),
      ).toEqual([]);
      expect(dispatches(fixture)).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    { shape: "a string", latest: "2026.8.1" },
    { shape: "a singleton string array", latest: ["2026.8.1"] },
  ])("accepts npm latest as $shape before admission", ({ latest }) => {
    const f = createDispatchFixture({ candidateOwned: true, npmLatest: latest });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelectionFixture()),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("candidate gates");
    expect(dispatches(f)).toEqual([]);
  });

  it.each([
    { shape: "an empty array", latest: [] },
    { shape: "a multi-version array", latest: ["2026.8.1", "2026.8.2"] },
    { shape: "a non-string singleton", latest: [123] },
  ])("rejects npm latest as $shape before admission", ({ latest }) => {
    const f = createDispatchFixture({ candidateOwned: true, npmLatest: latest });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      "publication_selection_json=" + JSON.stringify(publicationSelectionFixture()),
    ]);
    expectDispatchFailure(
      result,
      "npm latest must return a version string or a single-element string array",
    );
    expect(dispatches(f)).toEqual([]);
  });

  it("rejects a stable notes baseline older than npm latest before admission", () => {
    const f = createDispatchFixture({
      candidateOwned: true,
      npmLatest: "2026.7.10",
      notesBaseline: "v2026.7.9",
    });
    const result = f.run([
      "--dry-run",
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
    ]);
    expectDispatchFailure(result, "The contribution record does not name v2026.7.10");
    expect(dispatches(f)).toEqual([]);
  });

  it("refuses publish qualification when the candidate changelog thanks a bot", () => {
    const fixture = createDispatchFixture({
      candidateOwned: true,
      releaseNotes: "- Fixes: keep replies threaded. Thanks @steipete and @codex.",
    });
    try {
      const result = fixture.run([
        "--workflow-sha",
        fixture.targetSha,
        "-f",
        "validation_purpose=publish",
        "-f",
        `publication_selection_json=${JSON.stringify(publicationSelectionFixture())}`,
      ]);
      expectDispatchFailure(
        result,
        "Forbidden changelog thanks attribution (pnpm check:changelog-attributions): CHANGELOG.md:3 uses Thanks @codex. Use verified human GitHub credits",
      );
      expect(
        fixture.readCalls(fixture.ghCallsPath).filter((args) => ghApiMethod(args) !== "GET"),
      ).toEqual([]);
      expect(dispatches(fixture)).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it("reopens the original selected-plugin spelling after dispatch canonicalizes order and duplicates", () => {
    const fixture = createDispatchFixture({ candidateOwned: true });
    const original = JSON.stringify({
      route: "normal",
      npmDistTag: "latest",
      publishOpenclawNpm: false,
      pluginPublishScope: "selected",
      plugins: ["@openclaw/z", "@openclaw/a", "@openclaw/z"],
    });
    const request = [
      "--request-file",
      join(fixture.checkout, "request.json"),
      "-f",
      "validation_purpose=publish",
      "-f",
      `publication_selection_json=${original}`,
    ];
    const first = fixture.run(["--workflow-sha", fixture.targetSha, ...request]);
    expect(first.status, first.stderr).toBe(0);
    const path = join(fixture.checkout, "request.json");
    const before = readFileSync(path);
    const record = JSON.parse(before.toString());
    expect(
      JSON.parse(record.request.wireInputs.trusted_workflow_json).publicationSelection.plugins,
    ).toEqual(["@openclaw/a", "@openclaw/z"]);
    const callsBefore = fixture.readCalls(fixture.ghCallsPath).length;
    const reopened = fixture.run(request, true);
    expect(reopened.status, reopened.stderr).toBe(0);
    expect(readFileSync(path)).toEqual(before);
    expect(
      fixture
        .readCalls(fixture.ghCallsPath)
        .slice(callsBefore)
        .every((args) => ghApiMethod(args) === "GET"),
    ).toBe(true);
  });
});
