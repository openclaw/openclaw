import { appendFileSync } from "node:fs";
import { z } from "zod";
import { qaReleaseProfile, qaReleaseProfiles } from "../extensions/qa-lab/src/release-profiles.ts";
import { readQaScenarioPack } from "../extensions/qa-lab/src/scenario-catalog.ts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const LIVE_SUITE_PATH = "test/e2e/qa-lab/runtime/live-suite.ts";
const JOB_SETUP_MINUTES = 15;

const liveSuiteConfigSchema = z.object({
  liveRunner: z.enum(["native", "media", "docker", "gateway", "runtime", "openshell"]),
});

type LiveRunner = z.infer<typeof liveSuiteConfigSchema>["liveRunner"];

type LiveSuiteOptions = {
  releaseProfile: string;
  scenarios: string;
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

export function createLiveSuitePlan({ releaseProfile, scenarios }: LiveSuiteOptions) {
  const suites = liveSuites();
  const requested = new Set(scenarios.split(/[\s,]+/u).filter(Boolean));
  if (scenarios && requested.size === 0) {
    throw new Error("scenarios must contain at least one QA Lab live suite");
  }
  const profile = qaReleaseProfile(releaseProfile);
  const known = new Set(Object.values(qaReleaseProfiles).flatMap((entry) => entry.suites));
  const available = new Set(suites.map((suite) => suite.row.suite_id));
  for (const id of [...known, profile.uiOverflow.scenario]) {
    if (!available.has(id)) {
      throw new Error(`Missing QA Lab live suite: ${id}`);
    }
  }
  const unknown = [...requested].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown QA Lab live suites: ${unknown.join(" ")}. Available: ${[...known].join(" ")}`,
    );
  }
  const ids = requested.size ? requested : new Set(profile.suites);
  const selected = suites.filter((suite) => ids.has(suite.row.suite_id));
  if (selected.length === 0) {
    throw new Error(`release profile '${releaseProfile}' selects no QA Lab live suites`);
  }
  const select = (runner: LiveRunner) =>
    selected
      .filter((suite) => suite.liveRunner === runner)
      .map(({ row }) =>
        row.suite_id === profile.uiOverflow.parent
          ? Object.assign({}, row, { ui_overflow: profile.uiOverflow.scenario })
          : row,
      );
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
    releaseProfile: env.RELEASE_TEST_PROFILE || "stable",
    scenarios: env.SCENARIOS ?? "",
  });
  const output = Object.entries(plan)
    .map(([runner, rows]) => `live_${runner}_suites=${JSON.stringify(rows)}\n`)
    .join("");
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, output);
  }
  process.stdout.write(output);
}
