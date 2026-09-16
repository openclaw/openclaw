const TSGO_CORE_TEST_MAX_ROOTS = 720;

// Test files that import built runtime declarations from dist/. Their type-check
// shard needs those .d.ts present, so the shard runner builds the typed runtime
// dist entries before checking a shard that owns one of these files. Each entry
// names the repo-relative POSIX test path and the shard that owns it; the
// boundary check enforces one owner per root, and a guard test asserts each
// named owner actually includes its file.
export const TSGO_CORE_TEST_DIST_DEPENDENT_FILES: readonly {
  file: string;
  shard: string;
}[] = [
  {
    file: "src/agents/embedded-agent-runner.retry-after-failover.e2e.test.ts",
    shard: "agents-root",
  },
];

export const TSGO_CORE_TEST_SHARDS = [
  {
    name: "agents-root",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.agents-root.json",
  },
  {
    name: "agents-other",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.agents-other.json",
  },
  {
    name: "agents-tools",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.agents-tools.json",
  },
  {
    name: "gateway-root",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.gateway-root.json",
  },
  {
    name: "gateway-server",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.gateway-server.json",
  },
  {
    name: "gateway-other",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.gateway-other.json",
  },
  { name: "infra", group: "src", config: "test/tsconfig/tsconfig.core.test.infra.json" },
  {
    name: "state-logging",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.state-logging.json",
  },
  { name: "commands", group: "src", config: "test/tsconfig/tsconfig.core.test.commands.json" },
  {
    name: "plugins-platform",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.plugins-platform.json",
  },
  {
    name: "config-cli",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.config-cli.json",
  },
  { name: "messaging", group: "src", config: "test/tsconfig/tsconfig.core.test.messaging.json" },
  { name: "services", group: "src", config: "test/tsconfig/tsconfig.core.test.services.json" },
  { name: "other", group: "src", config: "test/tsconfig/tsconfig.core.test.other.json" },
  {
    name: "ui-pages",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-pages.json",
  },
  {
    name: "ui-e2e",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-e2e.json",
  },
  { name: "ui-other", group: "ui", config: "test/tsconfig/tsconfig.core.test.ui-other.json" },
  {
    name: "packages",
    group: "packages",
    config: "test/tsconfig/tsconfig.test.packages.json",
    sparseRoots: ["packages", "src", "ui/src"],
  },
  {
    name: "plugin-sdk",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.plugin-sdk.json",
  },
  {
    name: "commands-doctor",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.commands-doctor.json",
  },
  {
    name: "cli-update",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.cli-update.json",
  },
  {
    name: "gateway-methods",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.gateway-methods.json",
  },
  {
    name: "ui-chat",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-chat.json",
  },
  {
    name: "agents-sessions",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.agents-sessions.json",
  },
  {
    name: "services-cron",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.services-cron.json",
  },
  {
    name: "ui-app",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-app.json",
  },
  {
    name: "ui-components",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-components.json",
  },
  {
    name: "templates",
    group: "src",
    config: "test/tsconfig/tsconfig.core.test.templates.json",
  },
  {
    name: "ui-e2e-chat",
    group: "ui",
    config: "test/tsconfig/tsconfig.core.test.ui-e2e-chat.json",
  },
] as const;

export const TSGO_ROOT_TEST_SHARDS = [
  { name: "test-root-tooling", config: "test/tsconfig/tsconfig.test.root.tooling.json" },
  { name: "test-root-scripts", config: "test/tsconfig/tsconfig.test.root.scripts.json" },
  { name: "test-root-e2e", config: "test/tsconfig/tsconfig.test.root.e2e.json" },
  { name: "test-root-other", config: "test/tsconfig/tsconfig.test.root.other.json" },
] as const;

export function expandTsgoExecutionGraphs(
  graphs: readonly { name: string; config: string }[],
): readonly { name: string; config: string }[] {
  return graphs.flatMap((graph) =>
    graph.config === "test/tsconfig/tsconfig.test.root.json" ? [...TSGO_ROOT_TEST_SHARDS] : [graph],
  );
}

export const TSGO_CORE_GRAPHS = [
  { name: "core", config: "tsconfig.core.json" },
  { name: "ui", config: "tsconfig.ui.json" },
  ...TSGO_CORE_TEST_SHARDS.map((shard) => ({
    name: `core-test-${shard.name}`,
    config: shard.config,
  })),
];

export const TSGO_CI_ADDITIONAL_GRAPHS = [
  { name: "extensions", config: "tsconfig.extensions.json" },
  { name: "extensions-test", config: "test/tsconfig/tsconfig.extensions.test.json" },
  { name: "scripts", config: "tsconfig.scripts.json" },
  { name: "test-root", config: "test/tsconfig/tsconfig.test.root.json" },
] as const;

export const TSGO_CI_GRAPHS = [...TSGO_CORE_GRAPHS, ...TSGO_CI_ADDITIONAL_GRAPHS];

export function resolveCiTsgoGraphs(names: readonly string[]) {
  if (names.length === 0) {
    throw new Error("CI type graph names must be nonempty, unique, and canonical");
  }
  const selected = new Set<string>();
  const candidates = [...TSGO_CI_GRAPHS, ...TSGO_ROOT_TEST_SHARDS];
  return names.map((name) => {
    const graph = candidates.find((candidate) => candidate.name === name);
    const overlapsRoot =
      name === "test-root"
        ? TSGO_ROOT_TEST_SHARDS.some((shard) => selected.has(shard.name))
        : TSGO_ROOT_TEST_SHARDS.some((shard) => shard.name === name) && selected.has("test-root");
    if (!graph || selected.has(name) || overlapsRoot) {
      throw new Error("CI type graph names must be nonempty, unique, and canonical");
    }
    selected.add(name);
    return graph;
  });
}

function isChangedCiTsgoInput(file: string): boolean {
  // This module's consumers are verified by compiler membership below; other
  // JSON may configure the build or compiler and must retain full coverage.
  if (file === "scripts/lib/ci-test-native-bun-qualification.json") {
    return true;
  }
  return (
    /^(?:src|ui|packages|extensions|scripts|test)\/.+\.[cm]?[jt]sx?$/u.test(file) &&
    !/\.d\.[cm]?ts$/u.test(file)
  );
}

export function resolveChangedCiTsgoInputs(
  paths: readonly string[],
  exists?: (file: string) => boolean,
): readonly string[] | undefined {
  const compilerPaths = paths.filter(
    (file) => !/\.mdx?$/u.test(file) && !/^ui\/.+\.css$/u.test(file),
  );
  if (
    compilerPaths.length === 0 ||
    !compilerPaths.every(isChangedCiTsgoInput) ||
    (exists && !compilerPaths.every(exists))
  ) {
    return undefined;
  }
  return compilerPaths;
}

export function selectChangedCiTsgoGraphs(
  paths: readonly string[],
  graphs: readonly { config: string; files: readonly string[] }[],
  options: { scope?: "all" | "noncore" } = {},
): readonly { name: string; config: string }[] | undefined {
  const compilerPaths = resolveChangedCiTsgoInputs(paths);
  const candidates = expandTsgoExecutionGraphs(
    options.scope === "noncore" ? TSGO_CI_ADDITIONAL_GRAPHS : TSGO_CI_GRAPHS,
  );
  if (
    !compilerPaths ||
    (options.scope === "noncore" &&
      !compilerPaths.every((file) => file.startsWith("extensions/"))) ||
    graphs.length !== candidates.length ||
    candidates.some(
      (expected) => graphs.filter((graph) => graph.config === expected.config).length !== 1,
    ) ||
    compilerPaths.some((file) => !graphs.some((graph) => graph.files.includes(file)))
  ) {
    return undefined;
  }
  return candidates.filter((expected) =>
    graphs.some(
      (graph) =>
        graph.config === expected.config &&
        compilerPaths.some((file) => graph.files.includes(file)),
    ),
  );
}

export type TsgoCoreTestShard = (typeof TSGO_CORE_TEST_SHARDS)[number];

export const TSGO_TARGETED_TEST_SHARED_SHARDS = [
  {
    name: "extension-declarations",
    config: "test/tsconfig/tsconfig.test.extension-declarations.json",
    sparseRoots: ["extensions", "src", "ui/src"],
  },
] as const;

/**
 * Configs of the selected shards that own a dist-dependent test file. The shard
 * runner builds the typed runtime dist entries before checking these so the
 * `../../dist/*.js` imports resolve to real declarations instead of TS2307.
 */
export function selectDistDependentTsgoCoreTestConfigs(
  shards: readonly { name: string; config: string }[],
): string[] {
  const dependentShardNames = new Set<string>(
    TSGO_CORE_TEST_DIST_DEPENDENT_FILES.map((entry) => entry.shard),
  );
  const configByName = new Map<string, string>(
    TSGO_CORE_TEST_SHARDS.map((shard) => [shard.name, shard.config]),
  );
  const selectedConfigs = new Set(shards.map((shard) => shard.config));
  return [...dependentShardNames]
    .map((name) => configByName.get(name))
    .filter((config): config is string => config !== undefined && selectedConfigs.has(config));
}

export function selectTsgoCoreTestShards(
  requestedGroup?: string,
): readonly { name: string; config: string }[] | undefined {
  if (requestedGroup === "root") {
    return TSGO_ROOT_TEST_SHARDS;
  }
  if (!requestedGroup) {
    return TSGO_CORE_TEST_SHARDS;
  }
  const selected = TSGO_CORE_TEST_SHARDS.filter((shard) => shard.group === requestedGroup);
  if (selected.length === 0) {
    return undefined;
  }
  return [...selected, ...TSGO_TARGETED_TEST_SHARED_SHARDS];
}

export function selectTsgoCoreTestStripe(
  stripeSpec: string,
): readonly { name: string; config: string }[] | undefined {
  const match = /^([1-9]\d*)(?:-([1-9]\d*))?\/([1-9]\d*)$/u.exec(stripeSpec);
  if (!match) {
    return undefined;
  }
  const stripe = Number(match[1]);
  const lastStripe = Number(match[2] ?? match[1]);
  const stripeCount = Number(match[3]);
  if (
    ![stripe, lastStripe, stripeCount].every(Number.isSafeInteger) ||
    stripe > lastStripe ||
    lastStripe > stripeCount
  ) {
    return undefined;
  }
  return TSGO_CORE_TEST_SHARDS.filter((_, index) => {
    const owner = (index % stripeCount) + 1;
    return owner >= stripe && owner <= lastStripe;
  });
}

export function findOversizedTsgoCoreTestShards(params: {
  maxRoots?: number;
  shards: readonly { name: string; roots: readonly string[] }[];
}): string[] {
  const maxRoots = params.maxRoots ?? TSGO_CORE_TEST_MAX_ROOTS;
  return params.shards
    .filter((shard) => shard.roots.length > maxRoots)
    .map(
      (shard) =>
        `${shard.name}: ${shard.roots.length} test roots exceeds the advisory ${maxRoots} limit; rebalance when convenient`,
    );
}

export function findTsgoCoreTestShardViolations(params: {
  canonicalRoots: readonly string[];
  shards: readonly { name: string; roots: readonly string[] }[];
}): string[] {
  const canonical = new Set(params.canonicalRoots);
  const owners = new Map<string, string[]>();
  const violations: string[] = [];

  for (const shard of params.shards) {
    for (const root of shard.roots) {
      const rootOwners = owners.get(root) ?? [];
      rootOwners.push(shard.name);
      owners.set(root, rootOwners);
    }
  }

  for (const root of canonical) {
    const rootOwners = owners.get(root) ?? [];
    if (rootOwners.length === 0) {
      violations.push(`unassigned: ${root}`);
    } else if (rootOwners.length > 1) {
      violations.push(`assigned ${rootOwners.length} times (${rootOwners.join(", ")}): ${root}`);
    }
  }
  for (const [root, rootOwners] of owners) {
    if (!canonical.has(root)) {
      violations.push(`not in the canonical core-test graph (${rootOwners.join(", ")}): ${root}`);
    }
  }

  return violations;
}

export function isChangedTsgoCoreTestInput(file: string): boolean {
  return (
    /^(?:src|ui|packages|test)\/.+\.[cm]?[jt]sx?$/u.test(file) &&
    !/\.d\.[cm]?ts$/u.test(file) &&
    !/^test\/.+\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)
  );
}

export function selectChangedTsgoCoreTestShards(
  paths: readonly string[],
  graphs: readonly { config: string; roots: readonly string[]; files: readonly string[] }[],
): readonly { name: string; config: string }[] | undefined {
  if (paths.length === 0 || !paths.every(isChangedTsgoCoreTestInput)) {
    return undefined;
  }
  const changedTestRoots = paths.filter((file) =>
    /^(?:src|ui|packages)\/.+\.test\.tsx?$/u.test(file),
  );
  const testConfigs = new Set<string>(TSGO_CORE_TEST_SHARDS.map((shard) => shard.config));
  const testGraphs = graphs.filter((graph) => testConfigs.has(graph.config));
  if (
    graphs.length !== TSGO_CORE_GRAPHS.length ||
    TSGO_CORE_GRAPHS.some(
      (expected) => graphs.filter((graph) => graph.config === expected.config).length !== 1,
    ) ||
    changedTestRoots.some(
      (file) => testGraphs.filter((graph) => graph.roots.includes(file)).length !== 1,
    ) ||
    paths.some((file) => !testGraphs.some((graph) => graph.files.includes(file))) ||
    graphs.some(
      (graph) =>
        !testConfigs.has(graph.config) &&
        changedTestRoots.some((file) => graph.files.includes(file)),
    )
  ) {
    return undefined;
  }
  return TSGO_CORE_TEST_SHARDS.filter((shard) =>
    testGraphs.some(
      (graph) => graph.config === shard.config && paths.some((file) => graph.files.includes(file)),
    ),
  );
}

export function orderChangedTsgoCoreTestShards(
  shards: readonly { name: string; config: string }[],
  paths: readonly string[],
  graphs: readonly { config: string; roots: readonly string[] }[],
): readonly { name: string; config: string }[] {
  const changedTests = new Set(
    paths.filter((file) => /^(?:src|ui|packages)\/.+\.test\.tsx?$/u.test(file)),
  );
  const owners = new Set(
    graphs
      .filter((graph) => graph.roots.some((root) => changedTests.has(root)))
      .map((graph) => graph.config),
  );
  return [
    ...shards.filter((shard) => owners.has(shard.config)),
    ...shards.filter((shard) => !owners.has(shard.config)),
  ];
}
