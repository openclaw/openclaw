import { useRemovedDatabaseCleanup, useTestDatabaseDrain } from "./setup-removed-databases.js";
import { installTestEnv, type TestEnvHandle } from "./test-env.js";

process.env.VITEST = "true";

const ENV_ISOLATION_SETUP = Symbol.for("openclaw.envIsolationTestSetup");

type EnvIsolationHandle = Pick<TestEnvHandle, "cleanup">;

const globalState = globalThis as typeof globalThis & {
  [ENV_ISOLATION_SETUP]?: EnvIsolationHandle;
};

if (!globalState[ENV_ISOLATION_SETUP]) {
  const testEnv = await installTestEnv({ mode: "hermetic" });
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
