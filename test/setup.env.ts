// Env-only isolation for fast shards that intentionally skip the full shared
// setup (no module mocks, no custom runner). unit-fast runs isolate:false with
// auto-curated membership, so without this any test that reads config/state
// sees the developer's real ~/.openclaw (e.g. an openclaw.json key the branch
// schema rejects deterministically fails schema-reading tests locally while CI
// stays green).
import { useRemovedDatabaseCleanup, useTestDatabaseDrain } from "./setup-removed-databases.js";
import { installTestEnv, type TestEnvHandle } from "./test-env.js";

process.env.VITEST = "true";

const ENV_ISOLATION_SETUP = Symbol.for("openclaw.envIsolationTestSetup");

type EnvIsolationHandle = Pick<TestEnvHandle, "cleanup">;

const globalState = globalThis as typeof globalThis & {
  [ENV_ISOLATION_SETUP]?: EnvIsolationHandle;
};

if (!globalState[ENV_ISOLATION_SETUP]) {
  // unit-fast is never a live lane, even when its parent shell exports live flags.
  // Hermetic mode prevents real or staged credentials/config from entering the worker.
  const testEnv = installTestEnv({ mode: "hermetic" });
  const onExit = () => handle.cleanup();
  const handle: EnvIsolationHandle = {
    cleanup: (cleanupOptions) => {
      process.removeListener("exit", onExit);
      testEnv.cleanup(cleanupOptions);
      delete globalState[ENV_ISOLATION_SETUP];
    },
  };
  process.once("exit", onExit);
  globalState[ENV_ISOLATION_SETUP] = handle;
}

useRemovedDatabaseCleanup();
useTestDatabaseDrain({ cleanup: (options) => globalState[ENV_ISOLATION_SETUP]?.cleanup(options) });

const { declarePostgresTestRoot, installPostgresTestRootGuard } =
  await import("./helpers/postgres-pool-roots.js");
declarePostgresTestRoot();
installPostgresTestRootGuard();
