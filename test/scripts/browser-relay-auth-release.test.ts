import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  qualifyBrowserRelayAuthBuild,
  resolveBrowserRelayAuthBuild,
} from "../../scripts/browser-relay-auth-build.mjs";
import {
  produceBrowserRelayAuthRecord,
  browserRelayAuthRecordJson,
  validateBrowserRelayAuthRecord,
} from "../../scripts/lib/browser-relay-auth-record.mjs";
import { normalizePublicationLaneInputs } from "../../scripts/lib/full-release-publication-inputs.mjs";
import {
  canonicalReleasePlanLockJson,
  createReleasePlanLock,
} from "../../scripts/release-plan-contract.mjs";

const digest = "sha256:" + "a".repeat(64);
const selection = {
  phase: "grace" as const,
  extensionTag: "v1.0.0",
  mcporterTag: "v1.0.0",
  v2ExpiresAt: "2030-02-04T00:00:00.000Z",
};
function publicReceipts(
  options: { mcporterDate?: string; draft?: boolean; markerDigest?: string } = {},
) {
  return (args: string[]) => {
    const kind = args[1]!.includes("openclaw/mcporter") ? "mcporter" : "extension";
    const marker = JSON.stringify({
      schema: "openclaw.browser-relay-client.v1",
      kind,
      version: "1.0.0",
      authVersions: [3],
      assetName: kind + ".zip",
      digest,
    });
    if (args[1]!.includes("/releases/assets/")) {
      return marker;
    }
    const date =
      kind === "mcporter"
        ? (options.mcporterDate ?? "2030-01-05T00:00:00.000Z")
        : "2030-01-01T00:00:00.000Z";
    return JSON.stringify({
      id: 1,
      draft: options.draft ?? false,
      tag_name: "v1.0.0",
      published_at: date,
      assets: [
        {
          id: 2,
          name: "browser-relay-auth-v3.json",
          state: "uploaded",
          size: marker.length,
          digest:
            options.markerDigest ?? "sha256:" + createHash("sha256").update(marker).digest("hex"),
          created_at: date,
        },
        { id: 3, name: kind + ".zip", state: "uploaded", size: 10, digest, created_at: date },
      ],
    });
  };
}
const now = Date.parse("2030-03-01T00:00:00.000Z");
describe("qualified browser relay release record", () => {
  it("derives the deadline lower bound from actual public predecessor receipts", () => {
    const record = produceBrowserRelayAuthRecord(selection, publicReceipts(), now);
    expect(record.clientsAvailableAt).toBe("2030-01-05T00:00:00.000Z");
    expect(() =>
      produceBrowserRelayAuthRecord(
        { ...selection, v2ExpiresAt: "2030-02-03T23:59:59.999Z" },
        publicReceipts(),
        now,
      ),
    ).toThrow("30 days");
    expect(() =>
      produceBrowserRelayAuthRecord(selection, publicReceipts({ draft: true }), now),
    ).toThrow("public release");
    expect(() =>
      produceBrowserRelayAuthRecord(selection, publicReceipts({ markerDigest: digest }), now),
    ).toThrow("digest differs");
    expect(() =>
      produceBrowserRelayAuthRecord(
        { ...selection, phase: "strict" },
        publicReceipts(),
        Date.parse("2030-01-10T00:00:00Z"),
      ),
    ).toThrow("precedes");
    expect(() => validateBrowserRelayAuthRecord({ ...record, v2ExpiresAt: null })).toThrow("UTC");
  });
  it("binds the complete record into canonical plan and qualification input bytes", () => {
    const record = produceBrowserRelayAuthRecord(selection, publicReceipts(), now);
    const plan = JSON.parse(readFileSync("test/fixtures/release-plan-v1.source.json", "utf8"));
    const base = createReleasePlanLock(plan);
    const lock = createReleasePlanLock({ ...plan, browser_relay_auth: record });
    expect(lock.digest).not.toBe(base.digest);
    const wire = canonicalReleasePlanLockJson(lock).trimEnd();
    expect(() =>
      qualifyBrowserRelayAuthBuild({
        planLockJson: wire,
        descriptor: {},
        inputs: {},
        qualificationSha: plan.tooling.sha,
        workflowRef: "release-ci/fixture",
        candidateSha: plan.candidate_sha,
        runGh: () => {
          throw new Error("unexpected GitHub read");
        },
      }),
    ).toThrow("admission");
    expect(normalizePublicationLaneInputs({ browser_relay_auth_plan_lock_json: wire })).toEqual({
      browser_relay_auth_plan_lock_json: wire,
    });
    expect(browserRelayAuthRecordJson(lock.plan.browser_relay_auth)).toBe(
      browserRelayAuthRecordJson(record),
    );
    const rehearsal = JSON.stringify({
      phase: "rehearsal",
      effectivePhase: "strict",
      clockAt: "2030-01-01T00:00:00.000Z",
    });
    expect(
      resolveBrowserRelayAuthBuild({ OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: rehearsal }),
    ).toMatchObject({ minimumAuthVersion: 3, rehearsal: true });
    expect(() =>
      resolveBrowserRelayAuthBuild({
        OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: rehearsal,
        OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1",
      }),
    ).toThrow("not publishable");
    expect(resolveBrowserRelayAuthBuild({}).minimumAuthVersion).toBe(3);
  });
});
