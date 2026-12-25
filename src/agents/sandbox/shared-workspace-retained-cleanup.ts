import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { execContainer } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { withSandboxContainerLifecycle } from "./container-lifecycle.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import { bindPodmanSandboxEngine } from "./podman-runtime.js";
import { pendingSandboxWorkspaceActivation } from "./registry-lifecycle.js";
import { readSharedWorkspaceMigrations, writeSharedWorkspaceMigration } from "./registry.js";
import { shouldPruneSandboxRegistryEntry } from "./registry.kernel.js";
import {
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceEngineStore,
  createSharedWorkspaceProbeSignal,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import { sharedWorkspaceFilesReady } from "./shared-workspace-files.js";
import { assertRetainedSharedWorkspaceRuntimeStopped } from "./shared-workspace-retained.js";
import { resolveSandboxAgentId, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

export async function markRetainedSharedWorkspaceReplaced(
  rootDir: string,
  guard: WorkspaceStateGuard | undefined,
  assertCurrent: () => void,
  config?: OpenClawConfig,
): Promise<boolean> {
  const effectiveConfig = config ?? (await captureRuntimeConfigAsyncReader({ assertCurrent })());
  const root = resolveSandboxHostPathViaExistingAncestor(rootDir);
  const agentIds = listAgentIds(effectiveConfig);
  const checkouts = new Set(
    agentIds.map((agentId) =>
      resolveSandboxHostPathViaExistingAncestor(resolveAgentWorkspaceDir(effectiveConfig, agentId)),
    ),
  );
  const managedRoots = new Map(
    agentIds.map((agentId) => {
      const paths = resolveSandboxWorkspaceLayoutPaths({
        cfg: {
          ...resolveSandboxConfigForAgent(effectiveConfig, agentId),
          scope: "shared",
          workspaceAccess: "none",
        },
        rawSessionKey: "shared",
      });
      return [resolveSandboxHostPathViaExistingAncestor(paths.workspaceRoot), paths] as const;
    }),
  );
  const readyRoots = new Map<string, boolean>();
  let replacementReady = true;
  for (const migration of await readSharedWorkspaceMigrations(undefined, true)) {
    if (migration.replacementReadyAtMs !== undefined) {
      continue;
    }
    const replacementRoot = resolveSandboxHostPathViaExistingAncestor(migration.rootDir);
    const recordedWorkspace = resolveSandboxHostPathViaExistingAncestor(
      migration.runtime.entry.workspaceDir ?? migration.rootDir,
    );
    const managed =
      migration.runtime.entry.sessionKey === "shared" && !checkouts.has(recordedWorkspace)
        ? managedRoots.get(recordedWorkspace)
        : undefined;
    if (
      replacementRoot !== root &&
      (migration.runtime.entry.sessionKey !== "shared" || recordedWorkspace !== root)
    ) {
      continue;
    }
    let sharedFilesReady = managed ? readyRoots.get(recordedWorkspace) : true;
    if (managed && sharedFilesReady === undefined) {
      sharedFilesReady = await sharedWorkspaceFilesReady({
        rootDir: managed.workspaceRoot,
        workspaceDir: managed.sandboxWorkspaceDir,
      });
      readyRoots.set(recordedWorkspace, sharedFilesReady);
    }
    if (!sharedFilesReady) {
      replacementReady = false;
      continue;
    }
    assertCurrent();
    await writeSharedWorkspaceMigration(
      migration.runtime,
      {
        ...migration,
        replacementReadyAtMs: Date.now(),
      },
      guard,
    );
  }
  return replacementReady;
}

export async function runRetainedSharedWorkspacePrune(
  config: OpenClawConfig,
  guard: WorkspaceStateGuard,
  cursor: { afterRetainedWorkspaceRuntime?: string } = {},
): Promise<void> {
  const assertCurrent = () => {
    guard.assertHost?.();
    guard.beforeLegacyApply?.();
  };
  const deadline = AbortSignal.timeout(30_000);
  const retained = (await readSharedWorkspaceMigrations(undefined, true)).toSorted((a, b) =>
    a.key.localeCompare(b.key),
  );
  const start = cursor.afterRetainedWorkspaceRuntime
    ? Math.max(
        0,
        retained.findIndex((entry) => entry.key > cursor.afterRetainedWorkspaceRuntime!),
      )
    : 0;
  let attempted = 0;
  for (let offset = 0; offset < retained.length; offset++) {
    const migration = retained[(start + offset) % retained.length]!;
    if (attempted >= 8 || deadline.aborted) {
      return;
    }
    const ready = migration.replacementReadyAtMs;
    const runtime = migration.runtime;
    if (ready === undefined || !migration.retainedName) {
      continue;
    }
    const prune = resolveSandboxConfigForAgent(
      config,
      resolveSandboxAgentId(runtime.entry.sessionKey),
    ).prune;
    if (
      !shouldPruneSandboxRegistryEntry(
        { createdAtMs: ready, lastUsedAtMs: ready },
        { ...prune, now: Date.now() },
      )
    ) {
      continue;
    }
    attempted++;
    try {
      if (await pendingSandboxWorkspaceActivation(captureOpenClawStateWorkerContext())) {
        return;
      }
      cursor.afterRetainedWorkspaceRuntime = migration.key;
      await withSandboxContainerLifecycle(migration.retainedName, undefined, async () => {
        const signal = createSharedWorkspaceProbeSignal(deadline);
        const target = migration.engineTarget;
        const engine =
          migration.engineId === "docker"
            ? bindSharedWorkspaceDockerTarget(target)
            : bindPodmanSandboxEngine(target);
        assertCurrent();
        await validateSharedWorkspaceEngineTarget(engine, target, signal);
        if ((await captureSharedWorkspaceEngineStore(engine, signal)) !== migration.engineStore) {
          throw new Error("Original retained sandbox container store changed");
        }
        await assertRetainedSharedWorkspaceRuntimeStopped({ engine, migration, signal });
        assertCurrent();
        const state = await containerState(engine, migration.id, { strict: true, signal });
        if (state.exists) {
          await guard.prepareHost?.();
          assertCurrent();
          await execContainer(engine, ["rm", migration.id], { assertCurrent, signal });
        }
        if ((await containerState(engine, migration.id, { strict: true, signal })).exists) {
          throw new Error("Retained sandbox removal could not be confirmed");
        }
        assertCurrent();
        await writeSharedWorkspaceMigration(runtime, { ...migration, phase: "completed" }, guard);
      });
    } catch (error) {
      assertCurrent();
      defaultRuntime.error?.(
        `Retained sandbox cleanup deferred for ${migration.containerName}: ${formatErrorMessage(error)}`,
      );
    }
  }
}
