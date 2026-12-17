import { describe, expect, it } from "vitest";
import { readQaScenarioById } from "../../extensions/qa-lab/test-api.js";
import { createLiveSuitePlan } from "../../scripts/plan-live-suites.mts";
import { parseLiveShardOptions } from "../e2e/qa-lab/runtime/live-shard.ts";

type Options = Parameters<typeof createLiveSuitePlan>[0];

function plan(overrides: Partial<Options> = {}) {
  return createLiveSuitePlan({
    includeLiveSuites: true,
    includeRepoE2e: true,
    liveModelsOnly: false,
    liveSuiteFilter: "",
    prepareOnly: false,
    releaseProfile: "full",
    ...overrides,
  });
}

function shardOptions(scenarioId: string) {
  const { execution } = readQaScenarioById(scenarioId);
  if (execution.kind !== "script") {
    throw new Error(`${scenarioId} is not a script scenario`);
  }
  return parseLiveShardOptions(
    (execution.args ?? []).map((arg) => arg.replace("${outputDir}", "/tmp/live")),
    {},
  );
}

describe("live suite plan", () => {
  it.each([
    ["beta", 3, 0],
    ["minimum", 3, 0],
    ["stable", 14, 0],
    ["full", 27, 8],
  ])("selects the %s profile", (releaseProfile, native, media) => {
    const selected = plan({ releaseProfile });
    expect([selected.native.length, selected.media.length]).toEqual([native, media]);
  });

  it("selects nothing when live suites do not execute", () => {
    for (const overrides of [
      { includeLiveSuites: false },
      { liveModelsOnly: true },
      { prepareOnly: true },
    ]) {
      expect(plan(overrides)).toEqual({ native: [], media: [] });
    }
  });

  it("accepts every selected suite and group as a focused filter", () => {
    for (const releaseProfile of ["beta", "minimum", "stable", "full"]) {
      const selected = plan({ releaseProfile });
      for (const { suite_id: id } of [...selected.native, ...selected.media]) {
        const focused = plan({ releaseProfile, liveSuiteFilter: id });
        expect([...focused.native, ...focused.media].map((row) => row.suite_id)).toEqual([id]);
      }
    }
    for (const [filter, count] of [
      ["native-live-src-gateway-profiles-anthropic", 2],
      ["native-live-src-gateway-profiles-opencode-go", 4],
      ["native-live-extensions-media-video", 4],
    ] as const) {
      const focused = plan({ liveSuiteFilter: filter });
      expect([...focused.native, ...focused.media], filter).toHaveLength(count);
    }
    for (const filter of ["openshell-e2e", "live-cache", "docker-live-models"]) {
      expect(plan({ liveSuiteFilter: filter })).toEqual({ native: [], media: [] });
    }
  });

  it.each<Partial<Options> & { liveSuiteFilter: string }>([
    { liveSuiteFilter: "native-live-src-gateway-profiles-opencode-go-unknown" },
    { liveSuiteFilter: "unknown-live-suite" },
    { liveSuiteFilter: "native-live-extensions-media-video-a", releaseProfile: "beta" },
    { liveSuiteFilter: "native-live-extensions-media-video-a", liveModelsOnly: true },
    {
      liveSuiteFilter: "native-live-src-gateway-profiles-opencode-go-kimi",
      releaseProfile: "stable",
    },
    {
      liveSuiteFilter: "native-live-src-gateway-profiles-opencode-go-kimi",
      includeLiveSuites: false,
    },
    { liveSuiteFilter: "openshell-e2e", includeRepoE2e: false },
    { liveSuiteFilter: "docker-live-models", includeLiveSuites: false },
  ])("rejects unavailable filter %o", (overrides) => {
    expect(() => plan(overrides)).toThrow(
      `live_suite_filter '${overrides.liveSuiteFilter}' does not match any runnable suite`,
    );
  });

  it("binds each scenario to its shard, settings and source checkout", () => {
    for (const { suite_id: id } of [
      ...plan().native,
      ...plan().media,
      ...plan({ releaseProfile: "stable" }).native,
    ]) {
      expect(shardOptions(id).scenarioId).toBe(id);
    }
    expect(shardOptions("native-live-test")).toMatchObject({
      shard: "native-live-test",
      env: {
        OPENCLAW_LIVE_CODEX_NODE_EXEC_TIMEOUT: "1",
        OPENCLAW_LIVE_CODEX_GOAL_RESUME: "1",
        OPENCLAW_LIVE_OWNER_ASSIGNMENT: "1",
        OPENCLAW_LIVE_RESEARCH_ACCEPTANCE: "1",
        OPENCLAW_LIVE_CODEX_HARNESS_AUTH: "api-key",
        OPENCLAW_LIVE_CODEX_HARNESS_MODEL: "openai/gpt-5.6-luna",
      },
    });
    expect(shardOptions("native-live-src-gateway-profiles-deepseek").env).toEqual({
      OPENCLAW_LIVE_GATEWAY_PROVIDERS: "deepseek",
      OPENCLAW_LIVE_GATEWAY_MODELS: "deepseek/deepseek-v4-flash,deepseek/deepseek-v4-pro",
    });
    expect(shardOptions("native-live-src-agents").env).toEqual({
      OPENCLAW_LIVE_RETAINED_CHILD: "1",
      OPENCLAW_LIVE_OPENAI_COMPACTION: "1",
      OPENCLAW_LIVE_OPENAI_COMPACTION_FULL: "0",
    });
    expect(shardOptions("native-live-src-agents-zai-coding").env).toEqual({
      ZAI_CODING_LIVE_TEST: "1",
    });
    for (const id of ["core", "backends"]) {
      expect(shardOptions(`native-live-src-gateway-${id}`).env).toEqual({
        OPENCLAW_LIVE_CODEX_HARNESS: "1",
        OPENCLAW_LIVE_CODEX_HARNESS_AUTH: "api-key",
      });
    }
    expect(shardOptions("native-live-src-infra").env).toEqual({
      OPENCLAW_LIVE_APNS_REACHABILITY: "1",
      OPENCLAW_LIVE_SESSION_EVENT_WAKE: "1",
    });
    for (const id of ["deepseek-glm", "smoke"]) {
      expect(
        shardOptions(`native-live-src-gateway-profiles-opencode-go-${id}`).env
          .OPENCLAW_LIVE_GATEWAY_MODELS,
      ).toBe("opencode-go/glm-5.3");
    }
    expect(
      parseLiveShardOptions(["--scenario", "a", "--shard", "b", "--artifact-base", "/tmp/live"], {
        OPENCLAW_QA_LIVE_SOURCE_ROOT: "/candidate",
      }).sourceRoot,
    ).toBe("/candidate");
  });
});
