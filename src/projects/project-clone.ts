import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { resolveConfiguredGitHubHost } from "../agents/github-host.js";
import { slugifyWorktreeTitle } from "../agents/worktrees/name.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import { executeGitCommand, requireGitCommandOutput } from "../infra/git-exec.js";
import type { GitOperationStarter } from "../infra/git-network-retry.js";
import type {
  RepositorySourceGitRunner,
  RepositorySourceV1,
} from "../plugins/repository-source-types.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import {
  withOpenClawStateLeaseAsync,
  type OpenClawStateAsyncLeaseContext,
} from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  projectCheckoutGitEnvironment,
  runProjectGitCommand,
} from "./project-checkout-maintenance.js";
import { resolveProjectDirectory, withProjectCheckoutLifecycle } from "./project-checkout.js";
import { warnIfProjectCloneShallow } from "./project-clone-preparation.runtime.js";
import {
  cloneProjectCheckout,
  configureProjectCheckoutMaintenance,
  ensureProjectCheckoutCommit,
  prepareProjectCheckoutDefaultBase,
  PROJECT_CLONE_TIMEOUT_MS,
  PROJECT_FETCH_TIMEOUT_MS,
  PROJECT_GIT_NO_OUTPUT_TIMEOUT_MS,
  ProjectCloneError,
  refreshProjectCheckout,
} from "./project-clone-runtime.js";
import { parseProjectGitUrl } from "./project-git-url.js";
import {
  prepareProjectRegistration,
  registerPreparedProjectRegistry,
} from "./project-registration.js";
import { listProjectRegistry } from "./project-registry.js";
import type { ProjectRegistryIdentity, ProjectRegistryRecord } from "./project-registry.types.js";

const PROJECT_CLONE_LEASE_MS = 30_000;
const PROJECT_CLONE_WAIT_MS = 30_000;

type ProjectCloneOperationOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  signal?: AbortSignal;
  timeoutMs?: number;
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

async function existingCanonicalProject(
  cfg: OpenClawConfig,
  canonicalUrl: string,
  options: OpenClawStateDatabaseOptions,
  sourceCheckoutParent?: string,
): Promise<ProjectRegistryRecord | undefined> {
  return (await listProjectRegistry(cfg, options)).find((project) => {
    if (sourceCheckoutParent) {
      return (
        project.source === "cloned" &&
        path.dirname(project.repoRoot) === sourceCheckoutParent &&
        project.originUrl === canonicalUrl
      );
    }
    const origin = project.originUrl
      ? parseProjectGitUrl(project.originUrl, resolveConfiguredGitHubHost(cfg))
      : null;
    return origin?.url === canonicalUrl;
  });
}

/** Materializes and registers a project from an admitted remote. */
export async function materializeProjectClone(
  input: { cfg: OpenClawConfig; gitUrl: string; name?: string; requiredCommit?: string },
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
    signal?: AbortSignal;
    timeoutMs?: number;
    token?: string;
    assertCurrent?: () => void;
    startRun?: GitOperationStarter;
  } = {},
  source?: { id: string; transport: Pick<RepositorySourceV1, "resolve" | "clone"> },
): Promise<ProjectRegistryRecord> {
  const { cfg, gitUrl, name, requiredCommit } = input;
  const { signal, timeoutMs, token, assertCurrent, startRun } = options;
  if (source && requiredCommit) {
    throw new ProjectCloneError(
      "clone_failed",
      "Resolve pinned plugin commits through the repository source.",
    );
  }
  const parsed = source
    ? source.transport.resolve(gitUrl)
    : parseProjectGitUrl(gitUrl, resolveConfiguredGitHubHost(cfg));
  if (!parsed) {
    throw new ProjectCloneError(
      "invalid_url",
      source
        ? "The selected repository source does not accept this URL. Reselect the repository and retry."
        : "Use a GitHub HTTPS or git@github.com repository URL. Local paths and file URLs are not accepted.",
    );
  }
  const env = cloneEnvWithPlatformSemantics(options.env ?? process.env);
  const context = captureOpenClawStateWorkerContext({ path: options.path, env });
  const databaseOptions = { path: context.admission.databasePath, env };
  // Plugin URLs never inherit another source's local objects or a registered folder.
  const fingerprint = sha256HexPrefixCore(
    source ? [source.id, parsed.url].join("\0") : parsed.url,
    16,
  );
  const checkoutParent = path.join(resolveStateDir(env), "projects", fingerprint);
  return await withOpenClawStateLeaseAsync(
    {
      scope: "projects.clone",
      key: fingerprint,
      leaseMs: PROJECT_CLONE_LEASE_MS,
      waitMs: PROJECT_CLONE_WAIT_MS,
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
      const sourceCheckoutParent = source
        ? await fs.realpath(checkoutParent).catch(() => checkoutParent)
        : undefined;
      // Keep clone as the outer lease and take one candidate checkout lease at a time. A row that
      // moves roots while we wait must be retried under its new root instead of returned stale.
      while (true) {
        const candidate = await existingCanonicalProject(
          cfg,
          parsed.url,
          databaseOptions,
          sourceCheckoutParent,
        );
        assertCloneCurrent();
        if (!candidate) {
          break;
        }
        const existing = await withProjectCheckoutLifecycle(
          candidate.repoRoot,
          { context, signal: lease.signal },
          async (checkoutLease) => {
            const current = await existingCanonicalProject(
              cfg,
              parsed.url,
              databaseOptions,
              sourceCheckoutParent,
            );
            assertCloneCurrent();
            await checkoutLease.assertOwned();
            if (current?.repoRoot !== candidate.repoRoot) {
              return undefined;
            }
            const startCheckoutRun = projectLeaseStarter([lease, checkoutLease], startRun);
            if (current.source === "cloned") {
              await warnIfProjectCloneShallow(current.repoRoot, { source: current.source, env });
              await configureProjectCheckoutMaintenance(current.repoRoot, {
                env,
                signal: checkoutLease.signal,
                startRun: startCheckoutRun,
                assertCurrent: () => {
                  assertCloneCurrent();
                  checkoutLease.assertCurrent();
                },
              });
            }
            if (requiredCommit) {
              await ensureProjectCheckoutCommit(
                { url: parsed.url, target: current.repoRoot, commit: requiredCommit },
                {
                  env,
                  signal: checkoutLease.signal,
                  timeoutMs,
                  token,
                  startRun: startCheckoutRun,
                  assertCurrent: () => {
                    assertCloneCurrent();
                    checkoutLease.assertCurrent();
                  },
                },
              );
              await checkoutLease.assertOwned();
            }
            return current;
          },
        );
        if (existing) {
          return existing;
        }
      }
      const displayName = name?.trim() || parsed.name;
      const directoryName = slugifyWorktreeTitle(displayName) ?? "project";
      const target = path.join(checkoutParent, directoryName);
      const cloneInput = { url: parsed.url, target, requiredCommit };
      const cloneOptions = {
        env,
        signal: lease.signal,
        timeoutMs,
        token,
        assertCurrent: assertCloneCurrent,
        startRun: startCloneRun,
      };
      const registerCheckout = async (
        repoRoot: string,
        checkoutLease: OpenClawStateAsyncLeaseContext,
        stagedCheckout?: string,
      ) => {
        if (stagedCheckout) {
          await lease.assertOwned();
          await checkoutLease.assertOwned();
          assertCloneCurrent();
          checkoutLease.assertCurrent();
          await fs.rename(stagedCheckout, repoRoot);
        }
        let registered = false;
        try {
          assertCloneCurrent();
          const prepared = await prepareProjectRegistration({
            path: repoRoot,
            name: displayName,
            originUrl: parsed.url,
            source: "cloned",
            reuseOrigin: !stagedCheckout,
          });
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
            !registered &&
            !collectNestedErrorCandidates(error).some(
              (candidate) => extractErrorCode(candidate) === "outcome-unknown",
            )
          ) {
            try {
              if (!stagedCheckout) {
                await lease.assertOwned();
              }
              await checkoutLease.assertOwned();
              if (!stagedCheckout) {
                assertCloneCurrent();
              }
              checkoutLease.assertCurrent();
              // The checkout lease was taken before promotion, so it can roll back this attempt
              // even after cancellation. Never remove a committed or uncertain registration.
              await fs.rm(stagedCheckout ? repoRoot : target, { recursive: true, force: true });
            } catch {
              // Preserve the registration failure if ownership verification or cleanup fails.
            }
          }
          throw error;
        }
      };
      if (!source) {
        await cloneProjectCheckout(cloneInput, cloneOptions);
        await lease.assertOwned();
        const repoRoot = await resolveProjectDirectory(target);
        await lease.assertOwned();
        return await withProjectCheckoutLifecycle(
          repoRoot,
          { context, signal: lease.signal },
          (checkoutLease) => registerCheckout(repoRoot, checkoutLease),
        );
      }
      if (
        await fs.lstat(target).then(
          () => true,
          () => false,
        )
      ) {
        throw new ProjectCloneError(
          "target_exists",
          "A managed checkout already exists for this repository. Register or remove it before retrying.",
        );
      }
      const parent = path.dirname(target);
      await fs.mkdir(parent, { recursive: true });
      const staging = await fs.mkdtemp(path.join(parent, ".clone-"));
      let cleanupUncertain = false;
      try {
        const checkout = path.join(staging, "checkout");
        await withRepositorySourceGit(
          staging,
          {
            ...cloneOptions,
            timeoutMs: timeoutMs ?? PROJECT_CLONE_TIMEOUT_MS,
            noOutputTimeoutMs: PROJECT_GIT_NO_OUTPUT_TIMEOUT_MS,
          },
          (git) => source.transport.clone({ url: parsed.url, target: checkout }, git),
        );
        await configureProjectCheckoutMaintenance(checkout, cloneOptions);
        const repoRoot = path.join(await resolveProjectDirectory(parent), directoryName);
        const acquisition = new AbortController();
        const abortAcquisition = () => acquisition.abort(lease.signal.reason);
        lease.signal.addEventListener("abort", abortAcquisition, { once: true });
        if (lease.signal.aborted) {
          abortAcquisition();
        }
        try {
          return await withProjectCheckoutLifecycle(
            repoRoot,
            { context, signal: acquisition.signal },
            (checkoutLease) => {
              // The caller can cancel new work, but not checkout custody during rollback.
              lease.signal.removeEventListener("abort", abortAcquisition);
              return registerCheckout(repoRoot, checkoutLease, checkout);
            },
          );
        } finally {
          lease.signal.removeEventListener("abort", abortAcquisition);
        }
      } catch (error) {
        cleanupUncertain = hasCommandProcessCleanupError(error);
        throw error;
      } finally {
        if (!cleanupUncertain) {
          await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }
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
  const { token } = options;
  await withCurrentProjectClone(project, options, (input, admitted) =>
    refreshProjectCheckout(input, { ...admitted, token }),
  );
}

/** Pin the current remote default through the same authenticated checkout owner as refresh. */
export async function prepareProjectCloneDefaultBase(
  project: ProjectRegistryRecord,
  options: ProjectCloneOperationOptions,
): Promise<{ baseRef: string; baseCommit: string }> {
  const { token } = options;
  return await withCurrentProjectClone(project, options, (input, admitted) =>
    prepareProjectCheckoutDefaultBase(input, { ...admitted, token }),
  );
}

/** Source transport resolves facts only while the host owns the exact managed checkout. */
export async function resolveProjectCloneBase(
  project: ProjectRegistryRecord,
  ref: string | undefined,
  options: ProjectCloneOperationOptions,
  source: Pick<RepositorySourceV1, "resolve" | "resolveBase">,
) {
  return await withCurrentProjectClone(project, options, async (input, admitted) => {
    if (source.resolve(input.url)?.url !== input.url) {
      throw new ProjectCloneError(
        "invalid_url",
        "This repository source does not manage the saved clone.",
      );
    }
    const base = await withRepositorySourceGit(input.target, admitted, (git) =>
      source.resolveBase({ url: input.url, ref }, git),
    );
    if (
      typeof base?.commit !== "string" ||
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(base.commit) ||
      typeof base.ref !== "string" ||
      !base.ref ||
      /[\0\r\n]/u.test(base.ref)
    ) {
      throw new ProjectCloneError(
        "clone_failed",
        "Repository source returned an invalid base; reselect the repository.",
      );
    }
    return base;
  });
}

async function withRepositorySourceGit<T>(
  cwd: string,
  options: ProjectCloneOperationOptions & { env: NodeJS.ProcessEnv; noOutputTimeoutMs?: number },
  run: (git: RepositorySourceGitRunner) => Promise<T>,
): Promise<T> {
  let active = true;
  const assertCurrent = () => {
    if (!active) {
      throw new Error("Repository source Git operation ended.");
    }
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
  };
  const env = { ...projectCheckoutGitEnvironment(options.env), GIT_NO_LAZY_FETCH: "1" };
  try {
    return await run(async (args, { errorMessage, input }) => {
      assertCurrent();
      const result = await runProjectGitCommand(() =>
        executeGitCommand(
          cwd,
          ["-c", `core.hooksPath=${os.devNull}`, "-c", "core.fsmonitor=false", ...args],
          {
            operation: "project.clone",
            env,
            input,
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? PROJECT_FETCH_TIMEOUT_MS,
            noOutputTimeoutMs: options.noOutputTimeoutMs,
            killProcessTree: true,
            maxOutputBytes: 256 * 1024,
            beforeRun: assertCurrent,
            startRun: options.startRun,
          },
        ),
      );
      assertCurrent();
      return requireGitCommandOutput("repository source Git", result, (_, failure) => {
        if (failure.termination === "timeout") {
          return new Error(
            "Repository Git operation timed out. Retry or check the Gateway's network connection.",
          );
        }
        if (failure.termination === "no-output-timeout") {
          return new Error(
            "Repository Git operation stalled without output. Check the Gateway's network connection and retry.",
          );
        }
        return new Error(errorMessage);
      });
    });
  } finally {
    active = false;
  }
}

async function withCurrentProjectClone<T>(
  project: ProjectRegistryRecord,
  options: ProjectCloneOperationOptions,
  run: (
    input: { target: string; url: string },
    options: Pick<ProjectCloneOperationOptions, "signal" | "timeoutMs"> & {
      env: NodeJS.ProcessEnv;
      assertCurrent: () => void;
      startRun: GitOperationStarter;
    },
  ) => Promise<T>,
): Promise<T> {
  const selectedProject: ProjectRegistryIdentity = {
    id: project.id,
    repoRoot: project.repoRoot,
    source: project.source,
    originUrl: project.originUrl,
  };
  const { signal, timeoutMs, assertCurrent, startRun } = options;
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
      await warnIfProjectCloneShallow(current.repoRoot, { source: current.source, env });
      await configureProjectCheckoutMaintenance(current.repoRoot, {
        env,
        signal: lease.signal,
        assertCurrent: assertCheckoutCurrent,
        startRun: startCheckoutRun,
      });
      // The registry owns source identity; origin can be changed inside the shared checkout.
      const result = await run(
        { target: current.repoRoot, url: originUrl },
        {
          env,
          signal: lease.signal,
          timeoutMs,
          assertCurrent: assertCheckoutCurrent,
          startRun: startCheckoutRun,
        },
      );
      assertCheckoutCurrent();
      return result;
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
