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
  /^(?:OPENCLAW_DOCKER_E2E_(?:SELECTED_SHA|REPO_ROOT|(?:(?:BARE|FUNCTIONAL)_)?IMAGE)|OPENCLAW_CURRENT_PACKAGE_(?:TGZ|VERSION|SHA256)|OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_(?:DIR|CANDIDATE_VERSION|MANIFEST_SHA256))$/u;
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
const dockerImageReferenceSchema = z.string().regex(/^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/u);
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
  images: z
    .strictObject({
      bare: dockerImageReferenceSchema.nullable(),
      functional: dockerImageReferenceSchema.nullable(),
    })
    .nullable(),
  execution: z
    .strictObject({
      lanes: z.array(z.string().min(1)).min(1),
      allowUnsupportedLanes: z.boolean(),
      upgradeBaseline: z.string().nullable(),
      upgradeBaselines: z.string().nullable(),
      upgradeScenarios: z.string().nullable(),
    })
    .nullable(),
});

export type QaPreparedDockerEvidence = {
  origin: "checkout" | "supplied";
  receipt: QaEvidenceOccurrence["receipts"][number];
  environment: Readonly<Record<string, string>>;
  imagesSupplied: boolean;
  lanes: Readonly<Record<string, readonly string[]>> | null;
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
  laneLogPaths: string[];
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

function owningLane(name: string, lanes: readonly string[]) {
  return lanes
    .filter((lane) => name === lane || name.startsWith(`${lane}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

export async function resolveDockerCandidateScenarioIds(
  manifestPath: string,
  scenarios: readonly QaSeedScenarioWithSource[],
) {
  const manifest = dockerCandidateManifestSchema.parse(
    JSON.parse(await fs.readFile(manifestPath, "utf8")),
  );
  if (!manifest.execution) {
    throw new Error("Docker candidate manifest does not select lanes; pass --scenario");
  }
  const catalog = scenarios.flatMap((scenario) => {
    const lane = dockerLaneName(scenario);
    return lane ? [{ batched: isDockerE2eScenario(scenario), id: scenario.id, lane }] : [];
  });
  const families = catalog.map(({ lane }) => lane);
  return [
    ...new Set(
      manifest.execution.lanes.map((name) => {
        const candidates = catalog.filter(({ lane }) => lane === owningLane(name, families));
        const owner = candidates.find(({ batched }) => batched) ?? candidates[0];
        if (!owner) {
          throw new Error(`No QA scenario owns Docker lane ${name}`);
        }
        return owner.id;
      }),
    ),
  ];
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
  const { execution } = manifest;
  const lanes = execution
    ? Object.fromEntries(
        laneNames.map((family) => {
          const selected = execution.lanes.filter((name) => owningLane(name, laneNames) === family);
          if (selected.length === 0) {
            throw new Error(`Docker candidate manifest does not select lane ${family}`);
          }
          return [family, selected];
        }),
      )
    : null;
  const publish = (environment: Readonly<NodeJS.ProcessEnv>) => {
    params.onPrepared?.({
      origin: params.suppliedManifestPath ? "supplied" : "checkout",
      imagesSupplied: manifest.images !== null,
      lanes,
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
  if (execution) {
    Object.assign(env, {
      OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: execution.allowUnsupportedLanes ? "1" : "0",
      OPENCLAW_DOCKER_E2E_SELECTED_SHA: manifest.sourceSha,
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC: execution.upgradeBaseline ?? "",
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPECS: execution.upgradeBaselines ?? "",
      OPENCLAW_UPGRADE_SURVIVOR_SCENARIOS: execution.upgradeScenarios ?? "",
    });
  }
  if (manifest.images) {
    Object.assign(env, {
      OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE: "1",
      ...(manifest.images.bare ? { OPENCLAW_DOCKER_E2E_BARE_IMAGE: manifest.images.bare } : {}),
      ...(manifest.images.functional
        ? { OPENCLAW_DOCKER_E2E_FUNCTIONAL_IMAGE: manifest.images.functional }
        : {}),
    });
  }
  if (manifest.candidate === null) {
    if (params.suppliedManifestPath && !execution) {
      throw new Error("Supplied Docker candidate manifest does not contain a package");
    }
    return publish(Object.freeze(env));
  }
  if (params.scenarios.some((scenario) => !dockerLaneName(scenario))) {
    const runtime = await runQaScenarioCommandLifecycle({
      command: process.execPath,
      args: ["scripts/prepare-vitest-runtime.mjs", "--require-current-head"],
      cwd: params.repoRoot,
      env: { ...env, OPENCLAW_BUILD_PRIVATE_QA: "1" },
    });
    if (runtime.exitCode !== 0) {
      throw new Error(
        `Failed to restore private QA runtime after Docker packaging: ${runtime.stderr.trim() || runtime.failureMessage || runtime.exitCode}`,
      );
    }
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
      }),
    ),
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
  candidate?: Pick<QaPreparedDockerEvidence, "imagesSupplied" | "lanes">;
  commandTimeoutMs: number;
  concurrency?: number;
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
  if (new Set(selected.map(({ lane }) => lane)).size !== selected.length) {
    throw new Error("repeated Docker lanes require separate execution batches");
  }
  const requestedLanes = (lane: string) => params.candidate?.lanes?.[lane] ?? [lane];
  const laneNames = selected.flatMap(({ lane }) => requestedLanes(lane));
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
        OPENCLAW_DOCKER_ALL_BUILD: params.candidate?.imagesSupplied ? "0" : "1",
        OPENCLAW_DOCKER_ALL_FAIL_FAST: "0",
        OPENCLAW_DOCKER_ALL_LANES: laneNames.join(","),
        OPENCLAW_DOCKER_ALL_LANE_TIMEOUT_MS: String(params.commandTimeoutMs),
        OPENCLAW_DOCKER_ALL_LOG_DIR: dockerOutputDir,
        ...(params.concurrency === undefined
          ? {}
          : { OPENCLAW_DOCKER_ALL_PARALLELISM: String(params.concurrency) }),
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
      }
    | undefined;
  try {
    summary = JSON.parse(await fs.readFile(summaryPath, "utf8"));
  } catch {}
  const lanes = summary?.lanes ?? [];
  const failures = summary?.failures ?? [];
  const omitted = summary?.omittedUnsupportedLanes ?? [];
  const unexplainedFailure =
    commandResult.exitCode !== 0 &&
    (failures.length === 0 ||
      failures.some((failure) => !owningLane(failure.name ?? "", laneNames)));
  return selected.map(({ lane, scenario }) => {
    const requested = requestedLanes(lane);
    const belongs = (name = "") => requested.includes(owningLane(name, laneNames) ?? "");
    const matchingLanes = lanes.filter((result) => belongs(result.name));
    const failedLane = matchingLanes.find((result) => result.status !== 0);
    const missing = requested.find(
      (name) =>
        ![...matchingLanes.map((result) => result.name ?? ""), ...omitted].some(
          (observed) => owningLane(observed, laneNames) === name,
        ),
    );
    const unsupported =
      commandResult.exitCode === 0 && matchingLanes.length === 0 && missing === undefined;
    const failureMessage = unexplainedFailure
      ? commandResult.failureMessage || "Docker E2E scheduler failed before reporting lane results"
      : failedLane
        ? `${failedLane.name ?? lane} exited with ${String(failedLane.status ?? 1)}`
        : missing !== undefined
          ? `Docker E2E scheduler returned no result for ${missing}`
          : unsupported
            ? `The selected target does not support ${lane} (report-only)`
            : undefined;
    const result: QaDockerBatchResult = {
      durationMs: Math.max(
        1,
        ...matchingLanes.map((entry) => Math.max(0, entry.elapsedSeconds ?? 0) * 1000),
      ),
      laneLogPaths: matchingLanes.flatMap(({ name }) =>
        name ? [path.join(dockerOutputDir, `${name}.log`)] : [],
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
