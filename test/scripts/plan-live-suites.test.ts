import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLiveSuitePlan } from "../../scripts/plan-live-suites.mts";
import { selectFrozenCodexLiveSuites } from "../../scripts/resolve-frozen-codex-live-suite.mjs";
import { parseLiveSuiteOptions } from "../e2e/qa-lab/runtime/live-suite.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { liveSuiteOptions } from "./live-suite-options.test-support.ts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Options = Parameters<typeof createLiveSuitePlan>[0];

function plan(overrides: Partial<Options> = {}) {
  return createLiveSuitePlan({
    includeLiveSuites: true,
    includeRepoE2e: true,
    liveModelProviders: "",
    liveModelsOnly: false,
    liveSuiteFilter: "",
    prepareOnly: false,
    releaseProfile: "full",
    ...overrides,
  });
}

describe("live suite plan", () => {
  it.each([
    ["beta", 4, 0, 2],
    ["minimum", 4, 0, 2],
    ["stable", 15, 0, 15],
    ["full", 28, 8, 25],
  ])("selects the %s profile", (releaseProfile, native, media, docker) => {
    const selected = plan({ releaseProfile });
    expect([selected.native.length, selected.media.length, selected.docker.length]).toEqual([
      native,
      media,
      docker,
    ]);
  });

  it("selects nothing when live suites do not execute", () => {
    for (const overrides of [{ includeLiveSuites: false }, { prepareOnly: true }]) {
      expect(plan({ includeRepoE2e: false, ...overrides })).toEqual({
        native: [],
        media: [],
        docker: [],
        gateway: [],
        runtime: [],
        openshell: [],
      });
    }
  });

  it("limits model sweeps to the requested providers", () => {
    const models = (overrides: Partial<Options>) =>
      plan({ liveModelsOnly: true, ...overrides }).docker.map((row) => row.suite_id);
    expect(models({ releaseProfile: "beta" })).toEqual(["live-models-openai-docker"]);
    expect(models({ releaseProfile: "beta", liveModelProviders: "OpenCode, xai" })).toEqual([
      "live-models-opencode-go-docker",
      "live-models-xai-docker",
    ]);
    expect(models({ releaseProfile: "beta", liveModelProviders: "all" })).toHaveLength(10);
    expect(() => models({ liveModelProviders: "nope" })).toThrow(
      "Unknown live model provider 'nope'",
    );
  });

  it("keeps frozen Codex admission aligned with the scheduled Codex suites", () => {
    for (const releaseProfile of ["beta", "minimum", "stable", "full"]) {
      for (const filter of ["", "live-codex-harness-docker", "live-codex-harness-gpt56-docker"]) {
        const scheduled = () =>
          plan({ releaseProfile, liveSuiteFilter: filter })
            .docker.map((row) => row.suite_id)
            .filter((id) => id.startsWith("live-codex-harness"));
        const admitted = selectFrozenCodexLiveSuites({ filter, releaseProfile });
        if (admitted.length === 0 && filter) {
          expect(scheduled).toThrow("does not match any runnable suite");
        } else {
          expect(admitted.toSorted()).toEqual(scheduled().toSorted());
        }
      }
    }
  });

  it("accepts every selected suite and group as a focused filter", () => {
    for (const releaseProfile of ["beta", "minimum", "stable", "full"]) {
      const selected = plan({ releaseProfile });
      for (const { suite_id: id } of [...selected.native, ...selected.media, ...selected.docker]) {
        const focused = plan({ releaseProfile, liveSuiteFilter: id });
        expect(
          [...focused.native, ...focused.media, ...focused.docker].map((row) => row.suite_id),
        ).toEqual([id]);
      }
    }
    for (const [filter, count] of [
      ["native-live-src-gateway-profiles-anthropic", 2],
      ["native-live-src-gateway-profiles-opencode-go", 4],
      ["native-live-extensions-media-video", 4],
      ["live-gateway-advisory-docker", 3],
      ["live-codex-harness-gpt56-docker", 3],
      ["docker-live-models", 10],
    ] as const) {
      const focused = plan({ liveSuiteFilter: filter });
      expect([...focused.native, ...focused.media, ...focused.docker], filter).toHaveLength(count);
    }
    expect(plan({ liveSuiteFilter: "openshell-e2e" })).toEqual({
      native: [],
      media: [],
      docker: [],
      gateway: [],
      runtime: [],
      openshell: [expect.objectContaining({ suite_id: "openshell-e2e", timeout_minutes: 60 })],
    });
    expect(
      plan({ includeLiveSuites: false, includeRepoE2e: true }).openshell.map((row) => row.suite_id),
    ).toEqual(["openshell-e2e"]);
    expect(plan({ includeRepoE2e: false }).openshell).toEqual([]);
    expect(liveSuiteOptions("openshell-e2e")).toMatchObject({
      script: "scripts/e2e/openshell-e2e.sh",
      providerMode: "mock-openai",
      env: { OPENCLAW_E2E_WORKERS: "1", OPENCLAW_VITEST_MAX_WORKERS: "1" },
    });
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
      ...plan().docker,
      ...plan({ releaseProfile: "stable" }).native,
      ...plan({ releaseProfile: "stable" }).docker,
    ]) {
      expect(liveSuiteOptions(id).scenarioId).toBe(id);
    }
    expect(liveSuiteOptions("native-live-test")).toMatchObject({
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
    expect(liveSuiteOptions("native-live-src-gateway-profiles-deepseek").env).toEqual({
      OPENCLAW_LIVE_GATEWAY_PROVIDERS: "deepseek",
      OPENCLAW_LIVE_GATEWAY_MODELS: "deepseek/deepseek-v4-flash,deepseek/deepseek-v4-pro",
    });
    expect(liveSuiteOptions("native-live-src-agents").env).toEqual({
      OPENCLAW_LIVE_RETAINED_CHILD: "1",
      OPENCLAW_LIVE_OPENAI_COMPACTION: "1",
      OPENCLAW_LIVE_OPENAI_COMPACTION_FULL: "0",
    });
    expect(liveSuiteOptions("native-live-src-agents-zai-coding").env).toEqual({
      ZAI_CODING_LIVE_TEST: "1",
    });
    for (const id of ["core", "backends"]) {
      expect(liveSuiteOptions(`native-live-src-gateway-${id}`).env).toEqual({
        OPENCLAW_LIVE_CODEX_HARNESS: "1",
        OPENCLAW_LIVE_CODEX_HARNESS_AUTH: "api-key",
      });
    }
    expect(liveSuiteOptions("native-live-src-infra").env).toEqual({
      OPENCLAW_LIVE_APNS_REACHABILITY: "1",
      OPENCLAW_LIVE_SESSION_EVENT_WAKE: "1",
    });
    expect(liveSuiteOptions("live-cli-cache-docker")).toMatchObject({
      script: "scripts/test-live-cli-backend-docker.sh",
      env: {
        OPENCLAW_LIVE_CLI_BACKEND_MODEL: "claude-cli/claude-sonnet-4-6",
        OPENCLAW_LIVE_CLI_BACKEND_AUTH: "api-key",
        OPENCLAW_LIVE_CLI_BACKEND_CACHE_PROBE: "1",
      },
    });
    expect(liveSuiteOptions("live-cli-backend-docker").env).not.toHaveProperty(
      "OPENCLAW_LIVE_CLI_BACKEND_AUTH",
    );
    for (const [model, thinking] of [
      ["sol", "ultra"],
      ["terra", "ultra"],
      ["luna", "max"],
    ]) {
      expect(liveSuiteOptions(`live-codex-harness-gpt56-${model}-docker`).env).toMatchObject({
        OPENCLAW_LIVE_CODEX_HARNESS_AUTH: "api-key",
        OPENCLAW_LIVE_CODEX_HARNESS_TARGETS: `openai/gpt-5.6-${model}=${thinking}`,
      });
    }
    expect(liveSuiteOptions("live-models-moonshot-docker")).toMatchObject({
      script: "scripts/test-live-models-docker.sh",
      requiredCredentials: [["MOONSHOT_API_KEY", "KIMI_API_KEY"]],
      env: { OPENCLAW_LIVE_PROVIDERS: "moonshot", OPENCLAW_LIVE_MODELS: "modern" },
    });
    expect(liveSuiteOptions("live-cache")).toMatchObject({
      script: "scripts/e2e/live-cache-proofs.sh",
      requiredCredentials: [["OPENAI_API_KEY"], ["ANTHROPIC_API_KEY"]],
      env: { OPENCLAW_LIVE_CACHE_TEST: "1", OPENCLAW_LIVE_TEST: "1" },
    });
    for (const id of ["deepseek-glm", "smoke"]) {
      expect(
        liveSuiteOptions(`native-live-src-gateway-profiles-opencode-go-${id}`).env
          .OPENCLAW_LIVE_GATEWAY_MODELS,
      ).toBe("opencode-go/glm-5.3");
    }
    expect(
      parseLiveSuiteOptions(["--scenario", "a", "--shard", "b", "--artifact-base", "/tmp/live"], {
        OPENCLAW_QA_LIVE_SOURCE_ROOT: "/candidate",
      }).sourceRoot,
    ).toBe("/candidate");
  });

  it.each([
    ["nothing", 3, 0],
    ["cache-floors.vitest.json", 1, 23],
    ["anthropic-cache-live.mts", 2, 23],
    ["release prompt-prefix gate", 3, 23],
  ])("stops the live cache proofs when %s fails", (failing, commands, status) => {
    const root = tempDirs.make("live-cache-proofs-");
    const calls = path.join(root, "calls");
    writeFileSync(calls, "");
    const stub = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
[[ "$*" != *"$FAILING"* ]] || exit 23
`;
    for (const [name, body] of [
      ["pnpm", stub],
      ["node", stub],
      [
        "timeout",
        '#!/usr/bin/env bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n',
      ],
    ] as const) {
      writeFileSync(path.join(root, name), body, { mode: 0o755 });
    }
    const result = spawnSync("bash", [path.resolve("scripts/e2e/live-cache-proofs.sh")], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${root}:/usr/bin:/bin`,
        CALLS: calls,
        FAILING: failing,
        OPENCLAW_LIVE_SHARD_REPORT_DIR: path.join(root, "reports"),
      },
    });
    expect(result.status, result.stderr).toBe(status);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(commands);
  });

  it("plans every repository E2E shard once and selects them individually or by group", () => {
    const ids = (overrides: Partial<Options> = {}) => {
      const { gateway, runtime } = plan({ includeLiveSuites: false, ...overrides });
      return [gateway, runtime].map((rows) => rows.map((row) => row.suite_id));
    };
    const shards = (name: string) => [1, 2, 3, 4].map((shard) => `repo-e2e-${name}-${shard}`);
    expect(ids().map((rows) => rows.toSorted())).toEqual([
      shards("gateway"),
      ["repo-e2e-agent-plugin-gateway", ...shards("ui")],
    ]);
    expect(ids({ liveSuiteFilter: "repo-e2e-ui-3" })).toEqual([[], ["repo-e2e-ui-3"]]);
    expect(ids({ liveSuiteFilter: "repo-e2e-gateway" })[0]).toHaveLength(4);
    expect(ids({ includeLiveSuites: true, liveSuiteFilter: "live-cache" })).toEqual([[], []]);
    for (const [name, script] of [
      ["gateway", "test:e2e:gateway"],
      ["ui", "test:ui:e2e"],
    ]) {
      for (const shard of [1, 2, 3, 4]) {
        expect(liveSuiteOptions(`repo-e2e-${name}-${shard}`)).toMatchObject({
          packageScript: script,
          args: [`--shard=${shard}/4`],
        });
      }
    }
  });

  it.each([
    ["1", "repo-e2e-agent-plugin-gateway", 0, "skipped"],
    ["0", "repo-e2e-agent-plugin-gateway", 1, "fail"],
    ["1", "repo-e2e-gateway-1", 1, "fail"],
  ])(
    "reports a script missing from the target (omissions=%s, %s)",
    (allowed, id, status, outcome) => {
      const root = tempDirs.make("live-suite-omission-");
      writeFileSync(path.join(root, "package.json"), "{}");
      const { packageScript = "" } = liveSuiteOptions(id);
      const result = spawnSync(
        "node",
        [
          "--import",
          "tsx",
          "test/e2e/qa-lab/runtime/live-suite.ts",
          "--scenario",
          id,
          "--package-script",
          packageScript,
          "--artifact-base",
          path.join(root, "evidence"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: allowed,
            OPENCLAW_QA_LIVE_SOURCE_ROOT: root,
          },
        },
      );
      expect(result.status, result.stderr).toBe(status);
      const evidence = JSON.parse(
        readFileSync(path.join(root, "evidence/qa-evidence.json"), "utf8"),
      );
      expect(evidence.entries[0].result.status).toBe(outcome);
    },
  );
});
