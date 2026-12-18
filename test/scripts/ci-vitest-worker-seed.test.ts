import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createSync } from "tar";
import { afterAll, afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import {
  packVitestWorkerSeed,
  restoreVitestWorkerSeed,
} from "../../scripts/ci-vitest-worker-seed.mts";
import { decodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import type { VitestWorkerManifest } from "../../scripts/lib/vitest-worker-artifacts.mts";
import {
  createVitestWorkerCache,
  retainVitestWorkerArtifacts,
} from "../../scripts/lib/vitest-worker-cache.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflow,
  readCiWorkflow,
  requiredWorkflowStep,
  runGit,
  runWorkflowCommand,
  testNodeExecPath,
} from "./ci-workflow.test-support.js";
import { writeWorkerFixtureManifest } from "./fixtures/vitest-worker-compiler.mjs";

const compilerDirectory = useAutoCleanupTempDirTracker(afterAll).make("ci-worker-seed-compiler-");
const fixtures = useAutoCleanupTempDirTracker(afterEach);
const fullRow = (index: number, extra: Record<string, unknown> = {}) => ({
  checkName: `full-${index}`,
  shardName: `full-${index}`,
  runner: "blacksmith-8vcpu-ubuntu-2404",
  requiresDist: false,
  groups: [
    {
      configs: [
        "test/vitest/vitest.tooling.config.ts",
        "test/vitest/vitest.gateway-core.config.ts",
      ],
      includePatterns: ["test/fixture.test.ts"],
      shard_name: "core-tooling",
      minTotalMemoryBytes: 28 * 1024 ** 3,
    },
  ],
  ...extra,
});

function plan(rows: Record<string, unknown>[], scopeEnv: Record<string, string> = {}) {
  const result = runCiManifestFixture(
    {
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: "workflow_dispatch",
      runnerProfile: "blacksmith",
      nodeRunnerBackend: "blacksmith",
      nodeTestShards: rows,
      scopeEnv: {
        OPENCLAW_CI_QUALIFICATION: "true",
        OPENCLAW_CI_SHAPE: "main",
        OPENCLAW_CI_VALIDATION_TIER: "main",
        OPENCLAW_CI_CHECKOUT_REVISION: "b".repeat(40),
        OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "blacksmith",
        ...scopeEnv,
      },
    },
    compilerDirectory,
  );
  expect(result.status, result.output).toBe(0);
  return result.outputs;
}

it.each([11, 12])(
  "plans one full-worker seed only with enough compatible consumers (%s)",
  (count) => {
    const result = plan(Array.from({ length: count }, (_, index) => fullRow(index)));
    expect(result.run_node_worker_seed).toBe(String(count >= 12));
    const rows = [
      ...JSON.parse(expectDefined(result.checks_node_core_nondist_matrix, "Node matrix")).include,
      ...JSON.parse(expectDefined(result.node_shared_matrix, "Shared Node matrix")).include,
    ];
    expect(rows).toHaveLength(count);
    for (const row of rows) {
      const groups = decodeNodeTestGroups(row.groups_gzip_base64);
      expect(groups).toHaveLength(1);
      expect(groups).toMatchObject(
        fullRow(0).groups.map(({ configs, includePatterns }) => ({ configs, includePatterns })),
      );
    }
    expect(
      rows.map((row: { shared_worker_seed?: boolean }) => row.shared_worker_seed === true),
    ).toEqual(Array.from({ length: count }, () => count >= 12));
  },
);

it.each<Record<string, string>>([
  { GITHUB_RUN_ATTEMPT: "2" },
  {
    OPENCLAW_CI_QUALIFICATION: "false",
    OPENCLAW_CI_VALIDATION_TIER: "full",
  },
  { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
])("keeps independent compilation outside the qualified seed cohort (%j)", (scopeEnv) => {
  const result = plan(
    Array.from({ length: 12 }, (_, index) => fullRow(index)),
    scopeEnv,
  );
  expect(result.run_node_worker_seed).toBe("false");
  const rows = JSON.parse(
    expectDefined(result.checks_node_core_nondist_matrix, "Node matrix"),
  ).include;
  expect(rows.every((row: { shared_worker_seed?: boolean }) => !row.shared_worker_seed)).toBe(true);
});

it.each([
  { pretestBuildMode: "runtime" },
  { requiresDist: true },
  { runner: "boat-large" },
  { checkName: "checks-node-compact-large-9" },
  {
    groups: [
      {
        configs: ["test/vitest/vitest.boundary.config.ts"],
        shard_name: "tooling",
        minTotalMemoryBytes: 28 * 1024 ** 3,
      },
    ],
  },
])("excludes incompatible consumers from the threshold (%j)", (extra) => {
  const result = plan([
    ...Array.from({ length: 11 }, (_, index) => fullRow(index)),
    fullRow(11, extra),
  ]);
  expect(result.run_node_worker_seed).toBe("false");
});

it.each(["failure", "skipped"] as const)("keeps tests runnable after a %s producer", (result) => {
  const workflow = readCiWorkflow();
  const job = workflow.jobs["checks-node-core-test-shared-shard"];
  expect(job.needs).toContain("node-worker-seed");
  expect(workflow.jobs["node-worker-seed"]["continue-on-error"]).toBe(true);
  const context = {
    failed: true,
    preflightOutputs: { run_node_worker_seed: "true" },
    additionalNeeds: { "node-worker-seed": { result, outputs: {} } },
  };
  expect(evaluateWorkflow(job.if, context)).toBe(true);
  const download = requiredWorkflowStep(job.steps, "Download shared full workers");
  expect(
    evaluateWorkflow(`\${{ ${download.if} }}`, {
      ...context,
      matrix: { shared_worker_seed: true },
    }),
  ).toBe(false);
});

it("starts non-consuming rows independently and preserves the complete matrix", () => {
  const result = plan([
    ...Array.from({ length: 12 }, (_, index) => fullRow(index)),
    fullRow(12, {
      groups: [{ configs: ["test/vitest/vitest.boundary.config.ts"], shard_name: "tooling" }],
    }),
  ]);
  const independent: { check_name: string; shared_worker_seed?: boolean }[] = JSON.parse(
    result.checks_node_core_nondist_matrix!,
  ).include;
  const shared: { check_name: string; shared_worker_seed?: boolean }[] = JSON.parse(
    result.node_shared_matrix!,
  ).include;
  expect(independent).toHaveLength(1);
  expect(shared).toHaveLength(12);
  expect(new Set([...independent, ...shared].map((row) => row.check_name)).size).toBe(13);
  expect(shared.every((row) => row.shared_worker_seed === true)).toBe(true);
  expect(independent.every((row) => !row.shared_worker_seed)).toBe(true);
  expect(result).not.toHaveProperty("node_independent_matrix");
  const workflow = readCiWorkflow();
  expect(workflow.jobs["checks-node-core-test-nondist-shard"].needs).toEqual(["preflight"]);
  expect(workflow.jobs["checks-node-core-test-shared-shard"].steps).toEqual(
    workflow.jobs["checks-node-core-test-nondist-shard"].steps,
  );
});

async function seedFixture() {
  const root = fs.realpathSync(fixtures.make("ci-worker-seed-"));
  const sources = {
    "package.json": '{"name":"worker-fixture","type":"module"}',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "node-host-launcher.mjs": "export {};\n",
    "cli-invocation.mjs": "export {};\n",
  };
  for (const [name, source] of Object.entries(sources)) {
    fs.writeFileSync(path.join(root, name), source);
  }
  runGit(root, ["init", "--quiet"]);
  runGit(root, ["add", "."]);
  runGit(root, [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "--quiet",
    "-m",
    "fixture",
  ]);
  const directory = path.join(root, ".artifacts/vitest-workers/run-cache-0");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  const cache = await createVitestWorkerCache(root, directory);
  expect(await cache!.restore()).toBeUndefined();
  const manifest: VitestWorkerManifest = writeWorkerFixtureManifest(
    directory,
    Object.fromEntries(
      Object.entries(sources).map(([name, source]) => [path.join(root, name), source]),
    ),
    { "build-info.json": "{}\n", "probe.js": "#!/usr/bin/env node\nconsole.log(42);\n" },
  );
  fs.chmodSync(path.join(directory, "dist/probe.js"), 0o755);
  manifest.cacheSignature = await cache!.seal(manifest);
  expect(await retainVitestWorkerArtifacts(root, directory, manifest)).toBe(true);
  const env = {
    CHECKOUT_SHA: runGit(root, ["rev-parse", "HEAD"]),
    GITHUB_REPOSITORY: "openclaw/openclaw",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    WORKER_SEED_RUNNER: "blacksmith-8vcpu-ubuntu-2404",
  };
  packVitestWorkerSeed(root, env);
  return {
    root,
    directory,
    env,
    cached: path.join(root, ".artifacts/vitest-worker-cache/run-cache-0"),
  };
}

async function nativeSeedFixture() {
  const f = await seedFixture();
  const reader = await createVitestWorkerCache(f.root, f.directory);
  expect(await reader!.restore()).toBeDefined();
  const signer = path.join(f.root, "fixture-sign.mjs");
  fs.writeFileSync(
    signer,
    `
    import fs from "node:fs";
    import path from "node:path";
    import { createVitestWorkerCache, retainVitestWorkerArtifacts } from ${JSON.stringify(new URL("../../scripts/lib/vitest-worker-cache.mts", import.meta.url).href)};
    const root = process.cwd();
    const directory = path.join(root, ".artifacts/vitest-workers/run-cache-0");
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    const cache = await createVitestWorkerCache(root, directory);
    manifest.cacheSignature = await cache.seal(manifest);
    if (!await retainVitestWorkerArtifacts(root, directory, manifest)) throw new Error("Fixture retention failed");
  `,
  );
  const signed = runWorkflowCommand(testNodeExecPath, [signer], {
    cwd: f.root,
    env: { ...process.env, ...f.env },
  });
  expect(signed.status, signed.stderr).toBe(0);
  const packed = runWorkflowCommand(
    testNodeExecPath,
    [path.resolve("scripts/ci-vitest-worker-seed.mts"), "pack"],
    {
      cwd: f.root,
      env: { ...process.env, ...f.env },
    },
  );
  expect(packed.status, packed.stderr).toBe(0);
  fs.rmSync(f.directory, { recursive: true });
  return f;
}

it("round-trips executable bytes through the native worker cache validator", async () => {
  const f = await nativeSeedFixture();
  fs.rmSync(f.cached, { recursive: true });
  const environment = path.join(f.root, "github-env");
  const output = path.join(f.root, "github-output");
  const restored = runWorkflowCommand(
    testNodeExecPath,
    [path.resolve("scripts/ci-vitest-worker-seed.mts"), "restore"],
    {
      cwd: f.root,
      env: { ...process.env, ...f.env, GITHUB_ENV: environment, GITHUB_OUTPUT: output },
    },
  );
  expect(restored.status, restored.stderr).toBe(0);
  expect(fs.readFileSync(environment, "utf8")).toBe("OPENCLAW_VITEST_WORKER_CACHE=1\n");
  expect(fs.readFileSync(output, "utf8")).toBe("restored=true\n");
  const executable = path.join(f.cached, "outputs/dist/probe.js");
  expect(fs.readFileSync(executable, "utf8")).toBe("#!/usr/bin/env node\nconsole.log(42);\n");
  if (process.platform !== "win32") {
    expect(fs.statSync(executable).mode & 0o777).toBe(0o755);
  }
});

it.each(["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "WORKER_SEED_RUNNER"])(
  "rejects a mismatched %s before replacing the cache",
  async (key) => {
    const f = await seedFixture();
    const stamp = fs.readFileSync(path.join(f.cached, "stamp.json"));
    const value = key === "WORKER_SEED_RUNNER" ? "blacksmith-4vcpu-ubuntu-2404" : "2";
    expect(() => restoreVitestWorkerSeed(f.root, { ...f.env, [key]: value })).toThrow(
      /does not match/,
    );
    expect(fs.readFileSync(path.join(f.cached, "stamp.json"))).toEqual(stamp);
  },
);

it("still rejects changed inputs at native admission after transfer", async () => {
  const f = await seedFixture();
  fs.rmSync(f.cached, { recursive: true });
  fs.writeFileSync(path.join(f.root, "cli-invocation.mjs"), "export const changed = true;\n");
  restoreVitestWorkerSeed(f.root, f.env);
  const reader = await createVitestWorkerCache(f.root, f.directory);
  expect(await reader!.restore()).toBeUndefined();
  expect(reader!.missReason).toBe("input-validation");
  expect(fs.existsSync(path.join(f.directory, "dist/probe.js"))).toBe(false);
});

it("rejects a damaged archive without replacing the previous cache", async () => {
  const f = await seedFixture();
  const file = path.join(f.root, ".artifacts/ci-vitest-worker-seed/workers.tgz");
  const stamp = fs.readFileSync(path.join(f.cached, "stamp.json"));
  fs.appendFileSync(file, "damaged");
  expect(() => restoreVitestWorkerSeed(f.root, f.env)).toThrow(/digest/);
  expect(fs.readFileSync(path.join(f.cached, "stamp.json"))).toEqual(stamp);
});

it.each(["outside-root", "link"])(
  "rejects %s archive entries before replacing the cache",
  async (kind) => {
    const f = await seedFixture();
    const artifact = path.join(f.root, ".artifacts/ci-vitest-worker-seed");
    const archive = path.join(artifact, "workers.tgz");
    const stamp = fs.readFileSync(path.join(f.cached, "stamp.json"));
    const entry = kind === "link" ? ".artifacts/vitest-worker-cache/run-cache-0" : "package.json";
    if (kind === "link") {
      fs.symlinkSync("../outside", path.join(f.cached, "escape"));
    }
    createSync({ cwd: f.root, file: archive, gzip: true }, [entry]);
    const manifestPath = path.join(artifact, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => restoreVitestWorkerSeed(f.root, f.env)).toThrow(/invalid cache entry/);
    expect(fs.readFileSync(path.join(f.cached, "stamp.json"))).toEqual(stamp);
  },
);

it("keeps archive writes outside the global cache and binds downloads to the attempt", () => {
  const workflow = readCiWorkflow();
  const producer = workflow.jobs["node-worker-seed"];
  expect(producer.permissions).toEqual({ contents: "read" });
  expect(
    requiredWorkflowStep(producer.steps, "Setup Node environment").with?.["vitest-worker-cache"],
  ).toBe("true");
  for (const runAttempt of [1, 2]) {
    expect(
      evaluateWorkflow(producer.if, {
        runAttempt,
        preflightOutputs: { run_node_worker_seed: "true", cache_mode: "restore" },
      }),
    ).toBe(runAttempt === 1);
  }
  expect(
    producer.steps.some((step: { uses?: string }) => step.uses?.startsWith("actions/cache/save")),
  ).toBe(false);
  const consumer = workflow.jobs["checks-node-core-test-shared-shard"];
  const setup = requiredWorkflowStep(consumer.steps, "Setup Node environment");
  expect(setup.with?.["vitest-worker-cache"]).not.toContain("artifact_id");
  const download = requiredWorkflowStep(consumer.steps, "Download shared full workers");
  for (const attempt of ["1", "2"]) {
    expect(
      evaluateWorkflow(`\${{ ${download.if} }}`, {
        matrix: { shared_worker_seed: true },
        env: { WORKER_SEED_ARTIFACT_ID: "123", WORKER_SEED_ATTEMPT: attempt },
      }),
    ).toBe(attempt === "1");
  }
});

it.each(["failure", "skipped"] as const)(
  "keeps local compilation after a %s download",
  (outcome) => {
    const job = readCiWorkflow().jobs["checks-node-core-test-shared-shard"];
    const setup = requiredWorkflowStep(job.steps, "Setup Node environment");
    expect(
      evaluateWorkflow(setup.with?.["vitest-worker-seed"], {
        steps: { "worker-seed-download": { outputs: {}, outcome } },
      }),
    ).toBe("false");
    expect(
      evaluateWorkflow(job.if, {
        failed: true,
        preflightOutputs: { run_node_worker_seed: "true" },
      }),
    ).toBe(true);
  },
);

it("keeps the protected cache intact when a shared generation is offered", async () => {
  const f = await seedFixture();
  const stamp = fs.readFileSync(path.join(f.cached, "stamp.json"));
  expect(restoreVitestWorkerSeed(f.root, f.env)).toBe(false);
  expect(fs.readFileSync(path.join(f.cached, "stamp.json"))).toEqual(stamp);
  expect(fs.existsSync(path.join(f.cached, "outputs/manifest.json"))).toBe(true);
});

it.each(["corrupt archive", "changed source"])(
  "leaves worker caching disabled after CLI %s rejection",
  async (failure) => {
    const f = await nativeSeedFixture();
    fs.rmSync(f.cached, { recursive: true });
    if (failure === "corrupt archive") {
      fs.appendFileSync(
        path.join(f.root, ".artifacts/ci-vitest-worker-seed/workers.tgz"),
        "broken",
      );
    } else {
      fs.writeFileSync(path.join(f.root, "cli-invocation.mjs"), "export const changed = true;\n");
    }
    const environment = path.join(f.root, "github-env");
    const output = path.join(f.root, "github-output");
    fs.writeFileSync(environment, "");
    fs.writeFileSync(output, "");
    const result = runWorkflowCommand(
      testNodeExecPath,
      [path.resolve("scripts/ci-vitest-worker-seed.mts"), "restore"],
      {
        cwd: f.root,
        env: { ...process.env, ...f.env, GITHUB_ENV: environment, GITHUB_OUTPUT: output },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Shared worker seed unavailable; compiling locally");
    expect(fs.readFileSync(environment, "utf8")).toBe("");
    expect(fs.readFileSync(output, "utf8")).toBe("");
  },
);

it("does not publish a seed without a retained cache record", async () => {
  const f = await seedFixture();
  fs.rmSync(path.join(f.cached, "stamp.json"));
  expect(() => packVitestWorkerSeed(f.root, f.env)).toThrow();
});

it("prefers the exact-run seed and keeps protected restore after failed admission", () => {
  const job = readCiWorkflow().jobs["checks-node-core-test-shared-shard"];
  const download = job.steps.findIndex(
    (step: { name?: string }) => step.name === "Download shared full workers",
  );
  const setup = job.steps.findIndex(
    (step: { name?: string }) => step.name === "Setup Node environment",
  );
  expect(download).toBeLessThan(setup);
  const action = parse(fs.readFileSync(".github/actions/setup-node-env/action.yml", "utf8"));
  const seed = requiredWorkflowStep(action.runs.steps, "Restore shared full workers");
  const fallback = requiredWorkflowStep(action.runs.steps, "Restore compiled Vitest workers");
  expect(action.runs.steps.indexOf(seed)).toBeLessThan(action.runs.steps.indexOf(fallback));
  for (const restored of ["", "true"]) {
    expect(
      evaluateWorkflow(`\${{ ${fallback.if} }}`, {
        runnerOs: "Linux",
        inputs: { "cache-mode": "restore", "vitest-worker-cache": "true" },
        steps: { "vitest-worker-seed": { outputs: { restored } } },
      }),
    ).toBe(restored !== "true");
  }
});
