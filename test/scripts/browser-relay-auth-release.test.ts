import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { resolveBrowserRelayAuthBuild } from "../../scripts/browser-relay-auth-build.mjs";
import { publicationDispatchEnvelope } from "../../scripts/lib/full-release-publication-inputs.mjs";
import {
  BROWSER_RELAY_STORE_ID,
  observeBrowserRelayAvailability,
  validateBrowserRelayAvailability,
} from "../../scripts/lib/qualification-admission-browser-relay.mjs";
import {
  canonicalReleasePlanLockJson,
  createReleasePlanLock,
  type BrowserRelayAuthRecord,
} from "../../scripts/release-plan-contract.mjs";
import { resolveQualifiedBrowserRelayAuth } from "../../scripts/release-qualification-admission.mjs";
import { makeStoredZip } from "./actions-artifact-zip.test-support.js";
import {
  fixture,
  request,
  qualificationBaselinesJson,
} from "./release-qualification-admission.test-support.js";

const sha256 = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const manifest = Buffer.from(
  JSON.stringify({ manifest_version: 3, name: "OpenClaw", version: "2.4.0" }),
);
const header = Buffer.alloc(12);
header.write("Cr24");
header.writeUInt32LE(3, 4);
const crx = Buffer.concat([header, makeStoredZip({ "_metadata/": "", "manifest.json": manifest })]);
const tarball = Buffer.from("approved mcporter package bytes");
const record: BrowserRelayAuthRecord = {
  phase: "grace",
  v2ExpiresAt: "2030-02-01T00:00:00.000Z",
  extension: { version: "2.4.0", crxSha256: sha256(crx) },
  mcporter: {
    version: "0.18.0",
    integrity: "sha512-" + createHash("sha512").update(tarball).digest("base64"),
  },
};
const clients = {
  extension: { id: BROWSER_RELAY_STORE_ID, ...record.extension, manifestSha256: sha256(manifest) },
  mcporter: { name: "mcporter" as const, ...record.mcporter },
};
function delivery(options: { crx?: Buffer; integrity?: string; redirect?: string } = {}) {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url.startsWith("https://clients2.google.com/service/update2/crx?")) {
      expect(new URL(url).searchParams.get("x")).toBe(`id=${BROWSER_RELAY_STORE_ID}&uc`);
      return options.redirect
        ? new Response(null, { status: 302, headers: { location: options.redirect } })
        : new Response(Uint8Array.from(options.crx ?? crx));
    }
    if (url === "https://registry.npmjs.org/mcporter") {
      return Response.json({
        name: "mcporter",
        "dist-tags": { latest: "0.18.0" },
        versions: {
          "0.18.0": {
            name: "mcporter",
            version: "0.18.0",
            dist: {
              integrity: options.integrity ?? record.mcporter.integrity,
              tarball: "https://registry.npmjs.org/mcporter/-/mcporter-0.18.0.tgz",
            },
          },
        },
      });
    }
    if (url === "https://registry.npmjs.org/mcporter/-/mcporter-0.18.0.tgz") {
      return new Response(tarball);
    }
    throw new Error("Unexpected public URL: " + url);
  };
  return { fetchImpl, urls };
}
function selected(value: BrowserRelayAuthRecord, candidateSha = "a".repeat(40)) {
  const plan = {
    ...JSON.parse(readFileSync("test/fixtures/release-plan-v1.source.json", "utf8")),
    candidate_sha: candidateSha,
    browser_relay_auth: value,
  };
  const lock = canonicalReleasePlanLockJson(createReleasePlanLock(plan)).trimEnd();
  const q = plan.tooling.sha;
  const transport = "release-ci/" + q.slice(0, 12) + "-123";
  const wire = publicationDispatchEnvelope(
    { ref: transport, fullRef: "refs/heads/" + transport, sha: q },
    {
      validationPurpose: "publish",
      publicationSelection: {
        route: "normal",
        npmDistTag: "beta",
        publishOpenclawNpm: true,
        pluginPublishScope: "all-publishable",
        plugins: [],
      },
    },
    {
      qualification_baselines_json: qualificationBaselinesJson,
      browser_relay_auth_plan_lock_json: lock,
    },
  );
  return {
    lock,
    request: request(
      { ref: candidateSha, expected_sha: candidateSha, trusted_workflow_json: wire },
      candidateSha,
      transport,
      q,
    ),
    version: plan.version,
  };
}
afterEach(() => vi.useRealTimers());
it("gives the package build read-only access to its admitted qualification", () => {
  const workflow: {
    permissions: Record<string, string>;
    jobs: {
      prepare_openclaw_npm: {
        permissions?: Record<string, string>;
        steps: { name?: string; env?: Record<string, string> }[];
      };
    };
  } = parse(readFileSync(".github/workflows/openclaw-npm-preflight.yml", "utf8"));
  const buildJob = workflow.jobs.prepare_openclaw_npm;
  expect(buildJob.permissions ?? workflow.permissions).toEqual({
    actions: "read",
    contents: "read",
  });
  expect(buildJob.steps.find((step) => step.name === "Build")?.env?.GH_TOKEN).toBe(
    "${{ github.token }}",
  );
});
it("observes approved bytes from the official Store and canonical npm owner only", async () => {
  const remote = delivery();
  await expect(observeBrowserRelayAvailability(record, remote)).resolves.toEqual(clients);
  expect(remote.urls).toHaveLength(3);
});
it("rejects wrong Store bytes, manifest identity, foreign redirects and npm integrity", async () => {
  await expect(
    observeBrowserRelayAvailability(record, delivery({ crx: Buffer.from("wrong") })),
  ).rejects.toThrow("served CRX");
  const wrong = { ...record, extension: { ...record.extension, version: "2.5.0" } };
  await expect(observeBrowserRelayAvailability(wrong, delivery())).rejects.toThrow(
    "Store manifest",
  );
  const redirected = delivery({ redirect: "https://example.invalid/client.crx" });
  await expect(observeBrowserRelayAvailability(record, redirected)).rejects.toThrow(
    "outside Google",
  );
  expect(redirected.urls).toHaveLength(1);
  await expect(
    observeBrowserRelayAvailability(record, delivery({ integrity: "sha512-wrong" })),
  ).rejects.toThrow("not public");
});
it("binds one producer-owned availability time and authenticates it at build", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
  const chosen = selected(record);
  const f = fixture(false, {
    selectedRequest: chosen.request,
    candidateVersion: chosen.version,
    browserRelayRecord: record,
    browserRelayClients: clients,
  });
  expect(f.receipt.browserRelayAvailability).toEqual({
    observedAt: "2030-01-01T00:00:00.000Z",
    ...clients,
  });
  expect(f.verify().browserRelayAvailability).toEqual(f.receipt.browserRelayAvailability);
  expect(
    resolveQualifiedBrowserRelayAuth({
      repository: "openclaw/openclaw",
      descriptor: f.descriptor,
      inputs: chosen.request.inputs,
      qualificationSha: chosen.request.qualificationSha,
      workflowRef: chosen.request.transportRef,
      candidateSha: chosen.request.candidateSha,
      runGh: f.runGh,
      downloadArchive: () => f.archive(),
    }),
  ).toEqual({
    phase: "grace",
    minimumAuthVersion: 2,
    v2ExpiresAt: record.v2ExpiresAt,
    rehearsal: false,
  });
  expect(() =>
    fixture(false, {
      selectedRequest: chosen.request,
      candidateVersion: chosen.version,
      browserRelayRecord: record,
    }),
  ).toThrow("must be observed");
  expect(() =>
    validateBrowserRelayAvailability(
      { ...record, v2ExpiresAt: "2030-01-30T23:59:59.999Z" },
      f.receipt.browserRelayAvailability,
    ),
  ).toThrow("30 days");
});
it("reuses authenticated availability for strict without moving the deadline", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
  const first = selected(record);
  const prior = fixture(false, {
    selectedRequest: first.request,
    candidateVersion: first.version,
    browserRelayRecord: record,
    browserRelayClients: clients,
  });
  const strict: BrowserRelayAuthRecord = {
    ...record,
    phase: "strict",
    availabilityAdmission: {
      descriptor: prior.descriptor,
      candidateSha: first.request.candidateSha,
      qualificationSha: first.request.qualificationSha,
      workflowRef: first.request.transportRef,
    },
  };
  const next = selected(strict, "c".repeat(40));
  const options = {
    selectedRequest: next.request,
    candidateVersion: next.version,
    browserRelayRecord: strict,
    runId: 41,
    artifactId: 71,
    fallbackRunGh: prior.runGh,
    downloadArchive: () => prior.archive(),
  };
  expect(() => fixture(false, options)).toThrow("precedes");
  vi.setSystemTime(new Date(record.v2ExpiresAt));
  const admitted = fixture(false, options);
  expect(admitted.receipt.browserRelayAvailability).toEqual(prior.receipt.browserRelayAvailability);
  const moved = { ...strict, v2ExpiresAt: "2030-02-02T00:00:00.000Z" };
  const movedSelection = selected(moved, "c".repeat(40));
  expect(() =>
    fixture(false, {
      ...options,
      selectedRequest: movedSelection.request,
      browserRelayRecord: moved,
    }),
  ).toThrow("does not bind");
});
it("keeps unqualified builds strict and release-marked rehearsals unavailable", () => {
  const rehearsal = JSON.stringify({
    phase: "rehearsal",
    effectivePhase: "strict",
    clockAt: "2030-01-01T00:00:00.000Z",
  });
  expect(resolveBrowserRelayAuthBuild({}).minimumAuthVersion).toBe(3);
  expect(() =>
    resolveBrowserRelayAuthBuild({
      OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: '{"phase":"grace","clientsAvailableAt":"2020-01-01"}',
    }),
  ).toThrow("qualified release plan");
  const grace = JSON.stringify({
    phase: "rehearsal",
    effectivePhase: "grace",
    clockAt: "2030-01-01T00:00:00.000Z",
    v2ExpiresAt: "2030-01-02T00:00:00.000Z",
  });
  expect(
    resolveBrowserRelayAuthBuild({ OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: grace }),
  ).toMatchObject({ minimumAuthVersion: 2, rehearsal: true });
  expect(() =>
    resolveBrowserRelayAuthBuild({
      OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: grace.replace("2030-01-02T00:00:00.000Z", "2030-01-02"),
    }),
  ).toThrow("controlled-clock");
  expect(
    resolveBrowserRelayAuthBuild({ OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: rehearsal }),
  ).toMatchObject({ minimumAuthVersion: 3, rehearsal: true });
  expect(() =>
    resolveBrowserRelayAuthBuild({
      OPENCLAW_BROWSER_RELAY_AUTH_RELEASE: rehearsal,
      OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1",
    }),
  ).toThrow("not publishable");
});
