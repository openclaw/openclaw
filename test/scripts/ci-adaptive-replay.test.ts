import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { evaluateAdaptiveCapture } from "../../scripts/lib/ci-adaptive-evaluation.mjs";
import { decodeTestObservations } from "../../scripts/lib/ci-test-observations.mjs";
import { createRuntimeImportGraph } from "../../scripts/lib/runtime-import-closure.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const owner = "src/logging/logger.browser-import.test.ts";
const changed = "src/shared/detached-async-context.ts";
const sibling = "src/ci-replay-unaffected.test.ts";
type DependencyFile = { file: string; dependencies: string[] | null };

it("replays a historical import regression through full and selected executions", async ({
  signal,
  onTestFinished,
}) => {
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  return lifetime.run(async () => {
    const root = lifetime.createTempDir("ci-adaptive-replay-");
    const nestedEnv = createNestedGitEnv();
    const sourceRoot = process.cwd();
    const reporter = "scripts/lib/vitest-resource-reporter.mts";
    const importFresh = "src/plugin-sdk/test-helpers/import-fresh.ts";
    let sources: string[];
    const aliases = new Map<string, string>([
      ["openclaw/plugin-sdk/test-fixtures", path.join(root, importFresh)],
    ]);
    {
      using graph = createRuntimeImportGraph(
        sourceRoot,
        ["src/logging/logger.ts", "src/infra/tmp-openclaw-dir.ts", importFresh, reporter],
        { includeDynamicImports: true },
      );
      sources = graph.collect([
        "src/logging/logger.ts",
        "src/infra/tmp-openclaw-dir.ts",
        importFresh,
        reporter,
      ]);
      for (const file of sources) {
        if (!/\.[cm]?[jt]s$/.test(file)) {
          continue;
        }
        for (const edge of graph.dependencies(file)) {
          if (
            !edge.specifier.startsWith(".") &&
            edge.resolvedFileName &&
            !edge.isExternalLibraryImport
          ) {
            aliases.set(
              edge.specifier,
              path.join(root, path.relative(sourceRoot, edge.resolvedFileName)),
            );
          }
        }
      }
    }
    for (const file of new Set([
      ...sources,
      owner,
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "tsconfig.json",
      "scripts/ci-adaptive-model.json",
    ])) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(sourceRoot, file), target);
    }
    fs.symlinkSync(
      fs.realpathSync("node_modules"),
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const write = (file: string, contents: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), contents);
    };
    write(".gitignore", ".artifacts/\n.cache/\nnode_modules/\n");
    write(sibling, 'import {it,expect} from "vitest"; it("unaffected",()=>expect(2+2).toBe(4));');
    write(
      "test/vitest/vitest.unit-fast.config.ts",
      `export default ${JSON.stringify({
        cacheDir: path.join(root, ".cache/vite"),
        resolve: {
          alias: [...aliases]
            .toSorted(([left], [right]) => right.length - left.length)
            .map(([find, replacement]) => ({ find, replacement })),
        },
        test: {
          name: "unit-fast",
          include: [owner, sibling],
          pool: "forks",
          maxWorkers: 1,
          isolate: true,
          experimental: { recordDependencies: true },
        },
      })};`,
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env: nestedEnv, encoding: "utf8" }).trim();
    const commit = () => {
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "replay",
      );
    };
    git("init", "-q");
    commit();
    const cli = path.join(
      path.dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))),
      "vitest.mjs",
    );
    const run = async (name: string, expected: number, selected: string[] = []) => {
      const directory = path.join(root, ".artifacts", name);
      fs.mkdirSync(directory, { recursive: true });
      const result = await lifetime.track(
        runNodeScript(
          [
            cli,
            "run",
            "--config",
            "test/vitest/vitest.unit-fast.config.ts",
            "--configLoader",
            "runner",
            "--reporter=json",
            `--reporter=${path.join(root, reporter)}`,
            `--outputFile=${path.join(directory, "results.json")}`,
            ...selected,
          ],
          {
            ...nestedEnv,
            CI: "1",
            GITHUB_ACTIONS: "",
            GITHUB_REPOSITORY: "example/project",
            GITHUB_RUN_ID: name === "baseline" ? "100" : "200",
            GITHUB_RUN_ATTEMPT: "1",
            OPENCLAW_VITEST_OBSERVATION_DIR: directory,
            OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY: "",
            OPENCLAW_VITEST_OBSERVATION_AUDIT_CONFIG: "",
            OPENCLAW_VITEST_INCLUDE_FILE: "",
            OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: "",
            NODE_OPTIONS: "",
          },
          undefined,
          { cwd: root, signal, maxBuffer: 2 * 1024 * 1024 },
        ),
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(expected);
      const capture = JSON.parse(
        fs.readFileSync(path.join(directory, "observations.json"), "utf8"),
      );
      return {
        capture,
        evaluation: evaluateAdaptiveCapture(capture),
        results: JSON.parse(fs.readFileSync(path.join(directory, "results.json"), "utf8")),
      };
    };
    const baseline = await run("baseline", 0);
    expect(baseline.evaluation.outcomes).toEqual({ passed: 2, failed: 0, unknown: 0 });
    const baselineObservations = decodeTestObservations(baseline.capture.observations);
    const baselineFiles: DependencyFile[] = baselineObservations.invocations[0]!.files;
    const ownerGraph = baselineFiles.find((file) => file.file === owner);
    expect(ownerGraph?.dependencies).toContain(changed);
    const original = fs.readFileSync(path.join(root, changed), "utf8");
    const fault = original.replace("process.getBuiltinModule?.(", "process.getBuiltinModule(");
    expect(fault).not.toBe(original);
    write(changed, fault);
    commit();
    const bundle = (miss: boolean) => {
      const observations = structuredClone(baselineObservations);
      if (miss) {
        const files: DependencyFile[] = observations.invocations[0]!.files;
        for (const file of files) {
          if (file.file === owner) {
            file.dependencies = file.dependencies!.filter((dependency) => dependency !== changed);
          } else {
            file.dependencies!.push(changed);
          }
        }
      }
      const prior = { ...baseline.capture, observations };
      const now = new Date().toISOString();
      write(
        ".artifacts/ci-adaptive-priors.json",
        JSON.stringify({
          version: 1,
          repository: "example/project",
          cutoffAt: now,
          restoredAt: now,
          consumer: {
            runId: "200",
            runAttempt: "1",
            revision: git("rev-parse", "HEAD"),
            tree: git("rev-parse", "HEAD^{tree}"),
          },
          candidates: [
            {
              artifactId: 1,
              runId: 100,
              runAttempt: 1,
              createdAt: baseline.capture.source.exportedAt,
              archiveSha256: "a".repeat(64),
              memberPath: "node-replay/observations.json",
              memberSha256: createHash("sha256").update(JSON.stringify(prior)).digest("hex"),
              observations: prior,
              comparison: {
                baseRevision: baselineObservations.context.revision,
                baseTree: baselineObservations.context.tree,
                headRevision: git("rev-parse", "HEAD"),
                headTree: git("rev-parse", "HEAD^{tree}"),
                changedFiles: [changed],
              },
            },
          ],
          fallbackReasons: [],
        }),
      );
    };
    bundle(false);
    const full = await run("fault-full", 1);
    expect(full.evaluation.fallbackReasons).toEqual([]);
    expect(full.evaluation.selection).toMatchObject({
      selected: 1,
      omitted: 1,
      failedSelected: 1,
      failedOmitted: 0,
      unknown: 0,
    });
    const selected = full.capture.preExecution.decision.graph.candidateFiles.map(
      (file: { file: string }) => file.file,
    );
    expect(selected).toEqual([owner]);
    const replay = await run("fault-selected", 1, selected);
    expect(replay.evaluation.outcomes).toEqual({ passed: 0, failed: 1, unknown: 0 });
    const failureNames = (results: typeof full.results) =>
      results.testResults.flatMap(
        (file: { assertionResults: { status: string; fullName: string }[] }) =>
          file.assertionResults
            .filter((test) => test.status === "failed")
            .map((test) => test.fullName),
      );
    expect(failureNames(full.results)).toEqual([
      "logging/logger import disables file logging when imported in a browser-like environment",
    ]);
    expect(failureNames(replay.results)).toEqual(failureNames(full.results));

    bundle(true);
    const missed = await run("miss-full", 1);
    expect(missed.evaluation.fallbackReasons).toEqual([]);
    expect(missed.evaluation.selection).toMatchObject({ failedSelected: 0, failedOmitted: 1 });
    const wrongSelection = missed.capture.preExecution.decision.graph.candidateFiles.map(
      (file: { file: string }) => file.file,
    );
    expect(wrongSelection).toEqual([sibling]);
    const wrong = await run("miss-selected", 0, wrongSelection);
    expect(wrong.evaluation.outcomes).toEqual({ passed: 1, failed: 0, unknown: 0 });
    write(changed, original);
    commit();
    fs.unlinkSync(path.join(root, ".artifacts/ci-adaptive-priors.json"));
    expect((await run("fixed", 0)).evaluation.outcomes).toEqual({
      passed: 2,
      failed: 0,
      unknown: 0,
    });
  });
}, 90_000);
