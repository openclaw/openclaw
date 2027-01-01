import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { createSync, listSync } from "tar";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { packQaRuntime, restoreQaRuntime } from "../../scripts/ci-qa-runtime.mts";
import {
  writeBuildStamp,
  writeRuntimePostBuildStamp,
} from "../../scripts/lib/local-build-metadata.mts";
import { resolveRunNodeInputSignature } from "../../scripts/lib/run-node-input-state.mts";
import { TSDOWN_PACKAGE_OUTPUT_ROOTS } from "../../scripts/lib/tsdown-output-roots.mts";
import { protocolValidatorOutputs } from "../../scripts/prepare-protocol-validators.mjs";
import { listCoreRuntimePostBuildOutputs } from "../../scripts/runtime-postbuild.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflow,
  readCiWorkflow,
  readWorkflow,
  requiredWorkflowStep,
  testNodeExecPath,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const preparedDirs = useAutoCleanupTempDirTracker(afterAll);
const env = {
  OPENCLAW_BUILD_PRIVATE_QA: "1",
  GITHUB_RUN_ID: "42",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "example/project",
};

function prepareFixture() {
  const root = preparedDirs.make("private-qa-runtime-");
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  write(
    "package.json",
    '{"type":"module","exports":{"./plugin-sdk/qa-lab":"./dist/plugin-sdk/qa-lab.js","./plugin-sdk/qa-runtime":"./dist/plugin-sdk/qa-runtime.js"}}',
  );
  write("src/entry.ts", "export const value = 1;\n");
  for (const output of TSDOWN_PACKAGE_OUTPUT_ROOTS) {
    write(
      `${path.posix.dirname(output)}/package.json`,
      JSON.stringify({
        type: "module",
        main: "./dist/index.mjs",
        exports: {
          ".": { types: "./dist/index.d.mts", default: "./dist/index.mjs" },
          "./alias": { import: "./dist/alias.mjs" },
          "./default-only": { default: "./dist/default-only.mjs" },
        },
      }),
    );
  }
  write("extensions/demo/schema.sql", "SELECT 1;\n");
  write(
    "extensions/demo/package.json",
    JSON.stringify({
      openclaw: {
        assetScripts: { build: "node generate.mjs", buildOutputs: ["generated/asset.json"] },
        build: { staticAssets: [{ source: "schema.sql", output: "schema.sql" }] },
      },
    }),
  );
  write(
    ".gitignore",
    [
      "dist/",
      "dist-runtime/",
      ".artifacts/",
      "node_modules/",
      ...TSDOWN_PACKAGE_OUTPUT_ROOTS,
      ...protocolValidatorOutputs,
      "extensions/demo/generated/",
    ].join("\n") + "\n",
  );
  write(
    "node_modules/.modules.yaml",
    JSON.stringify({
      packageManager: "pnpm@12.15.0",
      layoutVersion: 5,
      prunedAt: "2026-12-15T00:00:00Z",
      storeDir: path.join(root, ".cache/openclaw-pnpm-store/v11"),
      virtualStoreDir: ".pnpm",
      hoistedDependencies: { "example@1.0.0": { example: "private" } },
    }),
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--quiet", "--template=");
  git("add", ".");
  git(
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "fixture",
  );
  write("dist/entry.js", "export const value = 1;\n");
  write("dist/plugin-sdk/qa-lab.js", "export {};\n");
  write("dist/plugin-sdk/qa-runtime.js", "export {};\n");
  write("dist/extensions/node_modules/openclaw/package.json", "{}");
  write("dist/extensions/node_modules/openclaw/plugin-sdk/qa-lab.js", "export {};\n");
  write("dist/extensions/node_modules/openclaw/plugin-sdk/qa-runtime.js", "export {};\n");
  for (const output of TSDOWN_PACKAGE_OUTPUT_ROOTS) {
    write(`${output}/index.mjs`, 'export { value } from "./chunk.mjs";\n');
    write(`${output}/alias.mjs`, 'export * from "./index.mjs";\n');
    write(`${output}/default-only.mjs`, "export const separate = true;\n");
    write(`${output}/chunk.mjs`, "export const value = 1;\n");
  }
  for (const output of protocolValidatorOutputs) {
    write(output, "export {};\n");
  }
  // Compatibility chunks can introduce further stable aliases into the inventory.
  for (let pass = 0; pass < 2; pass++) {
    for (const file of listCoreRuntimePostBuildOutputs({ rootDir: root })) {
      write(file, "export {};\n");
    }
  }
  expect(
    listCoreRuntimePostBuildOutputs({ rootDir: root }).filter(
      (file) => !fs.existsSync(path.join(root, file)),
    ),
  ).toEqual([]);
  fs.mkdirSync(path.join(root, "dist-runtime"));
  fs.symlinkSync("../dist/entry.js", path.join(root, "dist-runtime/entry.js"));
  write("extensions/demo/generated/asset.json", '{"generated":true}\n');
  write("dist/extensions/demo/schema.sql", "SELECT 1;\n");
  write("dist-runtime/extensions/demo/schema.sql", "SELECT 1;\n");
  fs.chmodSync(path.join(root, "dist/entry.js"), 0o755);
  const deps = { cwd: root, distRoot: path.join(root, "dist"), env, fs, spawnSync };
  writeBuildStamp({ cwd: root, env, inputSignature: resolveRunNodeInputSignature(deps, "build") });
  writeRuntimePostBuildStamp({
    cwd: root,
    env,
    inputSignature: resolveRunNodeInputSignature(deps, "runtime"),
  });
  packQaRuntime(root, env);
  return root;
}

let preparedRoot = "";
beforeAll(() => {
  preparedRoot = prepareFixture();
});

function createConsumerFixture() {
  const root = tempDirs.make("private-qa-consumer-");
  // Each consumer starts with a separate checkout and no runtime outputs.
  execFileSync("git", [
    "-c",
    "core.hooksPath=/dev/null",
    "clone",
    "--local",
    "--quiet",
    "--template=",
    preparedRoot,
    root,
  ]);
  fs.cpSync(path.join(preparedRoot, ".artifacts"), path.join(root, ".artifacts"), {
    recursive: true,
  });
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  const modules = JSON.parse(
    fs.readFileSync(path.join(preparedRoot, "node_modules/.modules.yaml"), "utf8"),
  );
  modules.storeDir = path.join(root, ".cache/openclaw-pnpm-store/v11");
  modules.prunedAt = "2026-12-15T01:00:00Z";
  write("node_modules/.modules.yaml", JSON.stringify(modules));
  return { root, write };
}

function sealArchive(root: string) {
  const archive = path.join(root, ".artifacts/ci-qa-runtime/runtime.tgz");
  const manifestPath = path.join(root, ".artifacts/ci-qa-runtime/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
}

it("restores private outputs, executable modes and relative links without touching dependencies", () => {
  const { root } = createConsumerFixture();
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/keep"), "consumer dependency");
  restoreQaRuntime(root, env);
  expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe(
    "export const value = 1;\n",
  );
  expect(fs.statSync(path.join(root, "dist/entry.js")).mode & 0o777).toBe(0o755);
  expect(fs.readlinkSync(path.join(root, "dist-runtime/entry.js"))).toBe("../dist/entry.js");
  expect(
    fs.existsSync(path.join(root, "dist/extensions/node_modules/openclaw/plugin-sdk/qa-lab.js")),
  ).toBe(true);
  expect(fs.readFileSync(path.join(root, "node_modules/keep"), "utf8")).toBe("consumer dependency");
});

it("restores generated plugin assets while preserving tracked static inputs", () => {
  const { root } = createConsumerFixture();
  const source = path.join(root, "extensions/demo/schema.sql");
  const inode = fs.statSync(source).ino;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, ".artifacts/ci-qa-runtime/manifest.json"), "utf8"),
  );
  expect(manifest.roots).not.toContain("extensions/demo/schema.sql");
  restoreQaRuntime(root, env);
  expect(fs.statSync(source).ino).toBe(inode);
  expect(fs.readFileSync(source, "utf8")).toBe("SELECT 1;\n");
  expect(fs.readFileSync(path.join(root, "extensions/demo/generated/asset.json"), "utf8")).toBe(
    '{"generated":true}\n',
  );
});

it("rejects a different attempt, public build, changed input and corrupt archive before replacing outputs", () => {
  const { root, write } = createConsumerFixture();
  write("dist/entry.js", "export const value = 1;\n");
  const manifestPath = path.join(root, ".artifacts/ci-qa-runtime/manifest.json");
  const manifestBytes = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestBytes);
  manifest.inputs.sha = "f".repeat(40);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  expect(() => restoreQaRuntime(root, env)).toThrow("does not match");
  fs.writeFileSync(manifestPath, manifestBytes);
  expect(() => restoreQaRuntime(root, { ...env, GITHUB_RUN_ATTEMPT: "2" })).toThrow(
    "does not match",
  );
  expect(() => restoreQaRuntime(root, { ...env, OPENCLAW_BUILD_PRIVATE_QA: "0" })).toThrow(
    "private QA",
  );
  write("src/entry.ts", "export const value = 2;\n");
  expect(() => restoreQaRuntime(root, env)).toThrow("does not match");
  write("src/entry.ts", "export const value = 1;\n");
  fs.appendFileSync(path.join(root, ".artifacts/ci-qa-runtime/runtime.tgz"), "corrupt");
  expect(() => restoreQaRuntime(root, env)).toThrow("digest");
  expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe(
    "export const value = 1;\n",
  );
});

it.each(["../../outside", "../../"])(
  "rejects escaping link %s before replacing consumer outputs",
  (target) => {
    const { root, write } = createConsumerFixture();
    write("dist/entry.js", "consumer output\n");
    fs.mkdirSync(path.join(root, "dist-runtime"));
    fs.symlinkSync(target, path.join(root, "dist/escape"));
    createSync(
      { cwd: root, file: path.join(root, ".artifacts/ci-qa-runtime/runtime.tgz"), gzip: true },
      ["dist", "dist-runtime"],
    );
    sealArchive(root);
    expect(() => restoreQaRuntime(root, env)).toThrow("escaping link");
    expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe("consumer output\n");
  },
);

it("rolls back restored output when the native runtime owner rejects an incomplete archive", () => {
  const { root, write } = createConsumerFixture();
  const directory = path.join(root, ".artifacts/ci-qa-runtime");
  const manifestPath = path.join(directory, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const archive = path.join(directory, "runtime.tgz");
  createSync(
    {
      cwd: preparedRoot,
      file: archive,
      gzip: true,
      filter: (file) => file !== "dist/plugin-sdk/qa-runtime.js",
    },
    manifest.roots,
  );
  sealArchive(root);
  write("dist/entry.js", "consumer output\n");
  expect(() => restoreQaRuntime(root, env)).toThrow("requires native preparation");
  expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe("consumer output\n");
  expect(fs.existsSync(path.join(root, "dist/plugin-sdk/qa-runtime.js"))).toBe(false);
});

it("rejects an archive whose valid manifest and payload omit the workspace AI runtime", () => {
  const { root } = createConsumerFixture();
  const directory = path.join(root, ".artifacts/ci-qa-runtime");
  const manifestPath = path.join(directory, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.roots = manifest.roots.filter((output: string) => output !== "packages/ai/dist");
  createSync(
    { cwd: preparedRoot, file: path.join(directory, "runtime.tgz"), gzip: true },
    manifest.roots,
  );
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  sealArchive(root);
  expect(() => restoreQaRuntime(root, env)).toThrow("does not match");
});

it("rejects a producer missing the workspace AI runtime despite current core stamps", () => {
  const { root } = createConsumerFixture();
  restoreQaRuntime(root, env);
  fs.rmSync(path.join(root, "packages/ai/dist"), { recursive: true });
  expect(() => packQaRuntime(root, env)).toThrow("missing required outputs");
});

it.each([
  "packages/ai/dist/index.mjs",
  "packages/agent-core/dist/default-only.mjs",
  "packages/ai/dist/alias.mjs",
  "packages/ai/dist/chunk.mjs",
])("rejects a present workspace package missing executable output %s", (missing) => {
  const { root, write } = createConsumerFixture();
  const directory = path.join(root, ".artifacts/ci-qa-runtime");
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  createSync(
    {
      cwd: preparedRoot,
      file: path.join(directory, "runtime.tgz"),
      gzip: true,
      filter: (file) => file !== missing,
    },
    manifest.roots,
  );
  sealArchive(root);
  write("dist/entry.js", "consumer output\n");
  expect(() => restoreQaRuntime(root, env)).toThrow(/workspace runtime/iu);
  expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe("consumer output\n");
});

it("rejects a producer missing a workspace entry point despite current core stamps", () => {
  const { root } = createConsumerFixture();
  restoreQaRuntime(root, env);
  fs.rmSync(path.join(root, "packages/ai/dist/index.mjs"));
  expect(() => packQaRuntime(root, env)).toThrow(/workspace runtime/iu);
});

it("downloads only an artifact produced in the current workflow attempt", () => {
  const workflow = readCiWorkflow();
  const producer = workflow.jobs["qa-smoke-runtime"];
  const download = requiredWorkflowStep(
    workflow.jobs["qa-smoke-ci-profile"].steps,
    "Download shared private QA runtime",
  );
  const attempt = "1";
  for (const runAttempt of [1, 2]) {
    expect(
      evaluateWorkflow(`\${{ ${download.if} }}`, {
        runAttempt,
        additionalNeeds: {
          "qa-smoke-runtime": { result: "success", outputs: { artifact_id: "123", attempt } },
        },
      }),
    ).toBe(runAttempt === 1);
  }
  expect(evaluateWorkflow(producer.outputs.attempt, { runAttempt: 1 })).toBe(1);
});

it("shares the planner's build only after the selected revision admits it", () => {
  const { jobs } = readWorkflow(".github/workflows/qa-profile-evidence.yml");
  const planner = jobs.plan_qa_profile;
  expect(planner.outputs.runtime_id).toBe("${{ steps.upload.outputs.artifact-id }}");
  expect(evaluateWorkflow(planner.outputs.runtime_attempt, { runAttempt: 2 })).toBe(2);
  const pack = requiredWorkflowStep(planner.steps, "Pack shared private QA runtime");
  expect(pack["working-directory"]).toBe("selected");
  const packCondition = `\${{ ${pack.if} }}`;
  expect(evaluateWorkflow(packCondition)).toBe(false);
  expect(
    evaluateWorkflow(packCondition, { fileHashes: { "scripts/ci-qa-runtime.mts": "present" } }),
  ).toBe(false);
  expect(
    evaluateWorkflow(packCondition, {
      fileHashes: { "selected/scripts/ci-qa-runtime.mts": "present" },
    }),
  ).toBe(true);
  const upload = requiredWorkflowStep(planner.steps, "Upload shared private QA runtime");
  const directory = "selected/.artifacts/ci-qa-runtime";
  expect(String(upload.with?.path).trim().split("\n")).toEqual([
    `${directory}/manifest.json`,
    `${directory}/runtime.tgz`,
  ]);
  expect(upload.with?.name).toContain(
    "${{ needs.validate_selected_ref.outputs.selected_revision }}",
  );

  for (const { steps } of [jobs.run_qa_profile_shard, jobs.aggregate_qa_profile]) {
    const download = requiredWorkflowStep(steps, "Download shared private QA runtime");
    expect(download.with).toMatchObject({
      "artifact-ids": "${{ needs.plan_qa_profile.outputs.runtime_id }}",
      path: directory,
      "merge-multiple": true,
    });
    for (const [id, runAttempt, enabled] of [
      ["", 1, false],
      ["42", 2, false],
      ["42", 1, true],
    ] as const) {
      const outputs = { runtime_id: id, runtime_attempt: "1" };
      expect(
        evaluateWorkflow(`\${{ ${download.if} }}`, {
          runAttempt,
          additionalNeeds: { plan_qa_profile: { result: "success", outputs } },
        }),
      ).toBe(enabled);
    }
    const restore = requiredWorkflowStep(steps, "Admit shared private QA runtime");
    const build = requiredWorkflowStep(steps, "Build private QA runtime");
    expect(restore["working-directory"]).toBe("selected");
    expect(restore).toMatchObject({ "continue-on-error": true });
    expect(restore).not.toHaveProperty("timeout-minutes");
    for (const step of [pack, upload, download]) {
      expect(step).toMatchObject({ "continue-on-error": true, "timeout-minutes": 2 });
    }
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(build));
    for (const outcome of ["failure", "skipped", "success"] as const) {
      // A failed optional transfer concludes successfully under continue-on-error.
      const step = {
        outcome,
        conclusion: outcome === "failure" ? "success" : outcome,
        outputs: {},
      };
      expect(evaluateWorkflow(`\${{ ${upload.if} }}`, { steps: { pack: step } })).toBe(
        outcome === "success",
      );
      expect(
        evaluateWorkflow(`\${{ ${restore.if} }}`, { steps: { "runtime-download": step } }),
      ).toBe(outcome === "success");
      for (const restored of ["", "true"]) {
        expect(
          evaluateWorkflow(`\${{ ${build.if} }}`, {
            steps: { "runtime-restore": { outcome, outputs: { restored } } },
          }),
        ).toBe(outcome !== "success" || restored !== "true");
      }
    }
  }
});

it("uses the qualified smoke runner pool for each automatic plan", () => {
  const workflow = readCiWorkflow();
  const producerParts = workflow.jobs["qa-smoke-runtime"].strategy.matrix.part_count;
  expect(producerParts).toHaveLength(1);
  for (const [eventName, runAttempt, partCount, backend, expected] of [
    ["push", 1, 4, "hybrid", "blacksmith-2vcpu-ubuntu-2404"],
    ["schedule", 1, 4, "hybrid", "blacksmith-2vcpu-ubuntu-2404"],
    ["pull_request", 1, 4, "hybrid", "blacksmith-4vcpu-ubuntu-2404"],
    ["pull_request", 2, 4, "blacksmith", "blacksmith-4vcpu-ubuntu-2404"],
    ["push", 2, 4, "hybrid", "ubuntu-24.04"],
    ["push", 1, 6, "hybrid", "blacksmith-4vcpu-ubuntu-2404"],
    ["push", 1, 4, "boat", "boat"],
    ["push", 1, 6, "boat", "boat-large"],
    ["push", 1, 4, "github", "ubuntu-24.04"],
  ] as const) {
    const context = {
      eventName,
      runAttempt,
      ref: "refs/heads/main",
      matrix: { part_count: partCount },
      preflightOutputs: {
        runner_profile: "hybrid",
        effective_runner_backend: backend,
        placement_runner_backend: backend === "boat" ? "hybrid" : backend,
        frozen_target: "false",
        compatibility_target: "false",
        qa_smoke_ci_matrix: JSON.stringify({ include: [{ part_count: partCount }] }),
      },
    };
    expect(evaluateWorkflow(producerParts[0], context)).toBe(partCount);
    const producer = evaluateWorkflow(workflow.jobs["qa-smoke-runtime"]["runs-on"], context);
    const consumer = evaluateWorkflow(workflow.jobs["qa-smoke-ci-profile"]["runs-on"], context);
    expect(producer).toBe(expected);
    expect(consumer).toBe(expected);
  }
});

it("keeps every smoke profile runnable after producer failure or skip and retains local build fallback", () => {
  const workflow = readCiWorkflow();
  const consumer = workflow.jobs["qa-smoke-ci-profile"];
  for (const result of ["success", "failure", "skipped"] as const) {
    expect(
      evaluateWorkflow(consumer.if, {
        preflightOutputs: { run_qa_smoke_ci: "true" },
        additionalNeeds: { "qa-smoke-runtime": { outputs: {}, result } },
      }),
    ).toBe(true);
  }
  expect(
    evaluateWorkflow(consumer.if, {
      preflightResult: "failure",
      preflightOutputs: { run_qa_smoke_ci: "true" },
    }),
  ).toBe(false);
  expect(requiredWorkflowStep(consumer.steps, "Build QA smoke runtime").if).toContain(
    "steps.runtime-restore.outputs.restored != 'true'",
  );
  expect(workflow.jobs["qa-smoke-runtime"]["continue-on-error"]).toBe(true);
  expect(
    evaluateWorkflow(workflow.jobs["qa-smoke-runtime"].if, {
      eventName: "workflow_dispatch",
      preflightOutputs: {
        run_qa_smoke_ci: "true",
        frozen_target: "false",
        compatibility_target: "false",
      },
    }),
  ).toBe(false);
  expect(
    evaluateWorkflow(workflow.jobs["qa-smoke-runtime"].if, {
      repository: "contributor/openclaw",
      preflightOutputs: {
        run_qa_smoke_ci: "true",
        frozen_target: "false",
        compatibility_target: "false",
      },
    }),
  ).toBe(false);
});

it("selects the local build after a restore exits before its fallback handler", () => {
  const root = tempDirs.make("private-qa-lock-failure-");
  fs.writeFileSync(path.join(root, ".artifacts"), "not a directory");
  const result = spawnSync(
    testNodeExecPath,
    [
      "--import",
      fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url)),
      fileURLToPath(new URL("../../scripts/ci-qa-runtime.mts", import.meta.url)),
      "restore",
    ],
    { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" },
  );
  expect(result.status).not.toBe(0);
  const consumer = readCiWorkflow().jobs["qa-smoke-ci-profile"];
  expect(
    requiredWorkflowStep(consumer.steps, "Admit shared private QA runtime")["continue-on-error"],
  ).toBe(true);
  const build = requiredWorkflowStep(consumer.steps, "Build QA smoke runtime");
  for (const restored of ["", "true"]) {
    expect(
      evaluateWorkflow(`\${{ ${build.if} }}`, {
        steps: { "runtime-restore": { outcome: "failure", outputs: { restored } } },
      }),
    ).toBe(true);
  }
  expect(
    evaluateWorkflow(`\${{ ${build.if} }}`, {
      steps: { "runtime-restore": { outcome: "success", outputs: { restored: "true" } } },
    }),
  ).toBe(false);
});

it("rejects an oversized compressed archive before reading its body", () => {
  const { root } = createConsumerFixture();
  fs.truncateSync(path.join(root, ".artifacts/ci-qa-runtime/runtime.tgz"), 256 * 1024 * 1024 + 1);
  expect(() => restoreQaRuntime(root, env)).toThrow(/size|budget/u);
});

it("rejects a nested compressed layer before it expands beyond its input", () => {
  const { root, write } = createConsumerFixture();
  write("dist/entry.js", "export const value = 1;\n");
  const archive = path.join(root, ".artifacts/ci-qa-runtime/runtime.tgz");
  const nested = gzipSync(fs.readFileSync(archive));
  fs.writeFileSync(archive, nested);
  sealArchive(root);
  expect(() => listSync({ input: gunzipSync(nested) })).not.toThrow();
  expect(() => restoreQaRuntime(root, env)).toThrow();
  expect(fs.readFileSync(path.join(root, "dist/entry.js"), "utf8")).toBe(
    "export const value = 1;\n",
  );
});

it("leaves the local build selected when the CLI cannot find an archive", () => {
  const root = tempDirs.make("private-qa-missing-");
  const output = path.join(root, "output");
  const result = execFileSync(
    testNodeExecPath,
    [
      "--import",
      fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url)),
      fileURLToPath(new URL("../../scripts/ci-qa-runtime.mts", import.meta.url)),
      "restore",
    ],
    { cwd: root, env: { ...process.env, ...env, GITHUB_OUTPUT: output }, encoding: "utf8" },
  );
  expect(result).toContain("building locally");
  expect(fs.existsSync(output)).toBe(false);
});
