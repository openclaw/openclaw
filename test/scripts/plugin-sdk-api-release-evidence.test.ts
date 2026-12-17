import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  PluginSdkApiAcknowledgementError,
  createPluginSdkApiDiffSet,
  encodePluginSdkApiArtifact,
  decodePluginSdkApiArtifact,
  expandPluginSdkApiDiffSet,
  selectPluginSdkApiReleaseEvidence,
  createPluginSdkApiReleaseEvidence,
  createPluginSdkApiReleaseEvidenceSet,
  findPluginSdkApiReleaseNoteOmissions,
  validatePluginSdkApiReleaseEvidence,
} from "../../scripts/plugin-sdk-api-release-evidence.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const workflowSha = "d".repeat(40);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function diff(exports: unknown[] = []) {
  const payload = { entrypointsAdded: [], entrypointsRemoved: [], exports };
  return {
    ...payload,
    digest: createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex"),
  };
}

function evidence(exports: unknown[] = []) {
  return createPluginSdkApiReleaseEvidence({
    baseRef: "v2026.8.1",
    baseSha,
    diff: diff(exports),
    headSha,
    workflowSha,
  });
}

describe("Plugin SDK API release evidence", () => {
  it("reports release-note omissions for removed entrypoints and exports", () => {
    const payload = {
      entrypointsAdded: [],
      entrypointsRemoved: [
        {
          entrypoint: "legacy.ts",
          exportNames: ["legacySend"],
          importSpecifier: "openclaw/plugin-sdk/legacy",
        },
      ],
      exports: [
        {
          change: "removed",
          entrypoint: "index.ts",
          exportName: "legacyReceive",
          importSpecifier: "openclaw/plugin-sdk",
        },
        { change: "added", exportName: "replacement" },
      ],
    };
    const receipt = createPluginSdkApiReleaseEvidence({
      baseRef: "v2026.8.1",
      baseSha,
      diff: {
        ...payload,
        digest: createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex"),
      },
      headSha,
      workflowSha,
    });

    expect(
      findPluginSdkApiReleaseNoteOmissions({
        evidence: receipt,
        releaseNotes:
          "Removed `openclaw/plugin-sdk/legacy` and `legacyReceive`; use the supported replacements.",
      }),
    ).toEqual({
      missing: [],
      removals: ["openclaw/plugin-sdk/legacy", "legacyReceive"],
    });
    expect(
      findPluginSdkApiReleaseNoteOmissions({
        evidence: receipt,
        releaseNotes: "Added `replacement`.",
      }),
    ).toEqual({
      missing: ["openclaw/plugin-sdk/legacy", "legacyReceive"],
      removals: ["openclaw/plugin-sdk/legacy", "legacyReceive"],
    });
  });

  it("enforces selectors acknowledgement through the release CLI", () => {
    const receipt = evidence([{ change: "added", exportName: "send" }]);
    const manifestPath = join(tempDirs.make("plugin-sdk-evidence-"), "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pluginSdkApi: encodePluginSdkApiArtifact(
          createPluginSdkApiReleaseEvidenceSet({ beta: evidence(), latest: receipt }),
        ),
      }),
    );
    const run = (acknowledgement?: string) =>
      spawnSync(
        process.execPath,
        [
          "scripts/plugin-sdk-api-release-evidence.mjs",
          "--manifest",
          manifestPath,
          "--head",
          headSha,
          "--workflow-sha",
          workflowSha,
          "--npm-dist-tag",
          "latest",
          ...(acknowledgement ? ["--acknowledge", acknowledgement] : []),
        ],
        { cwd: process.cwd(), encoding: "utf8" },
      );

    for (const acknowledgement of [undefined, "deadbeef"]) {
      const rejected = run(acknowledgement);
      expect(rejected.status, rejected.stderr).toBe(1);
      expect(rejected.stderr).toContain("require acknowledgement digest");
    }
    const accepted = run(receipt.digest.slice(0, 8));
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({ hasChanges: true, status: "checked" });
  });

  it("round-trips oversized shared comparisons under the unchanged 16 MiB file cap", () => {
    const beta = evidence([{ declaration: "x".repeat(9 * 1024 * 1024) }]);
    const latest = { ...beta, baseRef: "v2026.7.31", baseSha: "c".repeat(40) };
    const selectors = { beta, latest };
    const legacy = { schema: "openclaw.plugin-sdk-api-release-evidence-set/v1", selectors };
    const compactBytes = JSON.stringify(createPluginSdkApiReleaseEvidenceSet(selectors));
    const compact = JSON.parse(compactBytes);
    expect(Buffer.byteLength(JSON.stringify(legacy))).toBeGreaterThan(16 * 1024 * 1024);
    expect(Buffer.byteLength(compactBytes)).toBeLessThan(16 * 1024 * 1024);
    expect(Object.keys(compact.diffs)).toEqual([beta.digest]);
    const report = createPluginSdkApiDiffSet({ beta: beta.diff, latest: latest.diff });
    const reportBytes = JSON.stringify(report);
    expect(Buffer.byteLength(reportBytes)).toBeLessThan(16 * 1024 * 1024);
    expect(expandPluginSdkApiDiffSet(JSON.parse(reportBytes))).toEqual({
      beta: beta.diff,
      latest: latest.diff,
    });
    for (const npmDistTag of ["beta", "latest"] as const) {
      expect(selectPluginSdkApiReleaseEvidence({ evidence: compact, npmDistTag })).toEqual(
        selectors[npmDistTag],
      );
      const input = {
        acknowledgement: beta.digest.slice(0, 8),
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
        npmDistTag,
      };
      expect(validatePluginSdkApiReleaseEvidence({ ...input, evidence: compact })).toEqual(
        validatePluginSdkApiReleaseEvidence({ ...input, evidence: legacy }),
      );
    }
  });

  it("preserves distinct overlapping comparisons and logical digests in bounded transport", () => {
    const declaration = "declare interface Shared { value: string; }\n".repeat(1000);
    const beta = evidence([{ declaration, change: "added" }]);
    const latest = evidence([{ declaration, change: "removed" }]);
    const logical = createPluginSdkApiReleaseEvidenceSet({ beta, latest });
    const encodedBytes = JSON.stringify(encodePluginSdkApiArtifact(logical));
    const encoded = JSON.parse(encodedBytes);
    expect(encodedBytes.length).toBeLessThan(JSON.stringify(logical).length / 2);
    expect(decodePluginSdkApiArtifact(encoded)).toEqual(logical);
    for (const npmDistTag of ["beta", "latest"] as const) {
      const receipt = { beta, latest }[npmDistTag];
      expect(selectPluginSdkApiReleaseEvidence({ evidence: encoded, npmDistTag })).toEqual(receipt);
      expect(
        validatePluginSdkApiReleaseEvidence({
          evidence: encoded,
          npmDistTag,
          acknowledgement: receipt.digest.slice(0, 8),
          expectedHeadSha: headSha,
          expectedWorkflowSha: workflowSha,
        }),
      ).toMatchObject({ digest: receipt.digest });
    }
    const report = createPluginSdkApiDiffSet({ beta: beta.diff, latest: latest.diff });
    expect(expandPluginSdkApiDiffSet(encodePluginSdkApiArtifact(report))).toEqual({
      beta: beta.diff,
      latest: latest.diff,
    });
    expect(
      selectPluginSdkApiReleaseEvidence({
        evidence: encodePluginSdkApiArtifact(beta),
        npmDistTag: "beta",
      }),
    ).toEqual(beta);
  });

  it("rejects malformed transport, nested envelopes and bounded expansion bombs", () => {
    const encoded = encodePluginSdkApiArtifact(evidence());
    for (const invalid of [
      { ...encoded, data: encoded.data + "!" },
      { ...encoded, data: Buffer.from("not gzip").toString("base64") },
      { ...encoded, encoding: "brotli+base64" },
      { ...encoded, extra: true },
      { ...encoded, data: "A".repeat(16 * 1024 * 1024 + 1) },
      encodePluginSdkApiArtifact(encoded),
    ]) {
      expect(() => decodePluginSdkApiArtifact(invalid)).toThrow();
    }
    const bomb = {
      ...encoded,
      data: gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1, 32)).toString("base64"),
    };
    expect(() => decodePluginSdkApiArtifact(bomb)).toThrow();
    const beta = evidence([{ declaration: "beta" }]);
    const latest = evidence([{ declaration: "latest" }]);
    const logical = createPluginSdkApiReleaseEvidenceSet({ beta, latest });
    const latestDiff = logical.diffs[latest.digest];
    if (!latestDiff) {
      throw new Error("Missing latest comparison fixture");
    }
    latestDiff.exports.push({ declaration: "tampered unselected comparison" });
    expect(() =>
      selectPluginSdkApiReleaseEvidence({
        evidence: encodePluginSdkApiArtifact(logical),
        npmDistTag: "beta",
      }),
    ).toThrow("digest does not match");
  });

  it("rejects missing, extra, redirected and modified pooled comparisons", () => {
    const beta = evidence([{ change: "added", exportName: "betaOnly" }]);
    const latest = evidence([{ change: "removed", exportName: "latestOnly" }]);
    const compact = createPluginSdkApiReleaseEvidenceSet({ beta, latest });
    const validate = (value: unknown) =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: beta.digest.slice(0, 8),
        evidence: value,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
        npmDistTag: "beta",
      });
    for (const mutate of [
      (value: typeof compact) => {
        delete value.diffs[beta.digest];
      },
      (value: typeof compact) => {
        value.diffs["f".repeat(64)] = beta.diff;
      },
      (value: typeof compact) => {
        value.selectors.beta.diff = latest.digest;
      },
      (value: typeof compact) => {
        const latestDiff = value.diffs[latest.digest];
        if (!latestDiff) {
          throw new Error("Missing latest comparison fixture");
        }
        latestDiff.exports.push({ changed: true });
      },
    ]) {
      const changed = structuredClone(compact);
      mutate(changed);
      expect(() => validate(changed)).toThrow();
    }
    expect(validate(compact)).toMatchObject({ digest: beta.digest });
    expect(
      expandPluginSdkApiDiffSet(
        createPluginSdkApiDiffSet({ beta: beta.diff, latest: latest.diff }),
      ),
    ).toEqual({ beta: beta.diff, latest: latest.diff });
  });

  it("rejects evidence for another release SHA or a changed diff payload", () => {
    const receipt = evidence([{ change: "added", exportName: "send" }]);
    expect(() =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: receipt.digest.slice(0, 8),
        evidence: receipt,
        expectedHeadSha: "c".repeat(40),
        expectedWorkflowSha: workflowSha,
      }),
    ).toThrow("head SHA does not match");

    const changed = structuredClone(receipt);
    changed.diff.exports.push({ change: "removed", exportName: "receive" });
    expect(() =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: receipt.digest.slice(0, 8),
        evidence: changed,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
      }),
    ).toThrow("digest does not match");
  });

  it("rejects a preflight receipt when the npm dist-tag predecessor moved", () => {
    const receipt = evidence();
    const validate = (currentSelectorRef: string, currentSelectorSha: string) =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: "",
        currentSelectorRef,
        currentSelectorSha,
        evidence: receipt,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
        targetRef: "v2026.8.2",
      });

    expect(validate("v2026.8.1", baseSha)).toMatchObject({ status: "checked" });
    expect(() => validate("v2026.8.1-1", "c".repeat(40))).toThrow(
      "predecessor no longer matches the npm dist-tag",
    );
    expect(validate("v2026.8.2", headSha)).toMatchObject({ status: "checked" });
    expect(() => validate("v2026.8.2", "c".repeat(40))).toThrow(
      "dist-tag target does not match the release SHA",
    );
  });

  it("offers the reviewed comparison again when a qualified acknowledgement is stale", () => {
    const receipt = evidence([{ change: "added", exportName: "newHelper" }]);
    const digest = receipt.digest.slice(0, 8);
    const validate = () =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: `${digest}@v2026.7.1`,
        evidence: receipt,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
      });
    expect(validate).toThrow(PluginSdkApiAcknowledgementError);
    expect(validate).toThrow(
      expect.objectContaining({ digest, correction: `${digest}@v2026.8.1` }),
    );
  });

  it("publishes a moved predecessor only when the qualified predecessor is acknowledged", () => {
    const receipt = evidence([{ change: "added", exportName: "newHelper" }]);
    const reviewed = receipt.digest.slice(0, 8);
    const validate = (acknowledgement: string, currentSelectorRef = "v2026.8.1-1") =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement,
        currentSelectorRef,
        currentSelectorSha: currentSelectorRef === "v2026.8.1" ? baseSha : "c".repeat(40),
        evidence: receipt,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
        targetRef: "v2026.8.2",
      });

    expect(() => validate(reviewed)).toThrow(
      "predecessor no longer matches the npm dist-tag (v2026.8.1 qualified, v2026.8.1-1 current); acknowledge <digest>@v2026.8.1",
    );
    expect(validate(`${reviewed}@v2026.8.1`)).toEqual({
      acknowledgement: reviewed,
      digest: receipt.digest,
      hasChanges: true,
      predecessorDrift: { qualifiedRef: "v2026.8.1", currentRef: "v2026.8.1-1" },
      status: "checked",
    });
    expect(() => validate("@v2026.8.1")).toThrow(`require acknowledgement digest ${reviewed}`);
    expect(() => validate(`${reviewed}@v2026.8.1-1`)).toThrow(
      "names v2026.8.1-1, but the evidence compares against v2026.8.1",
    );
    expect(() => validate(`${reviewed}@`)).toThrow("must be <digest> or <digest>@<tag>");
    expect(validate(`${reviewed}@v2026.8.1`, "v2026.8.1")).not.toHaveProperty("predecessorDrift");
  });

  it("requires the selected channel's predecessor and acknowledgement", () => {
    const beta = evidence([{ change: "added", exportName: "betaOnly" }]);
    const latest = createPluginSdkApiReleaseEvidence({
      baseRef: "v2026.7.31",
      baseSha: "c".repeat(40),
      diff: diff([{ change: "removed", exportName: "oldStable" }]),
      headSha,
      workflowSha,
    });
    const bundle = createPluginSdkApiReleaseEvidenceSet({ beta, latest });
    const validate = (
      npmDistTag: string,
      predecessor = latest,
      acknowledgement = latest.digest.slice(0, 8),
    ) =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement,
        currentSelectorRef: predecessor.baseRef,
        currentSelectorSha: predecessor.baseSha,
        evidence: bundle,
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
        npmDistTag,
        targetRef: "v2026.8.2",
      });

    expect(validate("latest")).toMatchObject({ digest: latest.digest });
    expect(validate("beta", beta, beta.digest.slice(0, 8))).toMatchObject({ digest: beta.digest });
    expect(() => validate("latest", beta)).toThrow("predecessor no longer matches");
    expect(() => validate("latest", latest, beta.digest.slice(0, 8))).toThrow(
      "require acknowledgement",
    );
    expect(() => validate("alpha")).toThrow("beta or latest");
    expect(() => validate("")).toThrow("beta or latest");
    expect(() => createPluginSdkApiReleaseEvidenceSet({ beta })).toThrow("bind beta and latest");
    expect(() =>
      createPluginSdkApiReleaseEvidenceSet({ beta, latest: { ...latest, headSha: baseSha } }),
    ).toThrow("one release and tooling SHA");
    expect(() =>
      createPluginSdkApiReleaseEvidenceSet({ beta, latest: { ...latest, workflowSha: baseSha } }),
    ).toThrow("one release and tooling SHA");
  });

  it("rejects untrusted tooling and unavailable evidence", () => {
    const receipt = evidence();
    expect(() =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: "",
        evidence: receipt,
        expectedHeadSha: headSha,
        expectedWorkflowSha: undefined,
      }),
    ).toThrow("Expected Plugin SDK API evidence workflow SHA");
    expect(() =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: "",
        evidence: receipt,
        expectedHeadSha: headSha,
        expectedWorkflowSha: "f".repeat(40),
      }),
    ).toThrow("workflow SHA does not match trusted tooling");
    expect(() =>
      validatePluginSdkApiReleaseEvidence({
        acknowledgement: "",
        evidence: { ...receipt, status: "unavailable" },
        expectedHeadSha: headSha,
        expectedWorkflowSha: workflowSha,
      }),
    ).toThrow("invalid status");
  });
});
