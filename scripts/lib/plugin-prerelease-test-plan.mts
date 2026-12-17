import { DOCKER_E2E_CAMPAIGNS } from "./docker-e2e-scenarios.mts";

const staticChecks = Object.freeze([
  {
    check: "test:extensions:package-boundary:compile",
    checkName: "checks-plugin-prerelease-package-boundary-compile",
    command: "pnpm run test:extensions:package-boundary:compile",
  },
  {
    check: "test:extensions:package-boundary:canary",
    checkName: "checks-plugin-prerelease-package-boundary-canary",
    command: "pnpm run test:extensions:package-boundary:canary",
  },
  {
    check: "live-ish-availability",
    checkName: "checks-plugin-prerelease-live-ish-availability",
    command: "node --import tsx scripts/plugin-prerelease-liveish-matrix.mts",
  },
]);

export async function resolvePluginPrereleaseExtensionRuntime({
  fullReleaseValidation,
  env = process.env,
}: {
  fullReleaseValidation: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  test_runtime_policy: "node" | "bun-all" | "dual-all";
  requires_bun: boolean;
}> {
  const explicitPolicy = env.OPENCLAW_CI_TEST_RUNTIME_POLICY?.trim();
  const policy = explicitPolicy
    ? (await import("./ci-test-runtime.mts")).resolveCiTestRuntimePolicy(env)
    : fullReleaseValidation
      ? "dual-all"
      : "bun-all";
  return { test_runtime_policy: policy, requires_bun: policy !== "node" };
}

export async function resolvePluginPrereleaseExtensionRuntimes({
  planGroups,
  vitestArgs = [],
  cwd = process.cwd(),
  ...options
}: Parameters<typeof resolvePluginPrereleaseExtensionRuntime>[0] & {
  planGroups: readonly { config: string; roots: readonly string[] }[];
  vitestArgs?: readonly string[];
  cwd?: string;
}) {
  const { test_runtime_policy } = await resolvePluginPrereleaseExtensionRuntime(options);
  const { ciTestShardRuntimes } = await import("./ci-test-runtime.mts");
  return ciTestShardRuntimes(
    {
      groups: planGroups.map((group) => ({
        configs: [group.config],
        includePatterns: group.roots.map((root) =>
          root.endsWith(".test.ts") ? root : `${root}/**/*.test.ts`,
        ),
        vitestArgs,
      })),
    },
    test_runtime_policy,
    cwd,
  ).map((test_runtime) => ({
    test_runtime_policy,
    test_runtime,
    requires_bun: test_runtime === "bun",
  }));
}

export function createPluginPrereleaseTestPlan() {
  return {
    dockerLanes: [...DOCKER_E2E_CAMPAIGNS.plugin],
    staticChecks: [...staticChecks],
  };
}
