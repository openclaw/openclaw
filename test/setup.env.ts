import { useRemovedDatabaseCleanup } from "./setup-removed-databases.js";
import { installTestEnv } from "./test-env.js";

process.env.VITEST = "true";

const ENV_ISOLATION_SETUP = Symbol.for("openclaw.envIsolationTestSetup");

type EnvIsolationHandle = { cleanup: () => void };

const globalState = globalThis as typeof globalThis & {
  [ENV_ISOLATION_SETUP]?: EnvIsolationHandle;
};

if (!globalState[ENV_ISOLATION_SETUP]) {
  const testEnv = await installTestEnv({ mode: "hermetic" });
  const handle: EnvIsolationHandle = {
    cleanup: () => {
      testEnv.cleanup();
      delete globalState[ENV_ISOLATION_SETUP];
    },
  };
  process.once("exit", handle.cleanup);
  globalState[ENV_ISOLATION_SETUP] = handle;
}

useRemovedDatabaseCleanup();

const { declarePostgresTestRoot, installPostgresTestRootGuard } =
  await import("./helpers/postgres-pool-roots.js");
declarePostgresTestRoot();
installPostgresTestRootGuard();
