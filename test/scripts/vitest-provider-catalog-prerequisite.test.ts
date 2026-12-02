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
  {
    file: integrationFile,
    config: "test/vitest/vitest.agents-core.config.ts",
    build: "runtime",
  },
  {
    file: "src/agents/prepared-model-catalog-worker.oauth-peers.integration.test.ts",
    config: "test/vitest/vitest.infra.config.ts",
    build: "runtime",
  },
  {
    file: "test/openai-model-discovery-auth-order.test.ts",
    config: "test/vitest/vitest.infra.config.ts",
    build: "runtime",
  },
  { file: unitFile, config: "test/vitest/vitest.unit-fast.config.ts", build: undefined },
])("prepares only the selected provider runtime consumer: $file", ({ file, config, build }) => {
  const plans = buildVitestRunPlans([file]);
  expect(plans).toMatchObject([{ config, includePatterns: [file] }]);
  expect(listVitestRuntimeConsumerFiles([config]).includes(file)).toBe(build === "runtime");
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
