import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createReleaseCheckSelection } from "../../scripts/plan-release-workflow-matrix.mjs";
import {
  resolveQualificationCoverage,
  validateQualificationJobs,
} from "../../scripts/release-qualification-coverage.mjs";
import { validateGooglePlanMockQa } from "../../scripts/validate-google-plan-mock-qa.mjs";
import {
  startGooglePlanObserver,
  summarizeGooglePlanWireEvents,
} from "../e2e/qa-lab/runtime/google-ai-ultra-oauth-mock-observer.mjs";
import {
  createGooglePlanFixtureFetch,
  GOOGLE_PLAN_INTERACTIONS_URL,
  GOOGLE_PLAN_QA_PROMPT,
  GOOGLE_PLAN_TOKEN_URL,
} from "../e2e/qa-lab/runtime/google-ai-ultra-oauth-mock-preload.mjs";
import { readWorkflow } from "./ci-workflow.test-support.js";

const scenarioId = "google-ai-ultra-oauth-mock";
const sha = "a".repeat(40);
const proof = {
  candidateSha: sha,
  scenarioId,
  refreshRequests: 2,
  planTurns: 1,
  replyVerified: true,
  unexpectedRequests: 0,
};
const summary = {
  run: { status: "completed", providerMode: "mock-openai", scenarioIds: [scenarioId] },
  scenarios: [{ status: "pass", evidenceOccurrenceId: "1a2b3c4d-1a2b-3c4d-5e6f-123456789abc" }],
  counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
};

describe("Google plan mock release QA", () => {
  it.each([
    ["beta", "independent", "all", true],
    ["beta", "all", "qa-parity", true],
    ["beta", "independent", "qa", true],
    ["beta", "candidate", "all", false],
    ["beta", "independent", "qa-live", false],
    ["stable", "independent", "all", false],
    ["full", "independent", "all", false],
  ])("selects %s/%s/%s = %s", (releaseProfile, phase, rerunGroup, expected) => {
    expect(
      createReleaseCheckSelection({ releaseProfile, phase, rerunGroup })
        .qa_google_plan_mock_scheduled,
    ).toBe(expected);
  });

  it("seals the required job and checks its result outside the advisory path", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-release-checks.yml");
    const id = "qa_google_plan_mock_release_checks";
    expect(workflow.jobs?.[id]).toMatchObject({
      needs: ["resolve_target"],
      permissions: { contents: "read" },
    });
    expect(workflow.jobs?.summary?.needs).toContain(id);
    expect(workflow.jobs?.seal_release_child_evidence?.needs).toContain(id);
    const gate = workflow.jobs?.summary?.steps?.find(
      (step) => step.name === "Verify release check results",
    );
    expect(gate?.run).toContain("Required beta Google plan mock QA ended with");
    expect(gate?.env?.QA_GOOGLE_PLAN_MOCK_RESULT).toContain(id);
  });

  it("runs assertions and emits evidence from trusted tooling, not the frozen checkout", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-release-checks.yml");
    const steps = workflow.jobs?.qa_google_plan_mock_release_checks?.steps ?? [];
    const trusted = steps.find((step) => step.name === "Checkout trusted Google plan QA tooling");
    const frozen = steps.find((step) => step.name === "Checkout frozen Gateway source");
    expect(trusted?.with?.ref).toBe("${{ github.workflow_sha }}");
    expect(frozen?.with).toMatchObject({
      ref: "${{ needs.resolve_target.outputs.revision }}",
      path: "candidate",
    });
    const build = steps.find(
      (step) => step.name === "Build frozen Gateway in an isolated container",
    );
    expect(build?.run).toContain("docker run");
    expect(build?.run).not.toContain("qa suite");
    const run = steps.find((step) => step.id === "google_plan_mock_suite");
    expect(run?.run).toContain("--network none");
    expect(run?.run).toContain("sudo nsenter --net=");
    expect(run?.run).toContain("pnpm openclaw qa suite");
    expect(run?.run).toContain(
      'OPENCLAW_QA_GOOGLE_PLAN_CANDIDATE_ROOT="$GITHUB_WORKSPACE/candidate"',
    );
    const validate = steps.find(
      (step) => step.name === "Validate trusted Google plan mock receipt",
    );
    expect(validate?.run).toContain('"$TRUSTED_SUITE_OUTCOME" "$RELEASE_CHECK_TARGET_SHA"');
  });

  it("does not admit local or legacy candidate evidence as hosted evidence", () => {
    const hosted = { requireIsolation: true };
    expect(() => validateGooglePlanMockQa(summary, proof, "success", sha, hosted)).toThrow(
      /isolated frozen Gateway/u,
    );
    expect(() =>
      validateGooglePlanMockQa(
        summary,
        { ...proof, executionBoundary: "local-frozen-gateway" },
        "success",
        sha,
        hosted,
      ),
    ).toThrow(/isolated frozen Gateway/u);
    expect(() =>
      validateGooglePlanMockQa(
        summary,
        { ...proof, executionBoundary: "isolated-frozen-gateway" },
        "success",
        sha,
        hosted,
      ),
    ).not.toThrow();
  });

  it("rejects a failed process, skipped scenario, or wrong candidate despite an otherwise valid receipt", () => {
    expect(() => validateGooglePlanMockQa(summary, proof, "success", sha)).not.toThrow();
    expect(() => validateGooglePlanMockQa(summary, proof, "failure", sha)).toThrow(
      /did not succeed/u,
    );
    expect(() =>
      validateGooglePlanMockQa(
        { ...summary, scenarios: [{ status: "skip" }] },
        proof,
        "success",
        sha,
      ),
    ).toThrow(/required scenario/u);
    expect(() =>
      validateGooglePlanMockQa(summary, { ...proof, candidateSha: "b".repeat(40) }, "success", sha),
    ).toThrow(/another revision/u);
    expect(() =>
      validateGooglePlanMockQa(summary, { ...proof, unexpectedRequests: 1 }, "success", sha),
    ).toThrow(/incomplete/u);
  });
});

describe("exact-Q beta Google plan qualification policy", () => {
  const gate = "Verify mock Google AI Ultra OAuth QA";
  const policy = JSON.parse(
    readFileSync("scripts/lib/release-qualification-coverage.json", "utf8"),
  );
  const { betaRequiredJobs: _newRequirements, ...historicalQ } = policy;
  const resolve = (source: unknown, release_profile: string) =>
    resolveQualificationCoverage(source, {
      release_profile,
      mode: "both",
      rerun_group: "all",
      trusted_workflow_json: "{}",
    });
  const requiredJobs = (source: unknown, profile: string) =>
    resolve(source, profile).children.find((child) => child.key === "releaseChecksIndependent")!
      .requiredJobs;

  it("requires the workflow job in new beta evidence but never retrofits historical Q", () => {
    const verifier = { name: "Verify release checks", status: "completed", conclusion: "success" };
    const jobs = requiredJobs(policy, "beta");
    expect(jobs).toEqual([verifier.name, gate]);
    expect(requiredJobs(historicalQ, "beta")).toEqual([verifier.name]);
    expect(() =>
      validateQualificationJobs([verifier], requiredJobs(historicalQ, "beta")),
    ).not.toThrow();
    expect(() => validateQualificationJobs([verifier], jobs)).toThrow(gate);
    expect(() =>
      validateQualificationJobs(
        [verifier, { ...verifier, name: gate, conclusion: "skipped" }],
        jobs,
      ),
    ).toThrow(gate);
    expect(() =>
      validateQualificationJobs([verifier, { ...verifier, name: gate }], jobs),
    ).not.toThrow();
  });

  it.each(["stable", "full"])("does not add the mock requirement to %s Q", (profile) => {
    expect(requiredJobs(policy, profile)).toEqual(requiredJobs(historicalQ, profile));
    expect(requiredJobs(policy, profile)).not.toContain(gate);
  });
});

describe("Google plan QA process dispatch", () => {
  const fixture = { origin: "http://127.0.0.1:9876", refreshToken: "mock-refresh-qa" };
  const refreshForm = (refresh_token: string) =>
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token,
      client_id: "original-client",
      client_secret: "original-secret",
    });
  it("does not dispatch real grants, arbitrary URLs, or a bearer not issued by the fixture refresh", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const record = vi.fn();
    const route = createGooglePlanFixtureFetch({ ...fixture, record, fetchImpl });
    expect(() =>
      createGooglePlanFixtureFetch({
        ...fixture,
        origin: "http://localhost:9876",
        record,
        fetchImpl,
      }),
    ).toThrow(/numeric loopback/u);
    await expect(
      route(GOOGLE_PLAN_TOKEN_URL, {
        method: "POST",
        headers: { dpop: "proof" },
        body: refreshForm("real-token"),
      }),
    ).rejects.toThrow(/blocked/u);
    await expect(
      route(GOOGLE_PLAN_INTERACTIONS_URL, {
        method: "POST",
        headers: { authorization: "Bearer mock-access-unissued" },
      }),
    ).rejects.toThrow(/blocked/u);
    await expect(
      route("https://generativelanguage.googleapis.com/v1beta/interactions", { method: "POST" }),
    ).rejects.toThrow(/blocked/u);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(record.mock.calls).toEqual([["unexpected"], ["unexpected"], ["unexpected"]]);
  });
  it("forwards only mock identity, scopes the fresh bearer and forbids redirects", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "mock-access-qa" }))
      .mockResolvedValueOnce(new Response("ok"));
    const record = vi.fn();
    const route = createGooglePlanFixtureFetch({ ...fixture, record, fetchImpl });
    await route(GOOGLE_PLAN_TOKEN_URL, {
      method: "POST",
      headers: { dpop: "proof" },
      body: refreshForm(fixture.refreshToken),
    });
    await route(GOOGLE_PLAN_INTERACTIONS_URL, {
      method: "POST",
      headers: { authorization: "Bearer mock-access-qa" },
      body: JSON.stringify({ input: GOOGLE_PLAN_QA_PROMPT }),
    });
    expect(
      fetchImpl.mock.calls.map(([url, init]) => [
        url instanceof URL ? url.href : url,
        init?.redirect,
      ]),
    ).toEqual([
      [fixture.origin + "/token", "error"],
      [fixture.origin + "/v1beta/interactions:createPerUserQuota", "error"],
    ]);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toEqual(
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: fixture.refreshToken,
        client_id: "qa-google-plan-client",
      }),
    );
    expect(record.mock.calls).toEqual([["refresh-ok"], ["plan-turn-ok"]]);
  });
});

describe("trusted Google plan refresh observer", () => {
  it.each([false, true])(
    "rejects only the extra failed refresh (extra failure: %s)",
    async (extraFailure) => {
      const refreshToken = "mock-refresh-qa";
      const upstream = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 400, headers: { "dpop-nonce": "fixture-nonce" } }),
        );
      if (extraFailure) upstream.mockResolvedValueOnce(new Response(null, { status: 400 }));
      upstream.mockResolvedValueOnce(Response.json({ access_token: "mock-access-qa" }));
      upstream.mockResolvedValueOnce(Response.json({ outputs: [] }));
      const observer = await startGooglePlanObserver({
        origin: "http://127.0.0.1:9876",
        refreshToken,
        fetchImpl: upstream,
      });
      try {
        const refresh = () =>
          fetch(observer.origin + "/token", {
            method: "POST",
            headers: { dpop: "fixture-proof" },
            body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
          });
        const initial = await refresh();
        expect(initial.headers.get("dpop-nonce")).toBe("fixture-nonce");
        await initial.arrayBuffer();
        if (extraFailure) {
          const rejected = await refresh();
          expect(rejected.status).toBe(400);
          expect(rejected.headers.has("dpop-nonce")).toBe(false);
          await rejected.arrayBuffer();
        }
        const accepted = await refresh();
        expect(accepted.ok).toBe(true);
        await accepted.arrayBuffer();
        const turn = await fetch(observer.origin + new URL(GOOGLE_PLAN_INTERACTIONS_URL).pathname, {
          method: "POST",
          headers: { authorization: "Bearer mock-access-qa", "content-type": "application/json" },
          body: JSON.stringify({ input: GOOGLE_PLAN_QA_PROMPT }),
        });
        expect(turn.ok).toBe(true);
        await turn.arrayBuffer();
        const events = observer.readEvents();
        expect(events.filter((event) => event === "refresh-attempt")).toHaveLength(
          extraFailure ? 3 : 2,
        );
        expect(events.at(-1)).toBe("plan-turn-ok");
        if (extraFailure) {
          expect(() => summarizeGooglePlanWireEvents(events)).toThrow(
            /exactly one challenged refresh/u,
          );
        } else {
          expect(summarizeGooglePlanWireEvents(events)).toEqual({
            refreshRequests: 2,
            planTurns: 1,
            unexpectedRequests: 0,
          });
        }
      } finally {
        await observer.close();
      }
    },
  );
});
