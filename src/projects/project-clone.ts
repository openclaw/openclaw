import fs from "node:fs/promises";
import path from "node:path";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { resolveConfiguredGitHubHost } from "../agents/github-host.js";
import { slugifyWorktreeTitle } from "../agents/worktrees/name.js";
import { withProjectWorktreeSource } from "../agents/worktrees/source-owner.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import type { GitOperationStarter } from "../infra/git-network-retry.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import {
  withOpenClawStateLeaseAsync,
  type OpenClawStateAsyncLeaseContext,
} from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { resolveProjectDirectory, withProjectCheckoutLifecycle } from "./project-checkout.js";
import { warnIfProjectCloneShallow } from "./project-clone-preparation.runtime.js";
import {
  cloneProjectCheckout,
  configureProjectCheckoutMaintenance,
  ensureProjectCheckoutCommit,
  prepareProjectCheckoutDefaultBase,
  ProjectCloneError,
  refreshProjectCheckout,
} from "./project-clone-runtime.js";
import { parseProjectGitUrl } from "./project-git-url.js";
import {
  prepareProjectRegistration,
  registerPreparedProjectRegistry,
} from "./project-registration.js";
import { findProjectsByCanonicalGitUrl } from "./project-registry.js";
import type { ProjectRegistryIdentity, ProjectRegistryRecord } from "./project-registry.types.js";

const PROJECT_CLONE_LEASE_MS = 30_000;
const PROJECT_CLONE_WAIT_MS = 30_000;

type ProjectCloneOperationOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  signal?: AbortSignal;
  timeoutMs?: number;
  leaseWaitMs?: number;
  token?: string;
  assertCurrent?: () => void;
  startRun?: GitOperationStarter;
};

function projectLeaseStarter(
  leases: readonly OpenClawStateAsyncLeaseContext[],
  startRun?: GitOperationStarter,
): GitOperationStarter {
  return async <T>(run: () => T): Promise<Awaited<T>> => {
    for (const lease of leases) {
      await lease.assertOwned();
    }
    const start = () => {
      for (const lease of leases) {
        lease.assertCurrent();
      }
      return run();
    };
    return await (startRun ? startRun(start) : start());
  };
}

/** Materializes and registers a project from an accepted GitHub remote. */
export async function materializeProjectClone(
  input: { cfg: OpenClawConfig; gitUrl: string; name?: string; requiredCommit?: string },
  options: ProjectCloneOperationOptions = {},
): Promise<ProjectRegistryRecord> {
  const { cfg, gitUrl, name, requiredCommit } = input;
  const { signal, timeoutMs, token, assertCurrent, startRun } = options;
  const parsed = parseProjectGitUrl(gitUrl, resolveConfiguredGitHubHost(cfg));
  if (!parsed) {
    throw new ProjectCloneError(
      "invalid_url",
      "Use a GitHub HTTPS or git@github.com repository URL. Local paths and file URLs are not accepted.",
    );
  }
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  const databaseOptions = { path: context.admission.databasePath, env };
  const fingerprint = sha256HexPrefixCore(parsed.url, 16);
  return await withOpenClawStateLeaseAsync(
    {
      scope: "projects.clone",
      key: fingerprint,
      leaseMs: PROJECT_CLONE_LEASE_MS,
      waitMs: options.leaseWaitMs ?? PROJECT_CLONE_WAIT_MS,
      ...(signal ? { signal } : {}),
      leaseLabel: "project clone lease",
      operationLabel: "projects.clone.lease",
    },
    context,
    async (lease) => {
      const assertCloneCurrent = () => {
        lease.assertCurrent();
        assertCurrent?.();
      };
      const startCloneRun = projectLeaseStarter([lease], startRun);
      // Keep clone as the outer lease and take one candidate checkout lease at a time. A row that
      // moves roots while we wait must be retried under its new root instead of returned stale.
      while (true) {
        const candidate = (
          await findProjectsByCanonicalGitUrl(cfg, parsed.url, databaseOptions)
        )[0];
        assertCloneCurrent();
        if (!candidate) {
          break;
        }
        const existing = await withProjectCheckoutLifecycle(
          candidate.repoRoot,
          { context, signal: lease.signal },
          async (checkoutLease) => {
            const current = (
              await findProjectsByCanonicalGitUrl(cfg, parsed.url, databaseOptions)
            )[0];
            assertCloneCurrent();
            await checkoutLease.assertOwned();
            if (current?.repoRoot !== candidate.repoRoot) {
              return undefined;
            }
            const startCheckoutRun = projectLeaseStarter([lease, checkoutLease], startRun);
            return withProjectWorktreeSource(
              {
                env: { ...env, ...context.environment },
                cfg,
                project: current,
                signal: checkoutLease.signal,
                assertCurrent: () => {
                  assertCloneCurrent();
                  checkoutLease.assertCurrent();
                },
              },
              async (source, assertSourceCurrent, sourceSignal) => {
                if (current.source === "cloned") {
                  await warnIfProjectCloneShallow(source.storagePath, {
                    source: current.source,
                    env,
                  });
                  await configureProjectCheckoutMaintenance(source.storagePath, {
                    env,
                    signal: sourceSignal,
                    startRun: startCheckoutRun,
                    assertCurrent: () => {
                      assertSourceCurrent();
                    },
                  });
                }
                if (requiredCommit) {
                  await ensureProjectCheckoutCommit(
                    { url: parsed.url, target: source.storagePath, commit: requiredCommit },
                    {
                      env,
                      signal: sourceSignal,
                      timeoutMs,
                      token,
                      startRun: startCheckoutRun,
                      assertCurrent: () => {
                        assertSourceCurrent();
                      },
                    },
                  );
                  await checkoutLease.assertOwned();
                }
                return current;
              },
            );
          },
        );
        if (existing) {
          return existing;
        }
      }
      const displayName = name?.trim() || parsed.name;
      const directoryName = slugifyWorktreeTitle(displayName) ?? "project";
      const target = path.join(resolveStateDir(env), "projects", fingerprint, directoryName);
      await cloneProjectCheckout(
        { url: parsed.url, target, requiredCommit },
        {
          env,
          signal: lease.signal,
          timeoutMs,
          token,
          assertCurrent: assertCloneCurrent,
          startRun: startCloneRun,
        },
      );
      await lease.assertOwned();
      const repoRoot = await resolveProjectDirectory(target);
      await lease.assertOwned();
      return await withProjectCheckoutLifecycle(
        repoRoot,
        { context, signal: lease.signal },
        async (checkoutLease) => {
          let registered = false;
          try {
            assertCloneCurrent();
            const prepared = await prepareProjectRegistration(
              {
                path: repoRoot,
                name: displayName,
                originUrl: parsed.url,
                source: "cloned",
              },
              { env: { ...env, ...context.environment }, assertCurrent: assertCloneCurrent },
            );
            return await registerPreparedProjectRegistry(
              prepared,
              [checkoutLease, lease],
              context,
              () => {
                registered = true;
              },
              assertCloneCurrent,
            );
          } catch (error) {
            if (
              registered ||
              collectNestedErrorCandidates(error).some(
                (candidate) => extractErrorCode(candidate) === "outcome-unknown",
              )
            ) {
              throw error;
            }
            try {
              await lease.assertOwned();
              await checkoutLease.assertOwned();
              assertCloneCurrent();
              checkoutLease.assertCurrent();
              await fs.rm(target, { recursive: true, force: true });
            } catch {
              // Preserve the registration failure if ownership verification or cleanup fails.
            }
            throw error;
          }
        },
      );
    },
  );
}

/** Refreshes an existing project clone while holding its checkout lifecycle lease. */
export async function refreshProjectClone(
  project: ProjectRegistryRecord,
  options: ProjectCloneOperationOptions = {},
): Promise<void> {
  if (project.source !== "cloned") {
    return;
  }
  await withCurrentProjectClone(project, options, refreshProjectCheckout);
}

/** Pin the current remote default through the same authenticated checkout owner as refresh. */
export async function prepareProjectCloneDefaultBase(
  project: ProjectRegistryRecord,
  options: ProjectCloneOperationOptions,
): Promise<{ baseRef: string; baseCommit: string }> {
  return await withCurrentProjectClone(project, options, prepareProjectCheckoutDefaultBase);
}

async function withCurrentProjectClone<T>(
  project: ProjectRegistryRecord,
  options: ProjectCloneOperationOptions,
  run: (
    source: { target: string; url: string },
    options: ProjectCloneOperationOptions,
  ) => Promise<T>,
): Promise<T> {
  const selectedProject: ProjectRegistryIdentity = {
    id: project.id,
    repoRoot: project.repoRoot,
    source: project.source,
    originUrl: project.originUrl,
  };
  const { signal, timeoutMs, token, assertCurrent, startRun } = options;
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  return await withProjectCheckoutLifecycle(
    selectedProject.repoRoot,
    { context, signal },
    async (lease) => {
      const assertCheckoutCurrent = () => {
        lease.assertCurrent();
        assertCurrent?.();
      };
      const startCheckoutRun = projectLeaseStarter([lease], startRun);
      // Removal and registration share this lease. Re-read now so a queued stale record cannot
      // authorize network, object-store, or ref effects after checkout ownership changes.
      const { runWithOpenClawStateLeasesWorker } =
        await import("../state/openclaw-state-lease-worker-operation.js");
      const current = await runWithOpenClawStateLeasesWorker(
        [lease],
        context,
        (scope, identities) =>
          scope.execute({
            type: "projects.resolveRefreshOwner",
            input: { project: selectedProject, leases: identities },
          }),
      );
      assertCheckoutCurrent();
      if (!current) {
        throw new ProjectCloneError(
          "clone_failed",
          "This project is no longer a Gateway-managed clone. Reselect the repository and retry.",
        );
      }
      // Materialization validates the source URL; retries retain that registry identity.
      const originUrl = current.originUrl;
      if (!originUrl) {
        throw new ProjectCloneError(
          "invalid_url",
          "Saved project repository is invalid; select the repository and retry.",
        );
      }
      return withProjectWorktreeSource(
        {
          env: { ...env, ...context.environment },
          cfg: getRuntimeConfig(),
          project: current,
          signal: lease.signal,
          assertCurrent: assertCheckoutCurrent,
        },
        async (source, assertSourceCurrent, sourceSignal) => {
          await warnIfProjectCloneShallow(source.storagePath, { source: current.source, env });
          await configureProjectCheckoutMaintenance(source.storagePath, {
            env,
            signal: sourceSignal,
            assertCurrent: assertSourceCurrent,
            startRun: startCheckoutRun,
          });
          // The registry owns source identity; origin can be changed inside the shared checkout.
          const result = await run(
            { target: source.storagePath, url: originUrl },
            {
              env,
              signal: sourceSignal,
              timeoutMs,
              token,
              assertCurrent: assertSourceCurrent,
              startRun: startCheckoutRun,
            },
          );
          assertSourceCurrent();
          return result;
        },
      );
    },
  );
}

/** Removes one cloned-project reference and deletes its checkout only after the final reference. */
export async function removeClonedProjectCheckout(
  project: ProjectRegistryRecord,
  assertUnreferenced: () => void | Promise<void>,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> & { assertCurrent?: () => void } = {},
): Promise<boolean> {
  const selectedProject = { ...project };
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  const databaseOptions = { path: context.admission.databasePath, env };
  return await withProjectCheckoutLifecycle(
    selectedProject.repoRoot,
    { context },
    async (lease) => {
      if (selectedProject.source !== "cloned") {
        throw new ProjectCloneError(
          "clone_failed",
          "Only projects cloned by the Gateway can delete their checkout.",
        );
      }
      const managedRoot = await fs.realpath(
        path.join(resolveStateDir(databaseOptions.env), "projects"),
      );
      const checkout = await fs.realpath(selectedProject.repoRoot).catch(() => {
        throw new ProjectCloneError(
          "clone_failed",
          "The managed project checkout is already unavailable. Remove only its registry entry instead.",
        );
      });
      const relative = path.relative(managedRoot, checkout);
      const segments = relative.split(path.sep);
      if (
        !relative ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) ||
        segments.length !== 2 ||
        !/^[a-f0-9]{16}$/u.test(segments[0] ?? "")
      ) {
        throw new ProjectCloneError(
          "clone_failed",
          "The cloned project is outside the Gateway-managed projects area, so its checkout was not deleted.",
        );
      }
      await lease.assertOwned();
      await assertUnreferenced();
      const { runWithOpenClawStateLeasesWorker } =
        await import("../state/openclaw-state-lease-worker-operation.js");
      const result = await runWithOpenClawStateLeasesWorker(
        [lease],
        context,
        (scope, identities) =>
          scope.execute({
            type: "projects.removeCheckoutReference",
            input: { project: selectedProject, leases: identities },
          }),
        options.assertCurrent ? { assertCurrent: options.assertCurrent } : undefined,
      );
      if (result === "missing") {
        return false;
      }
      if (result === "changed") {
        throw new ProjectCloneError("clone_failed", "The cloned project changed before deletion.");
      }
      if (result === "remaining") {
        return true;
      }
      await assertUnreferenced();
      await lease.assertOwned();
      context.admission.assertCurrent();
      lease.assertCurrent();
      options.assertCurrent?.();
      await fs.rm(checkout, { recursive: true });
      await lease.assertOwned();
      context.admission.assertCurrent();
      lease.assertCurrent();
      await fs.rmdir(path.dirname(checkout)).catch(() => {});
      return true;
    },
  );
}
