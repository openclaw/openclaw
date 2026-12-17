import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { shellEscape as shellQuote } from "openclaw/plugin-sdk/string-normalization-runtime";
import { z } from "zod";
import { toRepoArtifactPath } from "./cli-paths.js";
import type { QaEvidenceOccurrence } from "./evidence-summary.js";
import type { QaSeedScenarioWithSource } from "./scenario-catalog.js";
import {
  formatQaScenarioCommandOutput,
  runQaScenarioCommandLifecycle,
  type QaScenarioCommandExecution,
} from "./test-file-scenario-command-lifecycle.js";

const QA_DOCKER_E2E_LANE_SCRIPT = "test/e2e/qa-lab/runtime/docker-e2e-lane.ts";
const DOCKER_CANDIDATE_ENV_KEY =
  /^(?:OPENCLAW_DOCKER_E2E_(?:SELECTED_SHA|REPO_ROOT|(?:BARE|FUNCTIONAL)_IMAGE)|OPENCLAW_CURRENT_PACKAGE_(?:TGZ|VERSION|SHA256)|OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_(?:DIR|CANDIDATE_VERSION|MANIFEST_SHA256))$/u;
const dockerRegistrySchema = z.strictObject({
  dir: z.string(),
  candidateVersion: z.string(),
  manifestSha256: z.string(),
});
const dockerPackageSchema = z.strictObject({
  path: z.string(),
  name: z.literal("openclaw"),
  version: z.string(),
  sha256: z.string(),
});
const dockerImageIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const dockerCandidateManifestSchema = z.strictObject({
  schema: z.literal("openclaw.qa-docker-candidate/v1"),
  schemaVersion: z.literal(1),
  sourceSha: z.string(),
  sourceRoot: z.string(),
  candidate: z
    .strictObject({
      package: dockerPackageSchema,
      registry: dockerRegistrySchema.nullable(),
    })
    .nullable(),
  images: z.strictObject({ bare: dockerImageIdSchema, functional: dockerImageIdSchema }).nullable(),
  upgradeBaseline: z.string().nullable(),
});

export type QaPreparedDockerEvidence = {
  origin: "checkout" | "supplied";
  receipt: QaEvidenceOccurrence["receipts"][number];
  environment: Readonly<Record<string, string>>;
};

function candidateEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        DOCKER_CANDIDATE_ENV_KEY.test(entry[0]) && entry[1] !== undefined,
    ),
  );
}

export function assertQaPreparedDockerEnvironment(
  prepared: QaPreparedDockerEvidence,
  env: NodeJS.ProcessEnv,
) {
  const actual = candidateEnvironment(env);
  const expected = prepared.environment;
  if (
    Object.keys(actual).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([key, value]) => actual[key] !== value)
  ) {
    throw new Error("Docker child environment differs from its prepared candidate");
  }
}

type QaDockerScenario = QaSeedScenarioWithSource & {
  execution: Extract<QaSeedScenarioWithSource["execution"], { kind: "script" }>;
};

type QaDockerBatchResult = {
  durationMs: number;
  failureMessage?: string;
  logPath: string;
  scenario: QaDockerScenario;
  status: "fail" | "pass" | "skipped";
};

export function dockerE2eLaneName(scenario: QaSeedScenarioWithSource) {
  const args = scenario.execution.kind === "script" ? scenario.execution.args : undefined;
  if (
    scenario.execution.kind !== "script" ||
    scenario.execution.path !== QA_DOCKER_E2E_LANE_SCRIPT ||
    args?.length !== 2 ||
    args[0] !== "--lane"
  ) {
    return undefined;
  }
  const laneName = args[1]?.trim();
  return laneName || undefined;
}

export function isDockerE2eScenario(
  scenario: QaSeedScenarioWithSource,
): scenario is QaDockerScenario {
  return dockerE2eLaneName(scenario) !== undefined;
}

export function dockerLaneName(scenario: QaSeedScenarioWithSource) {
  if (scenario.execution.kind !== "script") {
    return undefined;
  }
  return scenario.execution.dockerLane ?? dockerE2eLaneName(scenario);
}

export async function prepareDockerE2eEnvironment(params: {
  env: NodeJS.ProcessEnv;
  outputDir: string;
  repoRoot: string;
  scenarios: readonly QaSeedScenarioWithSource[];
  suppliedManifestPath?: string;
  onPrepared?: (evidence: QaPreparedDockerEvidence) => void;
}): Promise<Readonly<NodeJS.ProcessEnv> | undefined> {
  const laneNames = [
    ...new Set(params.scenarios.flatMap((scenario) => dockerLaneName(scenario) ?? [])),
  ];
  if (laneNames.length === 0) {
    return undefined;
  }
  const preparationId = randomUUID();
  const prepRoot = path.join(params.outputDir, "docker-candidate");
  await fs.mkdir(prepRoot, { recursive: true });
  const prepDir = path.join(prepRoot, preparationId);
  const manifestPath = path.join(prepDir, "manifest.json");
  const env = { ...params.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("OPENCLAW_DOCKER_ALL_") ||
      DOCKER_CANDIDATE_ENV_KEY.test(key) ||
      key === "DOCKER_E2E_LANES"
    ) {
      delete env[key];
    }
  }
  await fs.mkdir(prepDir);
  if (params.suppliedManifestPath) {
    await fs.copyFile(params.suppliedManifestPath, manifestPath);
  } else {
    const result = await runQaScenarioCommandLifecycle({
      command: process.execPath,
      args: ["scripts/test-docker-all.mjs", `--prepare-only=${manifestPath}`],
      cwd: params.repoRoot,
      env: {
        ...env,
        OPENCLAW_DOCKER_ALL_LANES: laneNames.join(","),
        OPENCLAW_DOCKER_ALL_LOG_DIR: prepDir,
        OPENCLAW_DOCKER_E2E_REPO_ROOT: params.repoRoot,
      },
    });
    if (result.exitCode !== 0) {
      throw new Error(
        result.failureMessage || result.stderr.trim() || "Docker candidate prep failed",
      );
    }
  }
  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = dockerCandidateManifestSchema.parse(JSON.parse(manifestBytes.toString()));
  const publish = (environment: Readonly<NodeJS.ProcessEnv>) => {
    params.onPrepared?.({
      origin: params.suppliedManifestPath ? "supplied" : "checkout",
      environment: Object.freeze(candidateEnvironment(environment)),
      receipt: {
        id: `docker-candidate:${preparationId}`,
        phase: "prepared",
        identity: {
          source: { ref: manifest.sourceSha, integrity: null },
          runtime: { id: null, version: null },
          package: manifest.candidate
            ? {
                kind: "npm-tarball",
                spec: manifest.candidate.package.name,
                version: manifest.candidate.package.version,
                integrity: `sha256:${manifest.candidate.package.sha256}`,
              }
            : null,
          protocol: null,
          accountRef: null,
          proofClass: null,
        },
        artifact: {
          kind: "docker-candidate",
          source: "script",
          path: toRepoArtifactPath(params.repoRoot, manifestPath),
          sha256: createHash("sha256").update(manifestBytes).digest("hex"),
        },
      },
    });
    return environment;
  };
  env.OPENCLAW_DOCKER_E2E_REPO_ROOT = manifest.sourceRoot;
  if (manifest.upgradeBaseline) {
    env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC = manifest.upgradeBaseline;
  }
  if (manifest.candidate === null) {
    if (params.suppliedManifestPath) {
      throw new Error("Supplied Docker candidate manifest does not contain a package");
    }
    return publish(Object.freeze(env));
  }
  const { package: packageCandidate, registry } = manifest.candidate;
  return publish(
    Object.freeze(
      Object.assign(env, {
        OPENCLAW_DOCKER_E2E_SELECTED_SHA: manifest.sourceSha,
        OPENCLAW_CURRENT_PACKAGE_TGZ: packageCandidate.path,
        OPENCLAW_CURRENT_PACKAGE_VERSION: packageCandidate.version,
        OPENCLAW_CURRENT_PACKAGE_SHA256: packageCandidate.sha256,
        ...(registry
          ? {
              OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: registry.dir,
              OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION: registry.candidateVersion,
              OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256: registry.manifestSha256,
            }
          : {}),
        ...(manifest.images
          ? {
              OPENCLAW_DOCKER_E2E_BARE_IMAGE: manifest.images.bare,
              OPENCLAW_DOCKER_E2E_FUNCTIONAL_IMAGE: manifest.images.functional,
              OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE: "1",
            }
          : {}),
      }),
    ),
  );
}

function laneMatches(
  selectedLane: string,
  resultLane: string | undefined,
  resolvedLaneNames: readonly string[],
) {
  return (
    resultLane === selectedLane ||
    (!resolvedLaneNames.includes(selectedLane) &&
      resultLane !== undefined &&
      resolvedLaneNames.includes(resultLane) &&
      resultLane.startsWith(`${selectedLane}-`))
  );
}

export function splitDockerE2eScenarioBatches(scenarios: readonly QaDockerScenario[]) {
  const batches: QaDockerScenario[][] = [];
  const lanes = new Set<string>();
  for (const scenario of scenarios) {
    const lane = dockerE2eLaneName(scenario)!;
    if (lanes.has(lane)) {
      lanes.clear();
    }
    if (lanes.size === 0) {
      batches.push([]);
    }
    batches.at(-1)!.push(scenario);
    lanes.add(lane);
  }
  return batches;
}

export async function runDockerE2eBatch(params: {
  commandTimeoutMs: number;
  env: NodeJS.ProcessEnv;
  onCommandOutput?: QaScenarioCommandExecution["onOutput"];
  outputDir: string;
  repoRoot: string;
  scenarios: readonly QaDockerScenario[];
}): Promise<QaDockerBatchResult[]> {
  const selected = params.scenarios.map((scenario) => ({
    lane: dockerE2eLaneName(scenario)!,
    scenario,
  }));
  const laneNames = selected.map(({ lane }) => lane);
  if (new Set(laneNames).size !== laneNames.length) {
    throw new Error("repeated Docker lanes require separate execution batches");
  }
  const batchId = `${params.commandTimeoutMs}ms`;
  const dockerOutputDir = path.join(params.outputDir, `docker-e2e-${batchId}`);
  const logPath = path.join(params.outputDir, `docker-e2e-batch-${batchId}.log`);
  await fs.mkdir(dockerOutputDir, { recursive: true });
  const summaryPath = path.join(dockerOutputDir, "summary.json");
  await fs.rm(summaryPath, { force: true });
  let commandResult: Awaited<ReturnType<typeof runQaScenarioCommandLifecycle>>;
  try {
    commandResult = await runQaScenarioCommandLifecycle({
      command: process.execPath,
      args: ["scripts/test-docker-all.mjs"],
      cwd: params.repoRoot,
      env: {
        ...params.env,
        OPENCLAW_DOCKER_ALL_BUILD: params.env.OPENCLAW_DOCKER_E2E_BARE_IMAGE ? "0" : "1",
        OPENCLAW_DOCKER_ALL_FAIL_FAST: "0",
        OPENCLAW_DOCKER_ALL_LANES: laneNames.join(","),
        OPENCLAW_DOCKER_ALL_LANE_TIMEOUT_MS: String(params.commandTimeoutMs),
        OPENCLAW_DOCKER_ALL_LOG_DIR: dockerOutputDir,
        OPENCLAW_DOCKER_ALL_PROFILE: "all",
        OPENCLAW_DOCKER_ALL_TIMINGS_FILE: path.join(dockerOutputDir, "lane-timings.json"),
      },
      ...(params.onCommandOutput ? { onOutput: params.onCommandOutput } : {}),
    });
  } catch (error) {
    commandResult = {
      exitCode: 1,
      failureMessage: formatErrorMessage(error),
      stderr: `${formatErrorMessage(error)}\n`,
      stdout: "",
    };
  }
  await fs.writeFile(
    logPath,
    `$ ${shellQuote(process.execPath)} scripts/test-docker-all.mjs\n${formatQaScenarioCommandOutput(commandResult)}`,
    "utf8",
  );

  let summary:
    | {
        failures?: Array<{ name?: string }>;
        lanes?: Array<{ elapsedSeconds?: number; name?: string; status?: number }>;
        omittedUnsupportedLanes?: string[];
        selectedLanes?: string[];
      }
    | undefined;
  try {
    summary = JSON.parse(await fs.readFile(summaryPath, "utf8"));
  } catch {}
  const lanes = summary?.lanes ?? [];
  const failures = summary?.failures ?? [];
  const resolvedLaneNames = summary?.selectedLanes ?? [];
  const unexplainedFailure =
    commandResult.exitCode !== 0 &&
    (failures.length === 0 ||
      failures.some(
        (failure) =>
          !laneNames.some((laneName) => laneMatches(laneName, failure.name, resolvedLaneNames)),
      ));
  return selected.map(({ lane, scenario }) => {
    const matchingLanes = lanes.filter((result) =>
      laneMatches(lane, result.name, resolvedLaneNames),
    );
    const failedLane = matchingLanes.find((result) => result.status !== 0);
    const unsupported =
      commandResult.exitCode === 0 &&
      matchingLanes.length === 0 &&
      summary?.omittedUnsupportedLanes?.some(
        (name) => name === lane || name.startsWith(`${lane}-`),
      ) === true;
    const failureMessage = unexplainedFailure
      ? commandResult.failureMessage || "Docker E2E scheduler failed before reporting lane results"
      : failedLane
        ? `${failedLane.name ?? lane} exited with ${String(failedLane.status ?? 1)}`
        : unsupported
          ? `The selected target does not support ${lane}`
          : matchingLanes.length === 0
            ? `Docker E2E scheduler returned no result for ${lane}`
            : undefined;
    const result: QaDockerBatchResult = {
      durationMs: Math.max(
        1,
        ...matchingLanes.map((entry) => Math.max(0, entry.elapsedSeconds ?? 0) * 1000),
      ),
      logPath,
      scenario,
      status: unsupported ? "skipped" : failureMessage ? "fail" : "pass",
    };
    if (failureMessage) {
      result.failureMessage = failureMessage;
    }
    return result;
  });
}
