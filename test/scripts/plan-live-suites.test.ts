import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readQaScenarioPack } from "../../extensions/qa-lab/test-api.js";
import { createLiveSuitePlan } from "../../scripts/plan-live-suites.mts";
import { selectFrozenCodexLiveSuites } from "../../scripts/resolve-frozen-codex-live-suite.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { liveSuiteOptions } from "./live-suite-options.test-support.ts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Options = Parameters<typeof createLiveSuitePlan>[0];

function plan(overrides: Partial<Options> = {}) {
  return createLiveSuitePlan({ releaseProfile: "full", scenarios: "", ...overrides });
}

function ids(overrides: Partial<Options> = {}) {
  return Object.values(plan(overrides)).flatMap((rows) => rows.map((row) => row.suite_id));
}

describe("live suite plan", () => {
  it.each([
    ["beta", 4, 0, 2, 10],
    ["minimum", 4, 0, 2, 10],
    ["stable", 15, 0, 15, 10],
    ["full", 28, 8, 25, 10],
  ])("selects the %s profile", (releaseProfile, native, media, docker, repository) => {
    const selected = plan({ releaseProfile });
    expect([selected.native.length, selected.media.length, selected.docker.length]).toEqual([
      native,
      media,
      docker,
    ]);
    expect([...selected.gateway, ...selected.runtime, ...selected.openshell]).toHaveLength(
      repository,
    );
  });

  it("keeps frozen Codex admission aligned with the scheduled Codex suites", () => {
    for (const releaseProfile of ["beta", "minimum", "stable", "full"]) {
      for (const scenarios of [
        "",
        "live-cache",
        "live-codex-harness-docker",
        "live-codex-harness-gpt56-sol-docker, live-codex-harness-gpt56-luna-docker",
      ]) {
        expect(selectFrozenCodexLiveSuites({ scenarios, releaseProfile }).toSorted()).toEqual(
          ids({ releaseProfile, scenarios })
            .filter((id) => id.startsWith("live-codex-harness"))
            .toSorted(),
        );
      }
    }
  });

  it("runs exactly the requested scenarios, whatever the release profile", () => {
    for (const id of ids()) {
      expect(ids({ releaseProfile: "beta", scenarios: id })).toEqual([id]);
    }
    expect(
      ids({ scenarios: "live-models-xai-docker,\nrepo-e2e-ui-3 openshell-e2e" }).toSorted(),
    ).toEqual(["live-models-xai-docker", "openshell-e2e", "repo-e2e-ui-3"]);
    expect(plan({ scenarios: "openshell-e2e" }).openshell).toEqual([
      expect.objectContaining({ suite_id: "openshell-e2e", timeout_minutes: 60 }),
    ]);
    expect(liveSuiteOptions("openshell-e2e")).toMatchObject({
      script: "scripts/e2e/openshell-e2e.sh",
      providerMode: "mock-openai",
      env: { OPENCLAW_E2E_WORKERS: "1", OPENCLAW_VITEST_MAX_WORKERS: "1" },
    });
  });

  it.each([
    [{ scenarios: "unknown-live-suite" }, "Unknown QA Lab live suites: unknown-live-suite."],
    [{ scenarios: "live-cache unknown-live-suite" }, "Unknown QA Lab live suites"],
    [{ scenarios: " , " }, "scenarios must contain at least one QA Lab live suite"],
    [{ releaseProfile: "nope" }, "release profile must be one of"],
  ])("rejects selection %o", (overrides, message) => {
    expect(() => plan(overrides)).toThrow(message);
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
        OPENCLAW_LIVE_KNOWLEDGE_SCRIBE_MODEL: "openai/gpt-5.6-luna",
        OPENCLAW_LIVE_KNOWLEDGE_RESTART_MODEL: "openai/gpt-5.6-luna",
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
      liveSuiteOptions("native-live-test", { OPENCLAW_QA_LIVE_SOURCE_ROOT: "/candidate" })
        .sourceRoot,
    ).toBe("/candidate");
  });

  it("reads the settings of every live suite in the catalog", () => {
    const suites = readQaScenarioPack().scenarios.filter(
      ({ execution }) =>
        execution.kind === "script" && execution.path === "test/e2e/qa-lab/runtime/live-suite.ts",
    );
    expect(suites.length).toBeGreaterThan(70);
    for (const { id } of suites) {
      const { packageScript, script, shard } = liveSuiteOptions(id);
      expect([packageScript, script, shard].filter(Boolean), id).toHaveLength(1);
    }
    expect(liveSuiteOptions("native-live-src-agents").shard).toBe("native-live-src-agents");
    expect(liveSuiteOptions("native-live-src-gateway-profiles-openai").shard).toBe(
      "native-live-src-gateway-profiles",
    );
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

  it("plans every repository E2E shard once", () => {
    const { gateway, runtime } = plan();
    const shards = (name: string) => [1, 2, 3, 4].map((shard) => `repo-e2e-${name}-${shard}`);
    expect([gateway, runtime].map((rows) => rows.map((row) => row.suite_id).toSorted())).toEqual([
      shards("gateway"),
      ["repo-e2e-agent-plugin-gateway", ...shards("ui")],
    ]);
    expect(plan().runtime.filter((row) => "ui_overflow" in row)).toEqual([
      expect.objectContaining({
        suite_id: "repo-e2e-agent-plugin-gateway",
        ui_overflow: "repo-e2e-ui-overflow",
      }),
    ]);
    expect(liveSuiteOptions("repo-e2e-ui-overflow")).toMatchObject({
      scenarioId: "repo-e2e-ui-overflow",
      packageScript: "test:ui:e2e",
      args: ["--shard=5/5"],
      env: { OPENCLAW_FRV_UI_E2E_OVERFLOW: "1" },
    });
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
      const evidence = path.join(root, "evidence");
      const result = spawnSync(
        "node",
        ["--import", "tsx", "test/e2e/qa-lab/runtime/live-suite.ts"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: allowed,
            OPENCLAW_QA_LIVE_SOURCE_ROOT: root,
            OPENCLAW_QA_SCENARIO_ID: id,
            OPENCLAW_QA_SCENARIO_OUTPUT_DIR: evidence,
          },
        },
      );
      expect(result.status, result.stderr).toBe(status);
      const summary = JSON.parse(readFileSync(path.join(evidence, "qa-evidence.json"), "utf8"));
      expect(summary.entries[0].result.status).toBe(outcome);
    },
  );
});
