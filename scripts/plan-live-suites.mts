import { appendFileSync } from "node:fs";
import { z } from "zod";
import { readQaScenarioPack } from "../extensions/qa-lab/src/scenario-catalog.ts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const LIVE_SUITE_PATH = "test/e2e/qa-lab/runtime/live-suite.ts";
const JOB_SETUP_MINUTES = 15;
const REPO_RUNNERS = new Set(["gateway", "runtime", "openshell"]);
const PROVIDER_ALIASES: Record<string, string> = {
  "open-router": "openrouter",
  opencode: "opencode-go",
};

const liveSuiteConfigSchema = z.object({
  liveRunner: z.enum(["native", "media", "docker", "gateway", "runtime", "openshell"]),
  provider: z.string().min(1).optional(),
  releaseProfiles: z.array(z.enum(["beta", "minimum", "stable", "full"])).min(1),
  suiteGroup: z.string().min(1).optional(),
});

type LiveRunner = z.infer<typeof liveSuiteConfigSchema>["liveRunner"];

type LiveSuiteOptions = {
  includeLiveSuites: boolean;
  includeRepoE2e: boolean;
  liveModelProviders: string;
  liveModelsOnly: boolean;
  liveSuiteFilter: string;
  prepareOnly: boolean;
  releaseProfile: string;
};

function liveSuites() {
  return readQaScenarioPack().scenarios.flatMap((scenario) => {
    const { execution } = scenario;
    if (execution.kind !== "script" || execution.path !== LIVE_SUITE_PATH) {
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

function requestedProviders(raw: string, known: Set<string>) {
  const requested = raw
    .toLowerCase()
    .split(/[\s,]+/u)
    .filter(Boolean)
    .map((provider) => PROVIDER_ALIASES[provider] ?? provider);
  if (requested.length === 0) {
    return undefined;
  }
  if (requested.length === 1 && requested[0] === "all") {
    return known;
  }
  const unknown = requested.filter((provider) => !known.has(provider));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown live model provider '${unknown[0]}'. Expected one of: ${[...known].join(" ")}`,
    );
  }
  return new Set(requested);
}

export function createLiveSuitePlan(options: LiveSuiteOptions) {
  const { liveSuiteFilter: filter, releaseProfile } = options;
  const suites = liveSuites().filter((suite) =>
    REPO_RUNNERS.has(suite.liveRunner) ? options.includeRepoE2e : options.includeLiveSuites,
  );
  const providers = requestedProviders(
    options.includeLiveSuites ? options.liveModelProviders : "",
    new Set(suites.flatMap((suite) => suite.provider ?? [])),
  );
  const runnable = suites.filter((suite) => {
    if (suite.provider && providers) {
      return providers.has(suite.provider);
    }
    return (
      (suite.provider !== undefined ||
        REPO_RUNNERS.has(suite.liveRunner) ||
        !options.liveModelsOnly) &&
      suite.releaseProfiles.some((profile) => profile === releaseProfile)
    );
  });
  if (filter) {
    const ids = new Set(
      runnable.flatMap((suite) => [suite.row.suite_id, suite.suiteGroup ?? []].flat()),
    );
    if (!ids.has(filter)) {
      throw new Error(
        `live_suite_filter '${filter}' does not match any runnable suite for release_test_profile='${releaseProfile}' and the selected include flags. Runnable suites: ${[...ids].join(" ") || "none"}`,
      );
    }
  }
  const select = (runner: LiveRunner) =>
    runnable
      .filter(
        (suite) =>
          !options.prepareOnly &&
          suite.liveRunner === runner &&
          (!filter || suite.row.suite_id === filter || suite.suiteGroup === filter),
      )
      .map((suite) => suite.row);
  return {
    native: select("native"),
    media: select("media"),
    docker: select("docker"),
    gateway: select("gateway"),
    runtime: select("runtime"),
    openshell: select("openshell"),
  };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const { env } = process;
  const plan = createLiveSuitePlan({
    includeLiveSuites: env.INCLUDE_LIVE_SUITES === "true",
    includeRepoE2e: env.INCLUDE_REPO_E2E === "true",
    liveModelProviders: env.LIVE_MODEL_PROVIDERS ?? "",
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
