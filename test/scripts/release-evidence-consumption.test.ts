import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authenticateReceiptRecovery,
  verifyOriginalReceiptQualification,
} from "../../scripts/full-release-receipt-recovery.mjs";
import { evaluateReleasePublishGates } from "../../scripts/lib/release-publish-gates.mts";
import * as preflightTransport from "../../scripts/lib/release-publish-preflight-evidence.mts";
import { validateReleaseRunEvidence } from "../../scripts/release-ci-summary.mjs";
import { runReleasePublishPreflight } from "../../scripts/release-publish-preflight.mts";
import { renderGithubReleaseNotes } from "../../scripts/render-github-release-notes.mts";
import { authenticateFullReleaseValidationEvidence } from "../../scripts/validate-full-release-validation-evidence.mjs";
import { candidatePublicationFixture } from "./candidate-publication.test-support.js";
import {
  recoveryConsumptionFixture,
  consumptionOptions,
} from "./release-evidence-consumption.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("release evidence consumption", () => {
  it("checks recovered preview advisories against authenticated receipts without inline jobs", async () => {
    const f = recoveryConsumptionFixture(
      candidatePublicationFixture({ releaseProfile: "stable" }),
      { previewFailure: true },
    );
    const original = await verifyOriginalReceiptQualification(f.recovery, { client: f.client });
    const advisoryJobs = original.children.flatMap((child) => child.advisoryJobs);
    expect(advisoryJobs).toMatchObject([{ class: "windows-node-preview", conclusion: "failure" }]);
    Object.assign(f.manifest, {
      advisoryJobs,
      retainedPublicationPayloads: original.publication.payloads,
    });
    const { evidence } = await authenticateFullReleaseValidationEvidence(
      { ...consumptionOptions(f.direct), run: f.run, manifest: f.manifest, expectedRunId: "900" },
      f.client,
    );
    const selected = (manifest: unknown, authenticatedEvidence?: typeof evidence) =>
      evaluateReleasePublishGates({
        manifest,
        authenticatedEvidence,
        consumer: "publisher",
        releaseTag: "v2026.8.28",
        npmDistTag: "latest",
      }).find((gate) => gate.id === "publisher.selected-lanes")?.status;
    expect(selected(f.manifest, evidence)).toBe("PASS");
    expect(selected(f.manifest)).toBe("FAIL");
    expect(
      selected({ ...f.manifest, receiptRecovery: undefined, childEvidence: [] }, evidence),
    ).toBe("FAIL");
    expect(
      renderGithubReleaseNotes({
        repository: f.direct.repository,
        tag: "v2026.8.28",
        version: "2026.8.28",
        changelog: "# Changelog\n\n## 2026.8.28\n\n### Fixes\n\n- A fix.\n",
        validationManifest: f.manifest,
        authenticatedEvidence: evidence,
        verification: "### Release verification\n\n- Advisory job (preview)",
      }).body,
    ).not.toContain("Advisory job");
    expect(selected({ ...f.manifest, advisoryJobs: [] }, evidence)).toBe("FAIL");
    expect(
      selected({ ...f.manifest, advisoryJobs: [{ ...advisoryJobs[0], url: "forged" }] }, evidence),
    ).toBe("FAIL");
    Object.assign(evidence.current.manifest, { advisoryJobs: [] });
    expect(selected(evidence.current.manifest, evidence)).toBe("FAIL");
  });

  it.each(["beta", "stable", "full", "extended-stable"] as const)(
    "recovers failed original %s qualification with independent C and Q through strict consumption",
    async (releaseProfile) => {
      const f = recoveryConsumptionFixture(
        candidatePublicationFixture({ releaseProfile, qualificationSha: "d".repeat(40) }),
      );
      f.runs.get(f.direct.runId)!.conclusion = "failure";
      const original = await verifyOriginalReceiptQualification(f.recovery, { client: f.client });
      f.manifest.retainedPublicationPayloads = original.publication.payloads;
      const options = {
        ...consumptionOptions(f.direct),
        run: f.run,
        manifest: f.manifest,
        expectedRunId: "900",
      };
      const consumed = await authenticateFullReleaseValidationEvidence(options, f.client);
      expect(consumed.qualification).toMatchObject({
        kind: "recovery",
        candidateSha: "a".repeat(40),
        qualificationSha: "d".repeat(40),
      });
      expect(consumed.forPublication(options).source).toBe("receipt-backed-recovery-v1");
      expect(f.source.coverage).toEqual(f.direct.source.coverage);
      expect(f.source.publicationSelection!.npmDistTag).toBe(
        releaseProfile === "beta"
          ? "beta"
          : releaseProfile === "extended-stable"
            ? "extended-stable"
            : "latest",
      );
    },
  );

  it("accepts authenticated recovery of frozen Q qualification for publication", async () => {
    const f = recoveryConsumptionFixture();
    const original = await verifyOriginalReceiptQualification(f.recovery, { client: f.client });
    f.manifest.retainedPublicationPayloads = original.publication.payloads;
    const recovered = await authenticateReceiptRecovery({
      manifest: f.manifest,
      artifact: f.aggregateArtifact,
      run: f.run,
      client: f.client,
      verifier: undefined,
      expectedRunAttempts: undefined,
    });
    expect(recovered.current.workflowRefProof).toBe("receipt-backed-recovery-v1");
    const options = {
      ...consumptionOptions(f.direct),
      run: f.run,
      manifest: f.manifest,
      expectedRunId: "900",
    };
    const strict = await validateReleaseRunEvidence(
      {
        repository: f.direct.repository,
        runId: "900",
        trustedWorkflowFullRef: f.direct.publisherFullRef,
        trustedWorkflowRef: f.direct.publisherFullRef.slice("refs/tags/".length),
        trustedWorkflowSha: f.direct.p,
        verifierSourceSha: f.direct.p,
        verifierSourceContent: options.verifierSourceContent,
      },
      f.client,
    );
    expect(strict.current.conclusion).toBe("success");
    const consumed = await authenticateFullReleaseValidationEvidence(options, f.client);
    expect(consumed.evidence.current.conclusion).toBe("success");
    const publication = consumed.forPublication(options);
    const artifactFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith("https://registry.npmjs.org/")
        ? Promise.resolve(Response.json({ versions: {}, "dist-tags": {} }))
        : artifactFetch(input, init);
    });
    vi.spyOn(preflightTransport, "createPublishPreflightGh").mockReturnValue((args) => {
      const path = args[1] ?? "";
      if (path.includes("/git/ref/tags/")) {
        return JSON.stringify({
          ref: f.direct.publisherFullRef,
          object: { type: "commit", sha: f.direct.p },
        });
      }
      return f.runGh(args);
    });
    const manifestReads = vi.spyOn(f.client, "loadManifest");
    vi.spyOn(preflightTransport, "createPublishPreflightEvidenceClient").mockReturnValue(f.client);
    const preflight = await runReleasePublishPreflight(
      {
        repo: f.direct.repository,
        tag: "v2026.8.28-beta.1",
        fullReleaseValidationRunId: "900",
        fullReleaseValidationRunAttempt: 1,
        npmDistTag: "beta",
        pluginPublishScope: "all-publishable",
        workflowRef: f.direct.publisherFullRef.slice("refs/tags/".length),
      },
      {
        manifest: f.manifest,
        targetSha: f.direct.q,
        toolingSha: f.direct.p,
        allowPlannedTag: true,
        fullValidationEvidence: consumed,
      },
    );
    expect(preflight.rows.find((row) => row.id === "validation.provenance")).toMatchObject({
      status: "PASS",
    });
    expect(preflight.failed).toBe(true);
    expect(manifestReads).not.toHaveBeenCalled();
    expect(publication.source).toBe("receipt-backed-recovery-v1");
    const direct = await authenticateFullReleaseValidationEvidence(consumptionOptions(f.direct), {
      ...f.client,
      ...f.direct.client,
    });
    for (const [result, kind] of [
      [direct, "direct"],
      [consumed, "recovery"],
    ] as const) {
      expect(result.qualification).toMatchObject({
        kind,
        candidateSha: f.direct.q,
        qualificationSha: f.direct.q,
        admission: f.direct.admission.receipt,
        coverage: f.direct.admission.receipt.coverage,
        coveragePolicy: "npm-beta-v1",
      });
    }
  });
});

describe("recovery qualification integrity at consumption", () => {
  it.each([
    ["admission", "Qualification operator no longer has repository qualification authority"],
    ["candidate", "aggregate changed the original candidate"],
    ["run attempt", "current successful attempt"],
    ["workflow", "full release parent run binding mismatch"],
    ["artifact", "expired"],
    [
      "recovery authority",
      "Qualification operator no longer has repository qualification authority",
    ],
    ["waiver", "aggregate waivers differ"],
    ["missing admission", "unexpected request fields"],
    ["forged admission", "artifact"],
    ["wrong run", "runId does not match"],
    ["wrong aggregate attempt", "manifest artifact is not compatible"],
    ["missing recovery authentication", "authenticated operator"],
    ["artifact bytes", "artifact"],
    ["missing child", "aggregate changed original children"],
  ])("rejects changed %s", async (fault, message) => {
    const f = recoveryConsumptionFixture();
    const original = await verifyOriginalReceiptQualification(f.recovery, { client: f.client });
    f.manifest.retainedPublicationPayloads = original.publication.payloads;
    if (fault === "admission") {
      f.direct.admission.authority.permission = "read";
    }
    if (fault === "candidate") {
      f.recovery.candidateBinding.request.targetSha = "f".repeat(40);
    }
    if (fault === "run attempt") {
      f.runs.get(f.recovery.children.normalCi!.runId)!.run_attempt = 2;
    }
    if (fault === "workflow") {
      f.run.path = ".github/workflows/ci.yml";
    }
    if (fault === "artifact") {
      f.metadata.get("103")!.expired = true;
    }
    if (fault === "recovery authority") {
      f.recoveryAuthority.permission = "read";
    }
    if (fault === "waiver") {
      Object.assign(f.manifest, { waivers: [{ reason: "caller supplied waiver" }] });
    }
    if (fault === "missing admission") {
      Reflect.deleteProperty(f.recovery, "qualificationAdmission");
    }
    if (fault === "forged admission") {
      f.recovery.qualificationAdmission.artifactDigest = "sha256:" + "f".repeat(64);
    }
    if (fault === "wrong run") {
      f.run.id = 901;
    }
    if (fault === "wrong aggregate attempt") {
      f.run.run_attempt = 2;
    }
    if (fault === "missing recovery authentication") {
      Reflect.deleteProperty(f.run, "triggering_actor");
    }
    if (fault === "artifact bytes") {
      f.archives.set(
        f.manifest.publicationAdmission.binding.artifact.id,
        Buffer.from("tampered observation artifact"),
      );
    }
    if (fault === "missing child") {
      Reflect.deleteProperty(f.recovery.children, "normalCi");
    }
    await expect(
      authenticateFullReleaseValidationEvidence(
        {
          ...consumptionOptions(f.direct),
          run: f.run,
          manifest: f.manifest,
          expectedRunId: "900",
        },
        f.client,
      ),
    ).rejects.toThrow(message);
  });
});
