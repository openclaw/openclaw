import fs from "node:fs/promises";
import path from "node:path";
import { withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveConfiguredGitHubHost } from "../agents/github-host.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { withProjectCheckoutLifecycle } from "./project-checkout.js";
import { parseProjectGitUrl } from "./project-git-url.js";
import {
  prepareProjectRegistration,
  registerPreparedProjectRegistry,
} from "./project-registration.js";
import type {
  ProjectRegistryIdentity,
  ProjectRegistryInsert,
  ProjectRegistryRecord,
} from "./project-registry.types.js";
import { isWorkspaceProjectId, WORKSPACE_PROJECT_ID_PREFIX } from "./workspace-project-id.js";

export {
  ProjectCheckoutError,
  resolveProjectCheckout,
  resolveProjectDirectory,
} from "./project-checkout.js";

function workspaceProject(cfg: OpenClawConfig, agentId: string): ProjectRegistryRecord {
  const repoRoot = resolveAgentWorkspaceDir(cfg, agentId);
  return {
    id: `${WORKSPACE_PROJECT_ID_PREFIX}${agentId}`,
    displayName: path.basename(repoRoot) || agentId,
    repoRoot,
    source: "workspace",
    agentId,
  };
}

function compareProjects(left: ProjectRegistryRecord, right: ProjectRegistryRecord): number {
  const leftName = left.displayName.toLowerCase();
  const rightName = right.displayName.toLowerCase();
  if (leftName !== rightName) {
    return leftName < rightName ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export async function registerProjectRegistry(
  input: { path: string; name?: string },
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord> {
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  const prepared = await prepareProjectRegistration(
    { ...input, source: "registered" },
    {
      env: { ...env, ...context.environment },
      assertCurrent: () => context.admission.assertCurrent(),
    },
  );
  return await withProjectCheckoutLifecycle(prepared.project.repoRoot, { context }, (lease) =>
    registerPreparedProjectRegistry(prepared, [lease], context),
  );
}

export function listWorkspaceProjects(cfg: OpenClawConfig): ProjectRegistryRecord[] {
  return withAgentRosterFactsBatch(cfg, () =>
    listAgentIds(cfg)
      .map((agentId) => workspaceProject(cfg, agentId))
      .toSorted(compareProjects),
  );
}

export async function listProjectRegistry(
  cfg: OpenClawConfig,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord[]> {
  return [...listWorkspaceProjects(cfg), ...(await listStoredProjectRegistry(options))].toSorted(
    compareProjects,
  );
}

export async function listStoredProjectRegistry(
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord[]> {
  const context = captureOpenClawStateWorkerContext(options);
  const { executeExistingOpenClawStateRead } =
    await import("../state/openclaw-state-db-readonly.js");
  const stored = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "projects.list", input: undefined },
    { context, current: true },
  );
  return (stored?.projects ?? []).toSorted(compareProjects);
}

/** Registered projects whose origin is this canonical GitHub clone URL, in list order. */
export async function findProjectsByCanonicalGitUrl(
  cfg: OpenClawConfig,
  canonicalUrl: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord[]> {
  const githubHost = resolveConfiguredGitHubHost(cfg);
  return (await listProjectRegistry(cfg, options)).filter(
    (project) =>
      project.originUrl !== undefined &&
      parseProjectGitUrl(project.originUrl, githubHost)?.url === canonicalUrl,
  );
}

export function resolveWorkspaceProject(
  cfg: OpenClawConfig,
  id: string,
): ProjectRegistryRecord | undefined {
  if (!isWorkspaceProjectId(id)) {
    return undefined;
  }
  const agentId = id.slice(WORKSPACE_PROJECT_ID_PREFIX.length);
  return listAgentIds(cfg).includes(agentId) ? workspaceProject(cfg, agentId) : undefined;
}

export async function resolveProjectRegistry(
  cfg: OpenClawConfig,
  id: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord | undefined> {
  if (isWorkspaceProjectId(id)) {
    return resolveWorkspaceProject(cfg, id);
  }
  const context = captureOpenClawStateWorkerContext(options);
  return await readStoredProjectRegistry(context, id);
}

async function readStoredProjectRegistry(
  context: OpenClawStateWorkerContext,
  id: string,
): Promise<ProjectRegistryRecord | undefined> {
  const { executeOpenClawStateWorker } = await import("../state/openclaw-state-worker-store.js");
  return await executeOpenClawStateWorker(context, { type: "projects.resolve", input: { id } });
}

type ProjectRegistrySelection = {
  project: ProjectRegistryRecord;
  withCurrent: <T>(
    run: (current: {
      project: ProjectRegistryRecord | undefined;
      assertCurrent: () => void;
      assertCheckoutCurrent: () => void;
      signal: AbortSignal;
    }) => T | Promise<T>,
    acquisition?: { waitMs?: number },
  ) => Promise<T>;
  withRollback: <T>(run: (assertCurrent: () => void) => Promise<T>) => Promise<T>;
};

/** Retain the original database and reacquire the selected checkout for each finite operation. */
export async function selectStoredProjectRegistry(
  id: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> & { signal?: AbortSignal } = {},
): Promise<ProjectRegistrySelection | undefined> {
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  const signal = options.signal;
  const project = await readStoredProjectRegistry(context, id);
  if (!project) {
    return undefined;
  }
  const repoRoot = project.repoRoot;
  return {
    project,
    withRollback: async (run) =>
      await withProjectCheckoutLifecycle(repoRoot, { context }, async (lease) => {
        const { withOpenClawStateLeaseWorkerAdmission } =
          await import("../state/openclaw-state-lease-worker-owner.js");
        return await withOpenClawStateLeaseWorkerAdmission(
          lease,
          context.admission.databasePath,
          async (admission) =>
            await run(() => {
              context.admission.assertCurrent();
              admission.assertCurrent();
            }),
        );
      }),
    withCurrent: async (run, acquisitionOptions) => {
      const acquisition = new AbortController();
      const abortAcquisition = () => acquisition.abort(signal?.reason);
      signal?.addEventListener("abort", abortAcquisition, { once: true });
      if (signal?.aborted) {
        abortAcquisition();
      }
      try {
        return await withProjectCheckoutLifecycle(
          repoRoot,
          {
            context,
            signal: acquisition.signal,
            waitMs: acquisitionOptions?.waitMs,
          },
          async (lease) => {
            // Cancellation stops new effects; checkout custody also owns their rollback.
            signal?.removeEventListener("abort", abortAcquisition);
            const operationSignal = signal ? AbortSignal.any([signal, lease.signal]) : lease.signal;
            try {
              const { withOpenClawStateLeaseWorkerAdmission } =
                await import("../state/openclaw-state-lease-worker-owner.js");
              const { runOpenClawStateWorkerOperation } =
                await import("../state/openclaw-state-worker-store.js");
              return await withOpenClawStateLeaseWorkerAdmission(
                lease,
                context.admission.databasePath,
                async (admission) => {
                  const assertCheckoutCurrent = () => {
                    context.admission.assertCurrent();
                    admission.assertCurrent();
                  };
                  const assertCurrent = () => {
                    assertCheckoutCurrent();
                    operationSignal.throwIfAborted();
                  };
                  return await runOpenClawStateWorkerOperation(
                    context,
                    async (scope) => {
                      const current = await scope.execute({
                        type: "projects.resolve",
                        input: { id },
                      });
                      assertCurrent();
                      return await run({
                        project: current,
                        assertCurrent,
                        assertCheckoutCurrent,
                        signal: operationSignal,
                      });
                    },
                    { assertCurrent, createAdmission: admission.createAdmission },
                  );
                },
              );
            } finally {
              // Resume cancellation while the native owner drains retained settlement and
              // selects unknown/lost/abort errors after this callback's cleanup has settled.
              signal?.addEventListener("abort", abortAcquisition, { once: true });
              if (signal?.aborted) {
                abortAcquisition();
              }
            }
          },
        );
      } finally {
        signal?.removeEventListener("abort", abortAcquisition);
      }
    },
  };
}

export async function resolveRecordedProjectByRoot(
  projectPath: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
    source?: ProjectRegistryInsert["source"];
  } = {},
): Promise<ProjectRegistryRecord | undefined> {
  const context = captureOpenClawStateWorkerContext(options);
  const repoRoot = await fs.realpath(projectPath).catch(() => undefined);
  if (!repoRoot) {
    return undefined;
  }
  const { executeOpenClawStateWorker } = await import("../state/openclaw-state-worker-store.js");
  return await executeOpenClawStateWorker(context, {
    type: "projects.findByRoot",
    input: { repoRoot, source: options.source },
  });
}

/** Renames the resolved registry project; a concurrently replaced or removed project is unchanged. */
export async function renameProjectRegistry(
  project: ProjectRegistryRecord,
  displayName: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<ProjectRegistryRecord | undefined> {
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  return await withProjectCheckoutLifecycle(project.repoRoot, { context }, async (lease) => {
    const { runWithOpenClawStateLeasesWorker } =
      await import("../state/openclaw-state-lease-worker-operation.js");
    return await runWithOpenClawStateLeasesWorker([lease], context, (scope, identities) =>
      scope.execute({
        type: "projects.rename",
        input: {
          project: {
            id: project.id,
            repoRoot: project.repoRoot,
            source: project.source,
            originUrl: project.originUrl,
            displayName,
          },
          leases: identities,
        },
      }),
    );
  });
}

export async function removeProjectRegistry(
  project: ProjectRegistryRecord,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<boolean> {
  const selectedProject: ProjectRegistryIdentity = {
    id: project.id,
    repoRoot: project.repoRoot,
    source: project.source,
    originUrl: project.originUrl,
  };
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  return await withProjectCheckoutLifecycle(
    selectedProject.repoRoot,
    { context },
    async (lease) => {
      const { runWithOpenClawStateLeasesWorker } =
        await import("../state/openclaw-state-lease-worker-operation.js");
      return await runWithOpenClawStateLeasesWorker([lease], context, (scope, identities) =>
        scope.execute({
          type: "projects.remove",
          input: { project: selectedProject, leases: identities },
        }),
      );
    },
  );
}
