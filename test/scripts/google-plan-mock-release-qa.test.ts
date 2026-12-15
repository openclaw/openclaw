import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveQaParityPackScenarioIds } from "../../extensions/qa-lab/src/agentic-parity.js";
import {
  startGooglePlanObserver,
  summarizeGooglePlanWireEvents,
} from "../../extensions/qa-lab/src/providers/mock-openai/google-plan-observer.mjs";
import {
  createGooglePlanFixtureFetch,
  GOOGLE_PLAN_INTERACTIONS_URL,
  GOOGLE_PLAN_QA_PROMPT,
  GOOGLE_PLAN_TOKEN_URL,
} from "../../extensions/qa-lab/src/providers/mock-openai/google-plan-wire.mjs";
import { readQaScenarioPack } from "../../extensions/qa-lab/src/scenario-catalog.js";
import { buildQaScenarioCommandSteps } from "../../extensions/qa-lab/src/test-file-scenario-runner-commands.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readWorkflow, runWorkflowShellScript } from "./ci-workflow.test-support.js";

const scenarioId = "google-ai-ultra-oauth";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Google plan QA in the standard parity suite", () => {
  it("selects one script and passes the chosen lane without a state path or fallback", () => {
    const scenarios = readQaScenarioPack().scenarios.filter(({ id }) =>
      id.startsWith("google-ai-ultra-oauth"),
    );
    expect(scenarios.map(({ id }) => id)).toEqual([scenarioId]);
    const scenario = scenarios[0];
    if (scenario?.execution.kind !== "script") {
      throw new Error("Missing canonical Google script");
    }
    for (const [providerMode, primaryModel] of [
      ["mock-openai", "openai/gpt-5.6-luna"],
      ["live-frontier", "google/gemini-3.5-flash-lite"],
    ]) {
      const [step] = buildQaScenarioCommandSteps(
        { ...scenario, execution: scenario.execution },
        {
          outputDir: ".artifacts/qa",
          repoRoot: process.cwd(),
          providerMode,
          primaryModel,
        },
      );
      expect(step?.args.slice(-4)).toEqual([
        "--provider-mode",
        providerMode,
        "--primary-model",
        primaryModel,
      ]);
      expect(step?.args.join(" ")).not.toContain("OPENCLAW_QA_GOOGLE_ULTRA_STATE_DIR");
    }
  });

  it.each([
    ["beta", "candidate", true, true],
    ["beta", "baseline", true, true],
    ["beta", "candidate", false, false],
    ["beta", "baseline", false, false],
    ["stable", "candidate", true, false],
    ["full", "baseline", true, false],
  ])(
    "selects the mock scenario for %s/%s (checkout supports it: %s) = %s",
    (profile, lane, capable, selected) => {
      const workflow = readWorkflow(".github/workflows/openclaw-release-checks.yml");
      const job = workflow.jobs?.qa_lab_parity_lane_release_checks;
      const run = job?.steps?.find((step) => step.id === "run_lane")?.run;
      expect(run).toBeDefined();
      expect(workflow.jobs).not.toHaveProperty("qa_google_plan_mock_release_checks");
      const result = runWorkflowShellScript('pnpm() { printf "%s\\n" "$@"; }\n' + run, {
        cwd: capable ? process.cwd() : tempDirs.make("old-beta-checkout-"),
        env: {
          QA_PARITY_LANE: lane,
          QA_RELEASE_PROFILE: profile,
          QA_PARITY_CONCURRENCY: "1",
          QA_PARITY_OUTPUT_DIR: lane,
          OPENCLAW_CI_OPENAI_MODEL: "openai/gpt-5.6-luna",
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const args = result.stdout.trim().split("\n");
      expect(args.slice(0, 7)).toEqual([
        "openclaw",
        "qa",
        "suite",
        "--provider-mode",
        "mock-openai",
        "--parity-pack",
        "agentic",
      ]);
      const scenarioIndex = args.indexOf("--scenario");
      const explicit = scenarioIndex < 0 ? [] : [args[scenarioIndex + 1]!];
      const scenarios = resolveQaParityPackScenarioIds({
        parityPack: "agentic",
        scenarioIds: explicit,
      });
      expect(scenarios.includes(scenarioId)).toBe(selected);
      expect(scenarios.filter((id) => id !== scenarioId)).toEqual(
        resolveQaParityPackScenarioIds({ parityPack: "agentic" }),
      );
    },
  );
});

describe("Google plan QA process dispatch", () => {
  it("fails closed when the mock Gateway preload has no fixture handoff", () => {
    const result = spawnSync(
      resolveTestNodeExecPath(),
      [
        "--import",
        "./extensions/qa-lab/src/providers/mock-openai/google-plan-preload.mjs",
        "--eval",
        'process.stdout.write("gateway-entry-ran")',
      ],
      { env: {}, encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Google plan QA preload is missing its fixture handoff");
    expect(result.stdout).not.toContain("gateway-entry-ran");
  });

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
