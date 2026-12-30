import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH } from "../../scripts/lib/package-lifecycle-marker.mjs";
import {
  collectRuntimeImportClosure,
  createRuntimeImportGraph,
} from "../../scripts/lib/runtime-import-closure.mts";
import {
  type DependencyInputAudit,
  projectDependencyInputs,
} from "../../scripts/pr-lib/materialize-dependencies.mjs";
import { nativeProtocolOutputDirectories } from "../../scripts/prepare-native-protocol.mjs";
import { protocolValidatorOutputs } from "../../scripts/prepare-protocol-validators.mjs";
import {
  acceptsWorkflowPaths,
  readWorkflow,
  testNodeExecPath,
  TSX_IMPORT,
} from "./ci-workflow.test-support.js";

const components = [
  "scripts/pr",
  "scripts/pr-lib",
  ...readFileSync("scripts/pr-lib/wrapper-components.txt", "utf8").trim().split("\n"),
];

const dependencyInputs = JSON.parse(
  readFileSync("scripts/pr-lib/dependency-inputs.json", "utf8"),
) as DependencyInputAudit;

const wrapperRoots = [
  "src/infra/gateway-state-owner.ts",
  "src/plugins/discovery.ts",
  "src/infra/sqlite-readonly-location.worker.ts",
];

it("includes the source install hooks and protocol generators in frozen PR inputs", () => {
  const { bin, scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    bin: { openclaw: string };
    scripts: Record<string, string>;
  };
  const native = JSON.parse(readFileSync("scripts/native-protocol-inputs.json", "utf8")) as {
    files: string[];
    directories: string[];
  };
  const hooks = ["pnpm:devPreinstall", "preinstall", "postinstall", "prepare"].map((hook) => {
    const command = scripts[hook] ?? "";
    expect(command).toMatch(/^node \S+$/u);
    return command.slice("node ".length);
  });
  const sources = collectRuntimeImportClosure(process.cwd(), [
    ...hooks,
    "scripts/generate-kysely-types.mts",
    "scripts/prepare-protocol-validators.mjs",
    "scripts/tsx.mjs",
    "scripts/generate-gateway-validators.mts",
    "scripts/generate-control-ui-validators.mts",
  ]);
  const files = new Set([
    ...sources,
    ...native.files,
    bin.openclaw,
    "scripts/runtime-postbuild-shared.mts",
    "scripts/protocol-gen-swift.js",
    "scripts/protocol-gen-kotlin.js",
    "scripts/lib/protocol-codegen-schema.js",
    ...native.directories.map((directory) => `${directory}/schema.ts`),
    "src/gateway/methods/new.ts/README.md",
    "src/gateway/methods/nested/inputs.json/child.spec.md",
    "SRC/gateway/methods/alias.MTS/ignored.test.ts",
    ".oxfmtrc.jsonc",
    "ui/tsconfig.json",
    "packages/gateway-protocol/src/schema.spec.ts",
    "packages/gateway-protocol/src/schema.test.fixture.ts",
    "packages/gateway-protocol/src/schema.TEST.ts",
    "packages/normalization-core/src/format.cts",
    "packages/normalization-core/src/format.cjs",
    ".artifacts/kysely/inputs.sha256",
    ".artifacts/protocol-validators/ui.sha256",
    ".artifacts",
    `${PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH}/unexpected.txt`,
    ".pr-bin/extra.txt",
    ".PR-BIN",
    ".pr-dependency-check",
    ".pr-dependency-check/extra.txt",
    ".PR-DEPENDENCY-CHECK",
    ".Pr-Dependency-Check/extra.txt",
    "node_modules/.pnpm/lock.yaml",
    "ui/node_modules",
    "ui/NODE_MODULES",
    "extensions/plugin/node_modules/extra.txt",
    ...Object.values(nativeProtocolOutputDirectories).map(
      (dir) => `${dir}/.cache/native-protocol.sha256`,
    ),
    ...protocolValidatorOutputs.map((output) =>
      output.endsWith(".generated") ? `${output}/unexpected.txt` : output,
    ),
  ]);
  const rows = Array.from(files, (file) => `100644 blob fixture\t${file}`);
  const { inputs } = projectDependencyInputs(
    [
      ...rows,
      "100644 blob fixture\t.pr-dependency-check-sibling",
      "100644 blob fixture\tui/node_modules-extra",
      "100644 blob fixture\tscripts/protocol-gen-swift.extra.js",
      "100644 blob fixture\tscripts/runtime-postbuild-shared.extra.mts",
      "100644 blob fixture\tpackages/gateway-protocol/src/schema.test.ts",
      "100644 blob fixture\tsrc/gateway/methods/native.spec.ts",
      "100644 blob fixture\tsrc/gateway/methods/ignored.spec.ts/README.md",
      "100644 blob fixture\tsrc/gateway/methods/ignored.test.ts/deeper.js",
      "100644 blob fixture\tsrc/gateway/methods/new.ts-extra/README.md",
      "100644 blob fixture\tsrc/gateway/methods-extra/native.ts",
      "100644 blob fixture\tsrc/gateway/methods-extra/new.ts/README.md",
    ],
    dependencyInputs,
  );
  expect(inputs).toEqual(rows);
  for (const path of ["dist", "DIST", "Dist/link"]) {
    const dist = projectDependencyInputs([`120000 blob fixture\t${path}`], dependencyInputs);
    expect(dist.hasDist).toBe(true);
  }
});

it("retains wrapper runtime dependencies and Darwin inputs inside excluded namespaces", () => {
  const workflow = readWorkflow(".github/workflows/pr-tooling-darwin.yml");
  const paths = workflow.on.pull_request.paths as string[];
  const workerInputs = JSON.parse(
    execFileSync(
      testNodeExecPath,
      [
        "--import",
        TSX_IMPORT,
        "--input-type=module",
        "-e",
        `import {
          preservedModuleBuildAssets, preservedModuleBuildSources, vitestWorkerBuildEntries,
        } from "./scripts/lib/vitest-worker-build-entries.mts";
        import { vitestWorkerDeclarationEntries } from "./scripts/lib/vitest-worker-declarations.mts";
        import { vitestWorkerRuntimeAssets } from "./scripts/lib/package-root-modules.mts";
        console.log(JSON.stringify([
          ...Object.values(vitestWorkerBuildEntries),
          ...Object.values(vitestWorkerDeclarationEntries),
          ...preservedModuleBuildSources,
          ...preservedModuleBuildAssets.filter(file => /\\.[cm]?[jt]s$/u.test(file)),
          ...vitestWorkerRuntimeAssets,
        ]));`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    ),
  ) as string[];
  const roots = [
    "scripts/run-vitest.mjs",
    "scripts/run-vitest-child.mts",
    "scripts/lib/vitest-worker-bootstrap.mts",
    "scripts/lib/vitest-worker-compiler.mts",
    "test/vitest/vitest.tooling.config.ts",
    "test/non-isolated-runner.ts",
    "test/setup.ts",
    "test/vitest/vitest.node-policy.global-setup.ts",
    "test/vitest/vitest.jsdom-preload.mts",
    ...workflow.jobs.darwin.steps.flatMap((step: { run?: string }) =>
      step.run?.startsWith("node scripts/run-vitest.mjs ")
        ? step.run.split(/\s+/u).filter((arg) => arg.endsWith(".test.ts"))
        : [],
    ),
    ...workerInputs,
  ];
  using graph = createRuntimeImportGraph(process.cwd(), [...wrapperRoots, ...roots], {
    includeDynamicImports: true,
  });
  expect(
    graph
      .collect(wrapperRoots)
      .filter(
        (file) =>
          !components.some((component) => file === component || file.startsWith(`${component}/`)),
      ),
  ).toEqual([]);
  const inputs = new Set([...components, ...dependencyInputs.files, ...graph.collect(roots)]);
  const excludedInputs = [...inputs].filter(
    (file) =>
      /^scripts\/lib\/ci-.*\.(?:mts|mjs)$/u.test(file) ||
      file === "scripts/lib/database-worker-compat.mts" ||
      file.startsWith("test/scripts/pr-ci-sweeper") ||
      file.startsWith("test/helpers/") ||
      file.startsWith("test/vitest/") ||
      file.startsWith("src/test-utils/") ||
      /^test\/scripts\/pr-.*\.test\.ts$/u.test(file),
  );
  expect(excludedInputs.length).toBeGreaterThan(0);
  expect(excludedInputs.filter((file) => !acceptsWorkflowPaths(paths, [file]))).toEqual([]);
});
