import { appendFileSync } from "node:fs";
import { z } from "zod";
import { readQaScenarioPack } from "../extensions/qa-lab/src/scenario-catalog.ts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { createReleaseWorkflowMatrixPlan } from "./plan-release-workflow-matrix.mjs";

const LIVE_SHARD_PATH = "test/e2e/qa-lab/runtime/live-shard.ts";
const JOB_SETUP_MINUTES = 15;

const liveSuiteConfigSchema = z.object({
  liveRunner: z.enum(["native", "media"]),
  releaseProfiles: z.array(z.enum(["beta", "minimum", "stable", "full"])).min(1),
  suiteGroup: z.string().min(1).optional(),
});

type LiveSuiteOptions = {
  includeLiveSuites: boolean;
  includeRepoE2e: boolean;
  liveModelsOnly: boolean;
  liveSuiteFilter: string;
  prepareOnly: boolean;
  releaseProfile: string;
};

function liveSuites() {
  return readQaScenarioPack().scenarios.flatMap((scenario) => {
    const { execution } = scenario;
    if (execution.kind !== "script" || execution.path !== LIVE_SHARD_PATH) {
      return [];
    }
    if (!execution.timeoutMs) {
      throw new Error(`live suite ${scenario.id} requires execution.timeoutMs`);
    }
    return [
      {
        ...liveSuiteConfigSchema.parse(execution.config),
        row: {
          suite_id: scenario.id,
          label: scenario.title,
          timeout_minutes: Math.ceil(execution.timeoutMs / 60_000) + JOB_SETUP_MINUTES,
        },
      },
    ];
  });
}

export function createLiveSuitePlan(options: LiveSuiteOptions) {
  const { liveSuiteFilter: filter, releaseProfile } = options;
  const runnable =
    options.includeLiveSuites && !options.liveModelsOnly
      ? liveSuites().filter((suite) =>
          suite.releaseProfiles.some((profile) => profile === releaseProfile),
        )
      : [];
  if (filter) {
    const docker = createReleaseWorkflowMatrixPlan({
      includeLiveSuites: options.includeLiveSuites,
      liveModelsOnly: options.liveModelsOnly,
      releaseProfile,
    }).liveDocker.matrix.include;
    const ids = new Set([
      ...(options.includeRepoE2e ? ["openshell-e2e"] : []),
      ...(options.includeLiveSuites ? ["docker-live-models"] : []),
      ...(options.includeLiveSuites && !options.liveModelsOnly ? ["live-cache"] : []),
      ...runnable.flatMap((suite) => [suite.row.suite_id, suite.suiteGroup ?? []].flat()),
      ...docker.flatMap((row) => [row.suite_id, row.suite_group ?? []].flat()),
    ]);
    if (!ids.has(filter)) {
      throw new Error(
        `live_suite_filter '${filter}' does not match any runnable suite for release_test_profile='${releaseProfile}' and the selected include flags. Runnable suites: ${[...ids].join(" ") || "none"}`,
      );
    }
  }
  const select = (runner: "native" | "media") =>
    runnable
      .filter(
        (suite) =>
          !options.prepareOnly &&
          suite.liveRunner === runner &&
          (!filter || suite.row.suite_id === filter || suite.suiteGroup === filter),
      )
      .map((suite) => suite.row);
  return { native: select("native"), media: select("media") };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const { env } = process;
  const plan = createLiveSuitePlan({
    includeLiveSuites: env.INCLUDE_LIVE_SUITES === "true",
    includeRepoE2e: env.INCLUDE_REPO_E2E === "true",
    liveModelsOnly: env.LIVE_MODELS_ONLY === "true",
    liveSuiteFilter: env.LIVE_SUITE_FILTER ?? "",
    prepareOnly: env.PREPARE_ONLY === "true",
    releaseProfile: env.RELEASE_TEST_PROFILE || "stable",
  });
  const output = Object.entries(plan)
    .map(([runner, rows]) => `live_${runner}_suites=${JSON.stringify(rows)}\n`)
    .join("");
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, output);
  }
  process.stdout.write(output);
}
