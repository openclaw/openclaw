import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import { withTestTimeout } from "../../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir } from "../../config/sessions/session-transcript-reconcile.js";
import { isPathInside } from "../../infra/path-guards.js";
import { getGatewayContextResolver } from "../../plugins/runtime/gateway-context-binding.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
} from "../../process/gateway-work-admission.js";
import {
  collectSessionControllerTargets,
  captureSessionControllerSettlement,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../../sessions/session-controller.lifecycle.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { unregisterOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  listOpenClawRegisteredAgentDatabases,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { drainOpenClawAgentWriteQueuesForTest } from "../../state/openclaw-agent-write-admission.test-support.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  registerOpenClawStateDatabaseLifecycleListener,
} from "../../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { gatewayFixtureLifetime } from "../gateway-fixture-lifetime.test-support.js";
import { getGatewayLifecycleRuntime } from "../server-lifecycle-runtime-context.js";
import type { GatewayServerHarness } from "../server.e2e-ws-harness.js";
import { removeSessionFixtureDirectory } from "../session-fixture-directory.test-support.js";
import { disposeSessionReadContexts } from "../session-read-contexts.test-support.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { testState } from "../test-helpers.runtime-state.js";
import { installGatewayTestHooks } from "../test-helpers.server.js";

const getGatewayServerHarnessModule = createLazyRuntimeModule(
  () => import("../server.e2e-ws-harness.js"),
);

export async function settleGatewaySessionStoreFixture(dir: string) {
  await vi.waitFor(
    () =>
      expect(
        getActiveGatewayRootWorkCount({ excludeCurrent: true }),
        `Unsettled Gateway roots: ${getActiveGatewayRootWorkHolders({ excludeCurrent: true }).join(", ")}`,
      ).toBe(0),
    { timeout: SESSION_CONTROLLER_DRAIN_TIMEOUT_MS },
  );
  const root = existsSync(dir) ? realpathSync(dir) : path.resolve(dir);
  const ownsPath = (candidate: string) =>
    isPathInside(root, candidate) || isPathInside(path.resolve(dir), candidate);
  while (true) {
    const releases = [...collectSessionControllerTargets()]
      .filter(([scope]) => ownsPath(scope))
      .flatMap(
        ([scope, identities]) => captureSessionControllerSettlement({ scope, identities }) ?? [],
      );
    if (releases.length === 0) {
      break;
    }
    await Promise.all(releases);
  }
  await drainOpenClawAgentWriteQueuesForTest(ownsPath);
  const runtime = getGatewayLifecycleRuntime();
  const projection = getSessionRowProjection(runtime && getGatewayContextResolver(runtime)?.());
  if (projection) {
    await waitForSessionTranscriptIndexReconcilesInStateDir(root);
    await drainOpenClawAgentWriteQueuesForTest(ownsPath);
    await projection.ensureMaterialized();
  }
  return { root, ownsPath, projection };
}

export async function releaseGatewaySessionStoreFixture(dir: string) {
  const { root, ownsPath, projection } = await settleGatewaySessionStoreFixture(dir);
  if (testState.sessionStorePath && ownsPath(testState.sessionStorePath)) {
    testState.sessionStorePath = undefined;
  }
  const cfg = getRuntimeConfigSnapshot();
  if (cfg?.session?.store && ownsPath(cfg.session.store)) {
    const session = { ...cfg.session };
    delete session.store;
    setRuntimeConfigSnapshot({ ...cfg, session });
  }
  if (!projection) {
    await waitForSessionTranscriptIndexReconcilesInStateDir(root);
    await drainOpenClawAgentWriteQueuesForTest(ownsPath);
  }
  for (const database of listOpenClawRegisteredAgentDatabases()) {
    if (isPathInside(root, database.path)) {
      unregisterOpenClawAgentDatabase(database);
    }
  }
  await projection?.ensureMaterialized();
  await closeOpenClawAgentDatabasesAsync(root);

  const sharedDatabasePaths = new Set<string>();
  registerOpenClawStateDatabaseLifecycleListener((event) => {
    if (event.kind === "opened" && ownsPath(event.database.path)) {
      sharedDatabasePaths.add(event.database.path);
    }
  })();
  for (const databasePath of sharedDatabasePaths) {
    await withTestTimeout(
      closeOpenClawStateDatabaseByPathAsync(databasePath),
      SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
      `Timed out closing shared-state fixture database ${JSON.stringify(databasePath)} after ${SESSION_CONTROLLER_DRAIN_TIMEOUT_MS}ms; retaining fixture directory ${JSON.stringify(dir)}`,
    );
  }
}

export type GatewaySessionsSuiteSetup = (makeTempDir: (prefix: string) => string) => Promise<void>;

export function installGatewaySessionsTestResources(
  startServer: boolean,
  setup?: GatewaySessionsSuiteSetup,
) {
  const tempDirs = createTempDirTracker();
  let harness: GatewayServerHarness | undefined;
  let sharedSessionStoreDir: string | undefined;

  installGatewayTestHooks({
    scope: "suite",
    prepareServer: startServer,
    setup: async () => {
      const workspace = getRuntimeConfig().agents?.defaults?.workspace;
      if (!workspace) {
        throw new Error("Gateway sessions fixture requires a configured workspace");
      }
      await fs.mkdir(workspace, { recursive: true });
      if (startServer) {
        const { startGatewayServerHarness } = await getGatewayServerHarnessModule();
        harness = await startGatewayServerHarness();
      }
      sharedSessionStoreDir = await fs.realpath(tempDirs.make("openclaw-sessions-"));
      await setup?.((prefix) => tempDirs.make(prefix));
    },
    cleanup: () =>
      runQaGatewayFixture(
        async () => {
          await harness?.close();
        },
        async () => {
          if (harness && !gatewayFixtureLifetime.canReleaseState(harness.server)) {
            return;
          }
          for (const dir of tempDirs.dirs) {
            await releaseGatewaySessionStoreFixture(dir);
            closeOpenClawAgentDatabasesForTest(dir);
          }
          tempDirs.cleanup();
          sharedSessionStoreDir = undefined;
          harness = undefined;
        },
      ),
  });

  afterEach(async () => {
    if (!sharedSessionStoreDir) {
      return;
    }
    await releaseGatewaySessionStoreFixture(sharedSessionStoreDir);
    await removeSessionFixtureDirectory(sharedSessionStoreDir);
  });

  const requireHarness = () => {
    if (!harness) {
      throw new Error("Gateway sessions test harness was not started");
    }
    return harness;
  };
  const requireSharedSessionStoreDir = () => {
    if (!sharedSessionStoreDir) {
      throw new Error("Gateway sessions shared session store dir was not created");
    }
    return sharedSessionStoreDir;
  };
  async function withSessionTestState<T>(
    options: Parameters<typeof withOpenClawTestState>[0],
    run: (state: OpenClawTestState) => Promise<T>,
  ): Promise<T> {
    return await withOpenClawTestState(options, (state) =>
      runQaGatewayFixture(
        () => run(state),
        disposeSessionReadContexts,
        () => releaseGatewaySessionStoreFixture(requireSharedSessionStoreDir()),
      ),
    );
  }
  return { requireHarness, requireSharedSessionStoreDir, withSessionTestState };
}
