import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveQaArtifactPath } from "./cli-paths.js";
import { createQaEvidenceInvocation } from "./evidence-invocation.js";
import type {
  QaScenarioCommandExecution,
  runQaScenarioCommandLifecycle,
} from "./test-file-scenario-command-lifecycle.js";
import {
  dockerE2eLaneName,
  prepareDockerE2eEnvironment as prepareActualDockerE2eEnvironment,
  resolveDockerCandidateScenarioIds,
  type QaPreparedDockerEvidence,
} from "./test-file-scenario-docker-batch.js";
import {
  QA_TEST_RUNNER_DEFAULTS,
  createScenarioRunnerTestHarness,
  makeDockerE2eScenario,
  makeTestFileScenario,
  resolveScriptAttemptOutputDir,
  runQaTestFileScenariosWithCommand as runQaTestFileScenarios,
  withQaScenarioCommand,
  writeDockerCandidateManifest,
  writeScriptProducerEvidence,
} from "./test-file-scenario-runner.test-support.js";

async function prepareDockerE2eEnvironment({
  runCommand,
  ...params
}: Parameters<typeof prepareActualDockerE2eEnvironment>[0] & {
  runCommand?: typeof runQaScenarioCommandLifecycle;
}) {
  return withQaScenarioCommand(runCommand, () => prepareActualDockerE2eEnvironment(params));
}

const harness = createScenarioRunnerTestHarness();
const makeTempRepo = (prefix: string) => harness.makeTempRepo(prefix);
type RunOptions = Parameters<typeof runQaTestFileScenarios>[0];
type PrepareOptions = Parameters<typeof prepareDockerE2eEnvironment>[0];
type ScriptExecution = Extract<RunOptions["scenarios"][number]["execution"], { kind: "script" }>;
const packageInfo = { name: "openclaw", version: "2026.8.1", sha256: "b".repeat(64) };
const registryInfo = { candidateVersion: "2026.8.1", manifestSha256: "c".repeat(64) };
const commandResult = (exitCode = 0, stdout = "", stderr = "") => ({ exitCode, stdout, stderr });

function candidateManifest(repoRoot?: string, registry = false, packageName = "candidate.tgz") {
  return {
    schema: "openclaw.qa-docker-candidate/v1",
    schemaVersion: 1,
    sourceSha: "a".repeat(40),
    sourceRoot: repoRoot ?? "/checkout",
    candidate: repoRoot
      ? {
          package: { ...packageInfo, path: path.join(repoRoot, packageName) },
          registry: registry ? { ...registryInfo, dir: path.join(repoRoot, "registry") } : null,
        }
      : null,
    images: null as { bare: string | null; functional: string | null } | null,
    execution: null as Record<string, unknown> | null,
  };
}

function scriptScenario(id: string, file: string, execution: Partial<ScriptExecution> = {}) {
  const scenario = makeTestFileScenario("script", file);
  if (scenario.execution.kind !== "script") {
    throw new Error("expected script scenario");
  }
  return { ...scenario, id, execution: { ...scenario.execution, ...execution } };
}

function prepare(
  repoRoot: string,
  options: Partial<PrepareOptions> & Pick<PrepareOptions, "scenarios">,
) {
  return prepareDockerE2eEnvironment({
    repoRoot,
    outputDir: path.join(repoRoot, "prep"),
    env: {},
    runCommand: (command) => writeDockerCandidateManifest(command, candidateManifest()),
    ...options,
  });
}

function run(repoRoot: string, options: Partial<RunOptions> & Pick<RunOptions, "scenarios">) {
  return runQaTestFileScenarios({
    repoRoot,
    outputDir: path.join(repoRoot, "run"),
    ...QA_TEST_RUNNER_DEFAULTS,
    ...options,
  });
}

async function writeSummary(
  command: QaScenarioCommandExecution,
  statuses: Record<string, number> = { "gateway-network": 0 },
) {
  const logDir = command.env.OPENCLAW_DOCKER_ALL_LOG_DIR;
  if (!logDir) {
    throw new Error("missing Docker scheduler log dir");
  }
  const lanes = Object.entries(statuses).map(([name, status]) => ({
    name,
    status,
    elapsedSeconds: 1,
  }));
  await fs.writeFile(
    path.join(logDir, "summary.json"),
    JSON.stringify({
      failures: lanes.filter((lane) => lane.status !== 0),
      lanes,
      selectedLanes: lanes.map((lane) => lane.name),
    }),
  );
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await harness.cleanup();
});

it("names a Docker lane by dockerLane or the scenario id without its docker- prefix", () => {
  const scenario = makeDockerE2eScenario("docker-lane", "gateway-network");
  if (scenario.execution.kind !== "script") {
    throw new Error("expected script scenario");
  }
  const { dockerLane: _lane, ...unnamed } = scenario.execution;
  expect(dockerE2eLaneName(scenario)).toBe("gateway-network");
  expect(
    ["docker-gateway-network", "gateway-network"].map((id) =>
      dockerE2eLaneName({ ...scenario, id, execution: unnamed }),
    ),
  ).toEqual(["gateway-network", "gateway-network"]);
  expect(
    dockerE2eLaneName({ ...scenario, execution: { ...scenario.execution, args: ["--extra"] } }),
  ).toBeUndefined();
});

it("does not release mixed scripts when the private runtime cannot be restored after packing", async () => {
  const repoRoot = await makeTempRepo("qa-docker-mixed-");
  await expect(
    prepare(repoRoot, {
      scenarios: [
        makeDockerE2eScenario("docker", "gateway-network"),
        scriptScenario("gateway", "gateway.ts"),
      ],
      runCommand: async (command) => {
        if (command.args[0] === "scripts/test-docker-all.mjs") {
          return writeDockerCandidateManifest(command, candidateManifest(repoRoot));
        }
        expect(command.args[0]).toBe("scripts/prepare-vitest-runtime.mjs");
        expect(command.env.OPENCLAW_BUILD_PRIVATE_QA).toBe("1");
        return commandResult(1, "", "private build failed");
      },
    }),
  ).rejects.toThrow("private build failed");
});

it("prepares the exact Docker lane union in a sanitized bound environment", async () => {
  const repoRoot = await makeTempRepo("qa-docker-candidate-");
  const runCommand = vi.fn(async (command: QaScenarioCommandExecution) => {
    expect(command.env).toMatchObject({
      KEEP_ME: "yes",
      OPENCLAW_DOCKER_ALL_LANES: "gateway-network,openai-chat-tools,onboard",
      OPENCLAW_DOCKER_E2E_REPO_ROOT: repoRoot,
    });
    expect(command.env).not.toHaveProperty("OPENCLAW_DOCKER_ALL_BUILD");
    expect(command.env).not.toHaveProperty("OPENCLAW_CURRENT_PACKAGE_TGZ");
    expect(command.env).not.toHaveProperty("OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR");
    return writeDockerCandidateManifest(command, candidateManifest(repoRoot, true, "openclaw.tgz"));
  });
  const env = await prepare(repoRoot, {
    env: {
      KEEP_ME: "yes",
      OPENCLAW_DOCKER_ALL_BUILD: "1",
      OPENCLAW_CURRENT_PACKAGE_TGZ: "/stale.tgz",
      OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: "/stale-registry",
    },
    runCommand,
    scenarios: [
      makeDockerE2eScenario("one", "gateway-network"),
      makeDockerE2eScenario("duplicate", "gateway-network"),
      makeDockerE2eScenario("two", "openai-chat-tools"),
      scriptScenario("scenario-script", "scripts/e2e/qa-cli-onboarding.mjs", {
        dockerLane: "onboard",
      }),
    ],
  });

  expect(runCommand).toHaveBeenCalledTimes(1);
  expect(Object.isFrozen(env)).toBe(true);
  expect(env).toEqual({
    KEEP_ME: "yes",
    OPENCLAW_DOCKER_E2E_REPO_ROOT: repoRoot,
    OPENCLAW_DOCKER_E2E_SELECTED_SHA: "a".repeat(40),
    OPENCLAW_CURRENT_PACKAGE_TGZ: path.join(repoRoot, "openclaw.tgz"),
    OPENCLAW_CURRENT_PACKAGE_VERSION: "2026.8.1",
    OPENCLAW_CURRENT_PACKAGE_SHA256: "b".repeat(64),
    OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: path.join(repoRoot, "registry"),
    OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION: "2026.8.1",
    OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256: "c".repeat(64),
  });
});

it("keeps prepared Docker receipts immutable and rejects launch/environment mismatches", async () => {
  const repoRoot = await makeTempRepo("qa-docker-prepared-evidence-");
  const scenario = makeDockerE2eScenario("one", "gateway-network");
  const captured: QaPreparedDockerEvidence[] = [];
  const prepareCandidate = () =>
    prepare(repoRoot, {
      scenarios: [scenario],
      onPrepared: (evidence) => captured.push(evidence),
      runCommand: (command) => writeDockerCandidateManifest(command, candidateManifest(repoRoot)),
    });
  const env = await prepareCandidate();
  const first = captured[0]!;
  const runPrepared = (options: Partial<RunOptions>) =>
    run(repoRoot, {
      env,
      envMode: "replace",
      preparedDockerEvidence: first,
      scenarios: [scenario],
      failFast: true,
      ...options,
    });
  const firstPath = resolveQaArtifactPath(repoRoot, repoRoot, first.receipt.artifact.path);
  const original = await fs.readFile(firstPath);
  await prepareCandidate();
  expect(captured[1]?.receipt.artifact.path).not.toBe(first.receipt.artifact.path);
  expect(await fs.readFile(firstPath)).toEqual(original);
  expect(createHash("sha256").update(original).digest("hex")).toBe(first.receipt.artifact.sha256);
  expect(first.receipt.identity).toEqual({
    source: { ref: "a".repeat(40), integrity: null },
    runtime: { id: null, version: null },
    package: {
      kind: "npm-tarball",
      spec: "openclaw",
      version: "2026.8.1",
      integrity: `sha256:${"b".repeat(64)}`,
    },
    protocol: null,
    accountRef: null,
    proofClass: null,
  });
  for (const mismatch of ["package", "source"] as const) {
    const runCommand = vi.fn(async () => commandResult());
    const owner = createQaEvidenceInvocation({
      scenarios: [scenario],
      channel: null,
      launch: {
        ...first.receipt.identity,
        source: { ref: (mismatch === "source" ? "c" : "a").repeat(40), integrity: null },
        package: null,
      },
    });
    await expect(
      runPrepared({
        outputDir: path.join(repoRoot, mismatch),
        env: {
          ...env,
          ...(mismatch === "package" ? { OPENCLAW_CURRENT_PACKAGE_SHA256: "d".repeat(64) } : {}),
        },
        evidenceAnchors: owner.anchors,
        runCommand,
      }),
    ).rejects.toThrow(
      mismatch === "package"
        ? "Docker child environment differs"
        : "Docker candidate source differs",
    );
    expect(runCommand).not.toHaveBeenCalled();
  }
});

it("runs a supplied release candidate from its own checkout without repacking or rebuilding", async () => {
  const repoRoot = await makeTempRepo("qa-docker-supplied-");
  const candidateRoot = await makeTempRepo("qa-docker-supplied-source-");
  const manifestPath = path.join(candidateRoot, "manifest.json");
  const images = { bare: `sha256:${"d".repeat(64)}`, functional: `sha256:${"e".repeat(64)}` };
  const manifestBytes = JSON.stringify({
    ...candidateManifest(candidateRoot, true),
    images,
    execution: {
      lanes: ["update-restart-auth"],
      allowUnsupportedLanes: false,
      upgradeBaseline: "openclaw@2026.7.1",
      upgradeBaselines: null,
      upgradeScenarios: null,
    },
  });
  await fs.writeFile(manifestPath, manifestBytes);
  const scenario = makeDockerE2eScenario("one", "update-restart-auth");
  const prepareCommand = vi.fn(async () => commandResult());
  const captured: QaPreparedDockerEvidence[] = [];
  const env = await prepare(repoRoot, {
    env: {
      OPENCLAW_CURRENT_PACKAGE_TGZ: "/stale.tgz",
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC: "openclaw@latest",
    },
    scenarios: [scenario],
    suppliedManifestPath: manifestPath,
    onPrepared: (evidence) => captured.push(evidence),
    runCommand: prepareCommand,
  });
  expect(prepareCommand).not.toHaveBeenCalled();
  expect(captured[0]!.receipt.artifact.sha256).toBe(
    createHash("sha256").update(manifestBytes).digest("hex"),
  );

  const toolingSha = "f".repeat(40);
  const owner = createQaEvidenceInvocation({
    scenarios: [scenario],
    channel: null,
    launch: {
      ...captured[0]!.receipt.identity,
      source: { ref: toolingSha, integrity: null },
      package: null,
    },
  });
  const runCommand = vi.fn(async (command: QaScenarioCommandExecution) => {
    await writeSummary(command, { "update-restart-auth": 1 });
    return commandResult(1);
  });
  const result = await run(repoRoot, {
    env,
    envMode: "replace",
    preparedDockerEvidence: captured[0],
    evidenceAnchors: owner.anchors,
    concurrency: 3,
    scenarios: [scenario],
    runCommand,
  });
  expect(runCommand.mock.calls[0]![0]).toMatchObject({
    cwd: repoRoot,
    env: {
      OPENCLAW_DOCKER_ALL_BUILD: "0",
      OPENCLAW_DOCKER_ALL_PARALLELISM: "3",
      OPENCLAW_DOCKER_E2E_REPO_ROOT: candidateRoot,
      OPENCLAW_DOCKER_E2E_SELECTED_SHA: "a".repeat(40),
      OPENCLAW_CURRENT_PACKAGE_TGZ: path.join(candidateRoot, "candidate.tgz"),
      OPENCLAW_DOCKER_E2E_BARE_IMAGE: images.bare,
      OPENCLAW_DOCKER_E2E_FUNCTIONAL_IMAGE: images.functional,
      OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE: "1",
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC: "openclaw@2026.7.1",
    },
  });
  expect(result.results[0]?.status).toBe("fail");
  const observed = result.evidence.occurrences.find((entry) =>
    entry.receipts.some((receipt) => receipt.id === captured[0]!.receipt.id),
  );
  expect(observed?.launch.source.ref).toBe(toolingSha);
});

it("skips a lane the frozen target does not support but fails one that silently vanished", async () => {
  const repoRoot = await makeTempRepo("qa-docker-omitted-");
  const result = await run(repoRoot, {
    scenarios: [
      makeDockerE2eScenario("omitted", "update-corrupt-plugin"),
      makeDockerE2eScenario("vanished", "plugin-update"),
    ],
    runCommand: async (command) => {
      await fs.writeFile(
        path.join(command.env.OPENCLAW_DOCKER_ALL_LOG_DIR!, "summary.json"),
        JSON.stringify({
          failures: [],
          lanes: [],
          selectedLanes: ["update-corrupt-plugin", "plugin-update"],
          omittedUnsupportedLanes: ["update-corrupt-plugin"],
        }),
      );
      return commandResult();
    },
  });
  expect(result.results.map(({ status, failureMessage }) => [status, failureMessage])).toEqual([
    ["skipped", "The selected target does not support update-corrupt-plugin (report-only)"],
    ["fail", "Docker E2E scheduler returned no result for plugin-update"],
  ]);
});

it("runs exactly the lane variants a supplied candidate selects", async () => {
  const repoRoot = await makeTempRepo("qa-docker-variants-");
  const manifestPath = path.join(repoRoot, "manifest.json");
  const lanes = ["plugins-offline", "update-first-hop-compat-a", "update-first-hop-compat-b"];
  await fs.writeFile(
    manifestPath,
    JSON.stringify({
      ...candidateManifest(repoRoot),
      images: { bare: `sha256:${"d".repeat(64)}`, functional: null },
      execution: {
        lanes,
        allowUnsupportedLanes: false,
        upgradeBaseline: null,
        upgradeBaselines: null,
        upgradeScenarios: null,
      },
    }),
  );
  const scenarios = [
    makeDockerE2eScenario("hops", "update-first-hop-compat"),
    makeDockerE2eScenario("live-plugins", "plugins"),
    makeDockerE2eScenario("plugins", "plugins-offline"),
  ];
  expect(await resolveDockerCandidateScenarioIds(manifestPath, scenarios)).toEqual([
    "plugins",
    "hops",
  ]);
  await expect(resolveDockerCandidateScenarioIds(manifestPath, [scenarios[2]!])).rejects.toThrow(
    "No QA scenario owns Docker lane update-first-hop-compat-a",
  );
  const selected = [scenarios[0]!, scenarios[2]!];
  let preparedDockerEvidence: QaPreparedDockerEvidence | undefined;
  const env = await prepare(repoRoot, {
    scenarios: selected,
    suppliedManifestPath: manifestPath,
    onPrepared: (evidence) => {
      preparedDockerEvidence = evidence;
    },
  });
  const runCommand = vi.fn(async (command: QaScenarioCommandExecution) => {
    await writeSummary(command, { "plugins-offline": 0, "update-first-hop-compat-a": 0 });
    return commandResult();
  });
  const result = await run(repoRoot, {
    env,
    envMode: "replace",
    preparedDockerEvidence,
    scenarios: selected,
    runCommand,
  });
  const command = runCommand.mock.calls[0]![0];
  expect(command.env.OPENCLAW_DOCKER_ALL_LANES!.split(",").toSorted()).toEqual(lanes);
  expect(command.env.OPENCLAW_DOCKER_ALL_BUILD).toBe("0");
  expect(result.results.map(({ status, failureMessage }) => [status, failureMessage])).toEqual([
    ["fail", "Docker E2E scheduler returned no result for update-first-hop-compat-b"],
    ["pass", undefined],
  ]);
  expect(
    result.evidence.entries.map(({ test, execution }) => [
      test.id,
      execution?.artifacts.slice(1).map((artifact) => path.basename(artifact.path)),
    ]),
  ).toEqual([
    ["hops", ["update-first-hop-compat-a.log"]],
    ["plugins", ["plugins-offline.log"]],
  ]);
});

it("keeps the candidate's exact lanes in fail-fast runs and stops after a failure", async () => {
  const repoRoot = await makeTempRepo("qa-docker-fail-fast-");
  const manifestPath = path.join(repoRoot, "manifest.json");
  const shard = "bundled-plugin-install-uninstall-0";
  await fs.writeFile(
    manifestPath,
    JSON.stringify({
      ...candidateManifest(repoRoot),
      images: { bare: `sha256:${"d".repeat(64)}`, functional: null },
      execution: {
        lanes: [shard, "gateway-network", "plugins-offline"],
        allowUnsupportedLanes: false,
        upgradeBaseline: null,
        upgradeBaselines: null,
        upgradeScenarios: null,
      },
    }),
  );
  const scenarios = [
    makeDockerE2eScenario("shard", "bundled-plugin-install-uninstall"),
    makeDockerE2eScenario("network", "gateway-network"),
    makeDockerE2eScenario("plugins", "plugins-offline"),
  ];
  let preparedDockerEvidence: QaPreparedDockerEvidence | undefined;
  const env = await prepare(repoRoot, {
    scenarios,
    suppliedManifestPath: manifestPath,
    onPrepared: (evidence) => {
      preparedDockerEvidence = evidence;
    },
  });
  const launched: Array<string | undefined> = [];
  const result = await run(repoRoot, {
    env,
    envMode: "replace",
    failFast: true,
    preparedDockerEvidence,
    scenarios,
    runCommand: async (command) => {
      const lane = command.env.OPENCLAW_DOCKER_ALL_LANES;
      launched.push(lane);
      const exitCode = lane === "gateway-network" ? 1 : 0;
      if (lane) {
        await writeSummary(command, { [lane]: exitCode });
      }
      return commandResult(exitCode);
    },
  });
  expect(launched).toEqual([shard, "gateway-network"]);
  expect(result.results.map(({ scenario, status }) => [scenario.id, status])).toEqual([
    ["shard", "pass"],
    ["network", "fail"],
  ]);
});

it("refuses a supplied manifest without a package instead of packing the checkout", async () => {
  const repoRoot = await makeTempRepo("qa-docker-supplied-empty-");
  const manifestPath = path.join(repoRoot, "manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(candidateManifest()));
  const runCommand = vi.fn(async () => commandResult());
  await expect(
    prepare(repoRoot, {
      scenarios: [makeDockerE2eScenario("one", "update-restart-auth")],
      suppliedManifestPath: manifestPath,
      runCommand,
    }),
  ).rejects.toThrow("does not contain a package");
  expect(runCommand).not.toHaveBeenCalled();
});

describe("qa test file scenario runner", () => {
  it("executes repeated Docker lanes independently after an earlier failure", async () => {
    const repoRoot = await makeTempRepo("qa-docker-repeated-lanes-");
    const scenarios = [
      makeDockerE2eScenario("same", "gateway-network"),
      makeDockerE2eScenario("other", "openai-chat-tools"),
      makeDockerE2eScenario("same", "gateway-network"),
    ];
    const prepareCommand = vi.fn((command: QaScenarioCommandExecution) =>
      writeDockerCandidateManifest(command, candidateManifest()),
    );
    const env = await prepare(repoRoot, {
      scenarios,
      runCommand: prepareCommand,
    });
    const commands: QaScenarioCommandExecution[] = [];
    const result = await run(repoRoot, {
      outputDir: path.join(repoRoot, "out"),
      env,
      envMode: "replace",
      scenarios,
      runCommand: async (command) => {
        commands.push(command);
        const exitCode = commands.length === 1 ? 1 : 0;
        const names = command.env.OPENCLAW_DOCKER_ALL_LANES!.split(",");
        await writeSummary(command, Object.fromEntries(names.map((name) => [name, exitCode])));
        return commandResult(exitCode, `actual batch ${commands.length}`);
      },
    });
    expect(prepareCommand).toHaveBeenCalledTimes(1);
    expect(prepareCommand.mock.calls[0]![0].env.OPENCLAW_DOCKER_ALL_LANES).toBe(
      "gateway-network,openai-chat-tools",
    );
    expect(commands.map((command) => command.env.OPENCLAW_DOCKER_ALL_LANES)).toEqual([
      "gateway-network,openai-chat-tools",
      "gateway-network",
    ]);
    expect(result.results.map((entry) => [entry.scenario.id, entry.status])).toEqual([
      ["same", "fail"],
      ["other", "fail"],
      ["same", "pass"],
    ]);
    const [first, , last] = result.results;
    expect(last!.logPath).not.toBe(first!.logPath);
    expect(await fs.readFile(first!.logPath, "utf8")).toContain("actual batch 1");
    expect(await fs.readFile(last!.logPath, "utf8")).toContain("actual batch 2");
    expect(new Set(result.results.map((entry) => entry.evidenceOccurrenceId)).size).toBe(3);
  });

  it("keeps hostile inherited Docker state out of a prepared package-free run", async () => {
    const repoRoot = await makeTempRepo("qa-docker-replace-env-");
    vi.stubEnv("OPENCLAW_DOCKER_ALL_POISON", "hostile");
    vi.stubEnv("OPENCLAW_CURRENT_PACKAGE_TGZ", "/hostile.tgz");
    vi.stubEnv("OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR", "/hostile-registry");
    const prepared = await prepare(repoRoot, {
      env: { ...process.env, KEEP_ME: "yes" },
      scenarios: [makeDockerE2eScenario("one", "gateway-network")],
    });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared).toHaveProperty("KEEP_ME", "yes");

    await run(repoRoot, {
      env: prepared,
      envMode: "replace",
      scenarios: [makeDockerE2eScenario("one", "gateway-network")],
      runCommand: async (command) => {
        expect(command.env.OPENCLAW_DOCKER_ALL_POISON).toBeUndefined();
        expect(command.env.OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR).toBeUndefined();
        expect(command.env.OPENCLAW_CURRENT_PACKAGE_TGZ).toBe(undefined);
        expect(command.env.OPENCLAW_DOCKER_E2E_REPO_ROOT).toBe(repoRoot);
        await writeSummary(command);
        return commandResult();
      },
    });
  });

  it("prioritizes serial native work while preserving catalog-ordered mixed evidence", async () => {
    const repoRoot = await makeTempRepo("qa-script-docker-priority-");
    const outputDir = path.join(repoRoot, ".artifacts", "qa-e2e", "native-priority");
    const schedule: [string, number][] = [
      ["short-script", 1_000],
      ["long-docker", 3_000],
      ["long-script-a", 3_000],
      ["long-script-b", 3_000],
      ["short-docker", 1_000],
    ];
    const scenarios = schedule.map(([id, timeoutMs]) =>
      scriptScenario(
        id,
        id.endsWith("docker") ? "test/e2e/qa-lab/runtime/docker-e2e-lane.ts" : `scripts/${id}.ts`,
        {
          timeoutMs,
          ...(id.endsWith("docker") ? { args: [], dockerLane: "gateway-network" } : {}),
        },
      ),
    );
    const executionOrder: string[] = [];
    const output: string[] = [];
    const progress: string[] = [];
    let activeCommands = 0;
    let maximumActiveCommands = 0;

    const result = await run(repoRoot, {
      outputDir,
      scenarios,
      onCommandOutput: (stream, chunk) => output.push(`${stream}:${chunk.toString("utf8")}`),
      progress: (message) => progress.push(message),
      runCommand: async (command) => {
        const isDocker = command.args[0] === "scripts/test-docker-all.mjs";
        const scenarioId = isDocker
          ? command.env.OPENCLAW_DOCKER_ALL_LANE_TIMEOUT_MS === "3000"
            ? "long-docker"
            : "short-docker"
          : path.basename(command.args[2]!, ".ts");
        executionOrder.push(scenarioId);
        activeCommands += 1;
        maximumActiveCommands = Math.max(maximumActiveCommands, activeCommands);
        try {
          command.onOutput?.("stdout", Buffer.from(scenarioId));
          if (isDocker) {
            await writeSummary(command);
          } else {
            await writeScriptProducerEvidence({
              outputDir: resolveScriptAttemptOutputDir(command),
              producerId: scenarioId,
              scenarioId,
              status: "pass",
            });
          }
          return commandResult(0, `${scenarioId} passed\n`);
        } finally {
          activeCommands -= 1;
        }
      },
    });

    expect(executionOrder).toEqual([
      "long-docker",
      "long-script-a",
      "long-script-b",
      "short-script",
      "short-docker",
    ]);
    expect(maximumActiveCommands).toBe(1);
    expect(output).toEqual(executionOrder.map((scenarioId) => `stdout:${scenarioId}`));
    expect(progress.filter((message) => message.includes(" start "))).toEqual([
      "native docker-batch start scenarios=1 timeoutMs=3000",
      "native script start scenario=long-script-a timeoutMs=3000",
      "native script start scenario=long-script-b timeoutMs=3000",
      "native script start scenario=short-script timeoutMs=1000",
      "native docker-batch start scenarios=1 timeoutMs=1000",
    ]);
    const catalogOrder = scenarios.map((scenario) => scenario.id);
    expect(result.results.map((entry) => entry.scenario.id)).toEqual(catalogOrder);
    expect(result.evidence.entries.map((entry) => entry.test.id)).toEqual(catalogOrder);
  });

  it("runs Docker script scenarios through one aggregate scheduler invocation", async () => {
    const repoRoot = await makeTempRepo("qa-script-docker-batch-");
    const outputDir = path.join(repoRoot, ".artifacts", "qa-e2e", "docker-batch");
    const staleSummaryPath = path.join(outputDir, "docker-e2e-1800000ms", "summary.json");
    await fs.mkdir(path.dirname(staleSummaryPath), { recursive: true });
    await fs.writeFile(staleSummaryPath, '{"status":"passed"}\n', "utf8");
    const commands: QaScenarioCommandExecution[] = [];
    const scenarios = [
      makeDockerE2eScenario("openai-tools", "openai-chat-tools"),
      makeDockerE2eScenario("bundled-plugins", "bundled-plugin-install-uninstall"),
      makeDockerE2eScenario("prefix-lane", "gateway"),
      makeDockerE2eScenario("failing-lane", "gateway-network"),
    ];
    const result = await run(repoRoot, {
      outputDir,
      scenarios,
      runCommand: async (command) => {
        commands.push(command);
        expect(await fs.readFile(staleSummaryPath, "utf8")).toBe('{"status":"passed"}\n');
        await writeSummary(command, {
          "openai-chat-tools": 0,
          "bundled-plugin-install-uninstall-0": 0,
          "bundled-plugin-install-uninstall-1": 0,
          gateway: 0,
          "gateway-network": 1,
        });
        return commandResult(1, "", "scheduler failed\n");
      },
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      args: ["scripts/test-docker-all.mjs"],
      command: process.execPath,
      env: {
        OPENCLAW_DOCKER_ALL_FAIL_FAST: "0",
        OPENCLAW_DOCKER_ALL_LANES:
          "openai-chat-tools,bundled-plugin-install-uninstall,gateway,gateway-network",
        OPENCLAW_DOCKER_ALL_LANE_TIMEOUT_MS: "1800000",
      },
    });
    expect(result.results).toMatchObject([
      { scenario: { id: "openai-tools" }, status: "pass" },
      { scenario: { id: "bundled-plugins" }, status: "pass" },
      { scenario: { id: "prefix-lane" }, status: "pass" },
      { scenario: { id: "failing-lane" }, status: "fail" },
    ]);
    expect(result.results[3]?.failureMessage).toBe("gateway-network exited with 1");
  });
});
