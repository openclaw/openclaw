import fs from "node:fs/promises";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { resolveSandboxHostPathViaExistingAncestor } from "../agents/sandbox/host-paths.js";
import {
  readBrowserRegistry,
  readRegistry,
  readSharedWorkspaceMigrations,
} from "../agents/sandbox/registry.js";
import {
  migrateSharedWorkspaceFiles,
  protectSharedWorkspaceFiles,
  sharedWorkspaceFilesReady,
} from "../agents/sandbox/shared-workspace-files.js";
import {
  assertLegacySharedWorkspaceRetired,
  createManagedSandboxWorkspaceDirectory,
  createSharedWorkspaceMigrationInventory,
} from "../agents/sandbox/shared-workspace-migration.js";
import { markRetainedSharedWorkspaceReplaced } from "../agents/sandbox/shared-workspace-retirement.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import type { SandboxConfig } from "../agents/sandbox/types.js";
import type { WorkspaceStateGuard } from "../agents/workspace-state-store.worker-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";

type SharedWorkspaceRepair = {
  cfg: SandboxConfig;
  rootDir: string;
  workspaceDir: string;
};

export type SharedWorkspaceRepairCursor = { afterSharedWorkspaceRoot?: string };

async function prepareSharedWorkspaceRepairs(config: OpenClawConfig) {
  const [containers, browsers, pendingMigrations, retainedMigrations] = await Promise.all([
    readRegistry(),
    readBrowserRegistry(),
    readSharedWorkspaceMigrations(),
    readSharedWorkspaceMigrations(undefined, true),
  ]);
  const entries = [...containers.entries, ...browsers.entries];
  const agents = listAgentIds(config).map((agentId) => ({
    cfg: resolveSandboxConfigForAgent(config, agentId),
    workspaceDir: resolveSandboxHostPathViaExistingAncestor(
      resolveAgentWorkspaceDir(config, agentId),
    ),
  }));
  const agentWorkspaces = new Set(agents.map(({ workspaceDir }) => workspaceDir));
  const managedRoots = new Map(
    agents.map(({ cfg }) => [resolveSandboxHostPathViaExistingAncestor(cfg.workspaceRoot), cfg]),
  );
  const candidates = new Map<string, SharedWorkspaceRepair>();
  const add = (cfg: SandboxConfig, rootDir = cfg.workspaceRoot) => {
    const selected = {
      ...cfg,
      scope: "shared" as const,
      workspaceAccess: "none" as const,
      workspaceRoot: rootDir,
    };
    const paths = resolveSandboxWorkspaceLayoutPaths({ cfg: selected, rawSessionKey: "shared" });
    const key = resolveSandboxHostPathViaExistingAncestor(paths.workspaceRoot);
    if (agentWorkspaces.has(key)) {
      return;
    }
    candidates.set(key, {
      cfg: selected,
      rootDir: paths.workspaceRoot,
      workspaceDir: paths.sandboxWorkspaceDir,
    });
  };
  for (const { cfg } of agents) {
    if (
      cfg.mode !== "off" &&
      cfg.scope === "shared" &&
      cfg.workspaceAccess !== "rw" &&
      (cfg.backend === "docker" || cfg.backend === "podman" || cfg.browser.enabled)
    ) {
      add(cfg);
    }
  }
  const recorded = [
    ...entries,
    ...retainedMigrations.flatMap((migration) =>
      migration.replacementReadyAtMs === undefined && migration.runtime
        ? [migration.runtime.entry]
        : [],
    ),
  ];
  const protectedPaths = recorded.flatMap((entry) =>
    entry.workspaceDir ? [entry.workspaceDir] : [],
  );
  const legacyPaths = recorded
    .filter((entry) => entry.workspaceLayoutVersion !== 1 && entry.sessionKey === "shared")
    .map((entry) =>
      entry.workspaceDir
        ? resolveSandboxHostPathViaExistingAncestor(entry.workspaceDir)
        : undefined,
    )
    .filter(
      (workspaceDir) =>
        workspaceDir === undefined ||
        (managedRoots.has(workspaceDir) && !agentWorkspaces.has(workspaceDir)),
    );
  const pendingPaths = pendingMigrations.map((migration) =>
    resolveSandboxHostPathViaExistingAncestor(migration.rootDir),
  );
  const repairPaths = [...legacyPaths, ...pendingPaths];
  for (const entry of recorded) {
    if (
      entry.workspaceLayoutVersion === 1 ||
      entry.sessionKey !== "shared" ||
      !entry.workspaceDir
    ) {
      continue;
    }
    const canonicalRoot = resolveSandboxHostPathViaExistingAncestor(entry.workspaceDir);
    const cfg = managedRoots.get(canonicalRoot);
    if (!cfg || agentWorkspaces.has(canonicalRoot)) {
      continue;
    }
    const backend = "backendId" in entry ? entry.backendId : "docker";
    if (backend === undefined || backend === "docker" || backend === "podman") {
      add({ ...cfg, backend: backend ?? "docker" }, entry.workspaceDir);
    }
  }
  const repairs: SharedWorkspaceRepair[] = [];
  for (const [canonicalRoot, repair] of candidates) {
    const exists = await fs.stat(repair.rootDir).then(
      (stat) => stat.isDirectory(),
      (error: unknown) => {
        if (hasErrnoCode(error, "ENOENT")) {
          return false;
        }
        throw error;
      },
    );
    if (!exists) {
      continue;
    }
    const legacy = repairPaths.some(
      (workspaceDir) =>
        workspaceDir === undefined ||
        isPathInside(canonicalRoot, workspaceDir) ||
        isPathInside(workspaceDir, canonicalRoot),
    );
    if (legacy || !(await sharedWorkspaceFilesReady(repair))) {
      repairs.push(repair);
    }
  }
  return {
    repairs: repairs.toSorted((left, right) => left.rootDir.localeCompare(right.rootDir)),
    protectedPaths,
  };
}

export async function inspectSharedSandboxWorkspaceRepair(
  config: OpenClawConfig,
): Promise<string[]> {
  return (await prepareSharedWorkspaceRepairs(config)).repairs.map(({ rootDir }) => rootDir);
}

export async function runSharedSandboxWorkspaceRepair(params: {
  config: OpenClawConfig;
  guard?: WorkspaceStateGuard;
  assertCurrent: () => void;
  signal?: AbortSignal;
  cursor?: SharedWorkspaceRepairCursor;
  limit?: number;
}): Promise<{ pending: boolean; repaired: number; warnings: string[] }> {
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
    params.guard?.assertHost?.();
    context.admission.assertCurrent();
  };
  const guard: WorkspaceStateGuard = {
    ...params.guard,
    assertHost: assertCurrent,
    beforeLegacyApply: assertCurrent,
    stateOwnerPath: params.guard?.stateOwnerPath ?? {
      path: context.admission.databasePath,
      canonicalPath: context.admission.identity.canonicalPath,
    },
  };
  assertCurrent();
  const { repairs, protectedPaths } = await prepareSharedWorkspaceRepairs(params.config);
  for (const repair of repairs) {
    await protectSharedWorkspaceFiles({
      ...repair,
      config: params.config,
      protectedPaths,
      guard,
      assertCurrent,
    });
  }
  const after = params.cursor?.afterSharedWorkspaceRoot;
  const first = after
    ? Math.max(
        0,
        repairs.findIndex(({ rootDir }) => rootDir.localeCompare(after) > 0),
      )
    : 0;
  const limit = Math.max(1, params.limit ?? (params.cursor ? 4 : repairs.length));
  const inventory = createSharedWorkspaceMigrationInventory();
  const deadline = params.cursor ? AbortSignal.timeout(30_000) : undefined;
  const signal = deadline
    ? params.signal
      ? AbortSignal.any([params.signal, deadline])
      : deadline
    : params.signal;
  const warnings: string[] = [];
  let repaired = 0;
  let visited = 0;
  for (; visited < Math.min(limit, repairs.length); visited++) {
    const repair = repairs[(first + visited) % repairs.length]!;
    if (params.cursor) {
      params.cursor.afterSharedWorkspaceRoot = repair.rootDir;
    }
    try {
      signal?.throwIfAborted();
      await assertLegacySharedWorkspaceRetired(
        {
          ...repair,
          config: params.config,
          scopeKey: "shared",
          guard,
          assertCurrent,
          signal,
        },
        inventory,
      );
      await createManagedSandboxWorkspaceDirectory({ ...repair, guard, assertCurrent });
      await migrateSharedWorkspaceFiles({
        ...repair,
        config: params.config,
        protectedPaths,
        guard,
        assertCurrent,
        signal,
      });
      if (
        inventory
          .retainedRoots()
          .some(
            (rootDir) =>
              resolveSandboxHostPathViaExistingAncestor(rootDir) ===
              resolveSandboxHostPathViaExistingAncestor(repair.rootDir),
          )
      ) {
        await markRetainedSharedWorkspaceReplaced(repair.rootDir, guard, assertCurrent);
      }
      repaired++;
    } catch (error) {
      assertCurrent();
      warnings.push(
        `Shared sandbox workspace ${repair.rootDir} is still pending: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (deadline?.aborted) {
        break;
      }
    } finally {
      inventory.takeRetainedRoots();
    }
  }
  return { pending: warnings.length > 0 || visited < repairs.length, repaired, warnings };
}
