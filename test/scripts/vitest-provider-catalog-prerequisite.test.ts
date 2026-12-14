import { expect, it } from "vitest";
import {
  listVitestRuntimeConsumerFiles,
  resolveVitestPretestBuildMode,
} from "../../scripts/lib/vitest-build-prerequisites.mts";
import { resolveVitestRuntimeCliSelections } from "../../scripts/lib/vitest-runtime-selection.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";

const integrationFile = "src/agents/tool-surface-plan.provider-catalog.integration.test.ts";
const unitFile = "src/agents/tool-surface-plan.test.ts";

it.each([
  { file: integrationFile, build: "runtime" },
  { file: "src/agents/runtime-plugins.context-engine.integration.test.ts", build: "runtime" },
  {
    file: "src/agents/prepared-model-catalog-worker.oauth-peers.integration.test.ts",
    build: "runtime",
  },
  { file: "test/openai-model-discovery-auth-order.test.ts", build: "runtime" },
  { file: unitFile, build: undefined },
])("prepares only the selected runtime consumer: $file", ({ file, build }) => {
  const plans = buildVitestRunPlans([file]);
  expect(plans).toMatchObject([{ includePatterns: [file] }]);
  const configs = plans.map((plan) => plan.config);
  expect(listVitestRuntimeConsumerFiles(configs).includes(file)).toBe(build === "runtime");
  expect(
    resolveVitestPretestBuildMode(
      plans.map((plan) => ({ configs: [plan.config], includePatterns: plan.includePatterns })),
    ),
  ).toBe(build);
});

it("prepares the cold ClawRouter catalog E2E worker runtime", () => {
  expect(
    resolveVitestPretestBuildMode([
      {
        configs: ["test/vitest/vitest.e2e.config.ts"],
        includePatterns: ["src/agents/clawrouter-catalog-discovery.e2e.test.ts"],
      },
    ]),
  ).toBe("runtime");
});

it("prepares the selected built models CLI and excludes unrelated E2E files", () => {
  const config = "test/vitest/vitest.e2e.config.ts";
  const file = "test/cli-json-stdout.models.e2e.test.ts";
  expect(listVitestRuntimeConsumerFiles([config])).toContain(file);
  expect(resolveVitestPretestBuildMode([{ configs: [config], includePatterns: [file] }])).toBe(
    "runtime",
  );
  expect(
    resolveVitestPretestBuildMode([
      { configs: [config], includePatterns: ["test/cli-json-stdout.hooks.e2e.test.ts"] },
    ]),
  ).toBeUndefined();
});

it.each(["test/vitest/vitest.agents-core.config.ts", "test/vitest/vitest.agents.config.ts"])(
  "honors direct provider-runtime selection and exclusion in %s",
  (config) => {
    const selected = resolveVitestRuntimeCliSelections(config, ["run", integrationFile], {});
    expect(resolveVitestPretestBuildMode(selected)).toBe("runtime");
    const excluded = resolveVitestRuntimeCliSelections(
      config,
      [
        "run",
        integrationFile,
        "--exclude",
        "tool-surface-plan.provider-catalog.integration.test.ts",
      ],
      {},
    );
    expect(resolveVitestPretestBuildMode(excluded)).toBeUndefined();
  },
);
