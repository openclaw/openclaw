import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex as digest } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parse as parseYaml } from "yaml";
import {
  prepareSandboxDependencyTemplate,
  resolveSandboxDependencyTemplateIdentity,
  type SandboxDependencyTemplateIdentity,
} from "../../agents/sandbox/dependency-template.js";
import type { SandboxConfig } from "../../agents/sandbox/types.js";
import type { WorktreeAllocationGuard } from "../../agents/worktrees/allocation.js";
import { WORKTREE_SETUP_HEADROOM_BYTES } from "../../agents/worktrees/capacity.js";
import { withWorktreeGitConfig } from "../../agents/worktrees/checkout-git-config.js";
import { hasWorktreeUnknownOutcome } from "../../agents/worktrees/errors.js";
import { detectWorktreeFilesystemBackend } from "../../agents/worktrees/filesystem-backend.js";
import type {
  WorktreeFilesystemBackend,
  WorktreeFilesystemOptions,
} from "../../agents/worktrees/filesystem-backend.types.js";
import {
  nativeWorktreeFilesystem,
  prepareWorktreeFilesystemMutation,
} from "../../agents/worktrees/filesystem-native.js";
import { requireGit, runGit } from "../../agents/worktrees/git.js";
import {
  recordWorktreeTemplateProbeFailure,
  setWorktreePreparationTemplate,
  timeWorktreePreparationPhase,
} from "../../agents/worktrees/preparation-timing.js";
import { acquireWorktreeRunLease } from "../../agents/worktrees/run-lease.js";
import { withWorktreeSourceAtPath } from "../../agents/worktrees/source-access.js";
import { worktreeGitRoot } from "../../agents/worktrees/source-root.js";
import { prepareWorktreeTemplate } from "../../agents/worktrees/template-cache.js";
import {
  readTemplateManifest,
  prepareTemplateManifest,
  type TemplateManifest,
} from "../../agents/worktrees/template-registry-async.js";
import type { WorktreeTemplateRecord } from "../../agents/worktrees/template-registry.js";
import { prepareSessionSourceEffect } from "../../config/sessions/session-source-authority.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { root as fsRoot } from "../../infra/fs-safe.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertLocalWorkspaceDirectory,
  localWorkspaceProjectionPath,
  prepareLocalWorkspaceCheckout,
  type LocalWorkspaceTemplateCloneOptions,
} from "./local-workspace-checkout.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { captureTemplateWorkspaceManifest } from "./workspace-manifest-worker.js";
import { buildCacheInputPaths, WORKSPACE_PATH_EXCLUSIONS_JS } from "./workspace-path-exclusions.js";

const log = createSubsystemLogger("agents/worktrees");
const TEMPLATE_PHASE = "attempt.setup.sandbox.workspace_selection.prepare.reconcile.template";

async function hasContainedVirtualStore(directory: string, workdir: string): Promise<boolean> {
  try {
    const root = await fsRoot(directory);
    const { buffer } = await root.read("node_modules/.modules.yaml", {
      symlinks: "reject",
      maxBytes: 1024 * 1024,
    });
    const manifest: unknown = parseYaml(buffer.toString("utf8"));
    if (!isRecord(manifest) || typeof manifest.virtualStoreDir !== "string") {
      return false;
    }
    // pnpm records this relative to node_modules, or as an absolute guest path.
    const modules = path.posix.resolve(workdir, "node_modules");
    const relative = path.posix.relative(
      modules,
      path.posix.resolve(modules, manifest.virtualStoreDir),
    );
    return relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** Only dependencies may survive installation; repository setup outputs remain private. */
async function validateTemplate(
  directory: string,
  commit: string,
  guard: WorktreeFilesystemOptions,
  mode: "dependencies" | "source-only",
) {
  return await withWorktreeGitConfig(
    directory,
    true,
    {
      idleIoPriority: guard.idleIoPriority,
      signal: guard.signal,
      beforeRun: guard.commitGuard,
      stateOwnerPath: guard.workerAuthority?.stateOwnerPath,
    },
    async (git) => {
      const result = await git.run(
        directory,
        [
          "--no-optional-locks",
          "status",
          "--porcelain=v2",
          "--branch",
          "-z",
          "--untracked-files=normal",
          "--ignored=matching",
        ],
        {
          idleIoPriority: guard.idleIoPriority,
          signal: guard.signal,
          beforeRun: guard.commitGuard,
          stateOwnerPath: guard.workerAuthority?.stateOwnerPath,
          killProcessTree: true,
        },
      );
      const fields = result.stdout.split("\0");
      if (
        result.code !== 0 ||
        result.termination !== "exit" ||
        result.stdoutTruncatedBytes ||
        fields.pop() !== ""
      ) {
        return false;
      }
      const heads = fields.filter((field) => field.startsWith("# branch.oid "));
      if (heads.length !== 1 || heads[0] !== `# branch.oid ${commit}`) {
        return false;
      }
      for (const field of fields) {
        if (field.startsWith("# ")) {
          continue;
        }
        // Tracked source, including the frozen lockfile and ignore rules, is immutable.
        if (!field.startsWith("! ") && !field.startsWith("? ")) {
          return false;
        }
        const relative = field.slice(2);
        const parts = relative.replace(/\/$/u, "").split("/");
        if (
          parts.some((part) => !part || part === "." || part === "..") ||
          path.isAbsolute(relative)
        ) {
          return false;
        }
        const target = path.join(directory, ...parts);
        const modulesIndex = parts.indexOf("node_modules");
        if (modulesIndex !== -1 && mode !== "source-only") {
          const modules = await fs.lstat(path.join(directory, ...parts.slice(0, modulesIndex + 1)));
          // Git can report the directory, ignored children, or unignored packages.
          // The generated directory boundary owns eligibility, not its ignore spelling.
          if (!modules.isDirectory()) {
            return false;
          }
          continue;
        }
        await nativeWorktreeFilesystem.remove(target, guard);
      }
      return true;
    },
  );
}

type LocalWorkspaceTemplateParams = {
  source: string;
  repoRoot: string;
  baseCommit: string;
  temporaryRoot: string;
  templateRoot: string;
  env: NodeJS.ProcessEnv;
  sandbox: SandboxConfig;
  identity?: SandboxDependencyTemplateIdentity;
  backgroundUsedAt?: number;
  buildCacheInputs: string[];
  guard: Pick<WorktreeAllocationGuard, "commitGuard" | "waitBudget"> &
    Pick<WorktreeFilesystemOptions, "workerAuthority" | "idleIoPriority"> & {
      signal: AbortSignal;
    };
};

function sandboxTemplateCacheKey(commonDir: string, templateRoot: string, identity: string) {
  return digest(`sandbox-v1\n${commonDir}\n${templateRoot}\n${identity}`);
}

/** The returned template retains its generation until the caller settles its clone. */
export async function prepareLocalWorkspaceTemplate(params: LocalWorkspaceTemplateParams) {
  using _ = observeDiagnosticsTimelinePhases(`${TEMPLATE_PHASE}.select`);
  return await withWorktreeSourceAtPath(
    { env: params.env, storagePath: params.repoRoot, ...params.guard },
    ({ guard }) =>
      timeWorktreePreparationPhase("templatePrepare", () =>
        selectTemplate({
          ...params,
          guard: { ...params.guard, signal: guard.signal, commitGuard: guard.commitGuard },
        }),
      ),
  );
}

export type PreparedLocalWorkspaceTemplate = NonNullable<
  Awaited<ReturnType<typeof prepareLocalWorkspaceTemplate>>
>;

export async function prepareLocalWorkspaceProjectionTemplate(
  owner: LocalWorkspaceOwner,
  inputs: Pick<LocalWorkspaceTemplateParams, "baseCommit" | "buildCacheInputs">,
  sandbox: SandboxConfig,
  options: { signal?: AbortSignal; waitBudget: WorktreeAllocationGuard["waitBudget"] },
) {
  const env = owner.env ?? process.env;
  const signal = options.signal ?? new AbortController().signal;
  const source = await acquireWorktreeRunLease(owner.worktree.id, { env });
  let prepared: PreparedLocalWorkspaceTemplate | undefined;
  let outcome: unknown;
  try {
    const temporaryRoot = path.dirname(await localWorkspaceProjectionPath(owner));
    const guard = {
      signal,
      waitBudget: options.waitBudget,
      commitGuard: owner.assertCurrent,
      workerAuthority: owner.workerAuthority,
    };
    {
      const effect = await prepareSessionSourceEffect(guard.commitGuard);
      await using _ = { [Symbol.asyncDispose]: async () => await effect.release?.() };
      await prepareWorktreeFilesystemMutation(guard, effect);
      await fs.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
      await assertLocalWorkspaceDirectory(temporaryRoot);
    }
    prepared = await prepareLocalWorkspaceTemplate({
      ...inputs,
      source: owner.worktree.path,
      repoRoot: worktreeGitRoot(owner.worktree),
      temporaryRoot,
      templateRoot: path.dirname(temporaryRoot),
      env,
      sandbox,
      guard,
    });
    return prepared;
  } catch (error) {
    outcome = error;
    throw error;
  } finally {
    if (!hasWorktreeUnknownOutcome(outcome)) {
      await source.release().catch(async (error: unknown) => {
        await prepared?.record.release(error);
        if (outcome !== undefined) {
          throw new AggregateError(
            [outcome, error],
            "Sandbox template source custody could not settle",
            { cause: outcome },
          );
        }
        throw error;
      });
    }
  }
}

async function selectTemplate(params: LocalWorkspaceTemplateParams) {
  const { guard } = params;
  const buildCacheInputs = [...buildCacheInputPaths(params.buildCacheInputs)].toSorted();
  const policyKey = digest(
    JSON.stringify(["template-manifest-v1", WORKSPACE_PATH_EXCLUSIONS_JS, buildCacheInputs]),
  );
  let manifest: TemplateManifest | undefined;
  let previousGeneration: WorktreeTemplateRecord | undefined;
  let changedPaths: string[] | undefined;
  const prepareManifest = async (
    record: WorktreeTemplateRecord,
    options: Pick<WorktreeAllocationGuard, "commitGuard" | "signal">,
  ) => {
    const selected = await prepareTemplateManifest(
      record,
      policyKey,
      async () => {
        const prior =
          previousGeneration &&
          changedPaths &&
          !changedPaths.some((entry) => path.posix.basename(entry) === ".gitattributes") &&
          (await readTemplateManifest(previousGeneration, policyKey));
        return await timeWorktreePreparationPhase("snapshot", () =>
          captureTemplateWorkspaceManifest(
            {
              root: record.path,
              baseCommit: record.sourceCommit,
              buildCacheInputs,
              captureFingerprints: record.backend === "sandbox-btrfs",
              previous: prior && changedPaths ? { ...prior, changedPaths } : undefined,
            },
            options.signal,
            guard.idleIoPriority,
          ),
        );
      },
      options.signal,
    );
    options.commitGuard();
    return selected;
  };
  const backend = await detectWorktreeFilesystemBackend(params.temporaryRoot, guard);
  if (!backend) {
    return undefined;
  }
  const gitOptions = {
    idleIoPriority: guard.idleIoPriority,
    signal: guard.signal,
    beforeRun: guard.commitGuard,
    stateOwnerPath: guard.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  };
  const lockfile = await runGit(
    params.source,
    ["show", `${params.baseCommit}:pnpm-lock.yaml`],
    gitOptions,
  );
  if (lockfile.code !== 0 || lockfile.stdoutTruncatedBytes) {
    log.debug(
      "sandbox dependency template skipped: no complete pnpm lockfile at the selected commit",
    );
    return undefined;
  }
  const identity =
    params.identity ??
    (await resolveSandboxDependencyTemplateIdentity(params.sandbox, {
      signal: guard.signal,
      assertCurrent: guard.commitGuard,
    }));
  if (!identity) {
    log.debug("sandbox dependency template skipped: local image identity unavailable");
    return undefined;
  }
  const commonDir = path.resolve(
    params.source,
    await requireGit(params.source, ["rev-parse", "--git-common-dir"], gitOptions),
  );
  const cacheKey = sandboxTemplateCacheKey(commonDir, params.templateRoot, identity.key);
  const contentKey = digest(`${params.baseCommit}\n${digest(lockfile.stdout)}\n${identity.key}`);
  const prepareSource = async (
    directory: string,
    templateGuard: typeof guard,
    retainedCommit?: string,
  ) => {
    if (!retainedCommit) {
      await backend.createTemplate(directory, templateGuard);
    }
    await timeWorktreePreparationPhase("checkout", () =>
      prepareLocalWorkspaceCheckout({
        source: params.source,
        destination: directory,
        temporaryRoot: params.temporaryRoot,
        baseCommit: params.baseCommit,
        retainedCommit,
        branch: "openclaw-template",
        signal: templateGuard.signal,
        assertCurrent: templateGuard.commitGuard,
        workerAuthority: templateGuard.workerAuthority,
        idleIoPriority: templateGuard.idleIoPriority,
      }),
    );
  };
  const prepare = async (
    directory: string,
    templateOptions: WorktreeAllocationGuard,
    retainedCommit?: string,
  ) => {
    using phases = observeDiagnosticsTimelinePhases(`${TEMPLATE_PHASE}.build`);
    const templateGuard = {
      ...guard,
      ...templateOptions,
      signal: templateOptions.signal ?? guard.signal,
    };
    await prepareSource(directory, templateGuard, retainedCommit);
    const result = await prepareSandboxDependencyTemplate({
      directory,
      cfg: params.sandbox,
      // Refreshes retain the template row, but must not reuse its retired builder.
      scopeKey: randomUUID(),
      identity,
      idleIoPriority: templateGuard.idleIoPriority,
      signal: templateGuard.signal,
      assertCurrent: templateGuard.commitGuard,
      rollbackGuard: templateOptions.rollbackGuard,
    });
    phases.mark(`${TEMPLATE_PHASE}.validate`);
    const contained =
      result.installed && (await hasContainedVirtualStore(directory, identity.docker.workdir));
    templateGuard.commitGuard();
    const valid = await timeWorktreePreparationPhase("templateValidateOutput", () =>
      validateTemplate(
        directory,
        params.baseCommit,
        templateGuard,
        contained ? "dependencies" : "source-only",
      ),
    );
    if (contained && valid) {
      log.info(
        `sandbox dependency template prepared for the selected commit identity=sandbox-${backend.id}:${cacheKey}:${contentKey}`,
      );
      return;
    }
    const reason = result.installed
      ? contained
        ? "installation changed tracked source"
        : "pnpm virtual store is outside node_modules or unavailable"
      : result.reason;
    log.warn(`sandbox dependency template using source-only fallback: ${reason}`);
    // The builder has retired. Reuse its clean source only after removing every
    // generated output; changed or unverified tracked bytes still need a fresh checkout.
    if (valid) {
      return;
    }
    phases.mark(`${TEMPLATE_PHASE}.rebuild`);
    await nativeWorktreeFilesystem.remove(directory, templateGuard);
    await prepareSource(directory, templateGuard);
  };
  const record = await prepareWorktreeTemplate({
    env: params.env,
    now: Date.now,
    backgroundUsedAt: params.backgroundUsedAt,
    options: guard,
    cacheKey,
    contentKey,
    repoRoot: params.repoRoot,
    commonDir,
    worktreeRoot: params.templateRoot,
    sourceCommit: params.baseCommit,
    backend: `sandbox-${backend.id}`,
    requireSpace: (options) =>
      options.requireDiskSpace(
        [{ path: params.templateRoot, bytes: WORKTREE_SETUP_HEADROOM_BYTES }],
        "sandbox dependency template",
      ),
    // Ready generations were validated after the builder stopped and have no writers.
    refresh: async (existing, preparing, templateOptions) => {
      previousGeneration = existing;
      // Retain exact commit identity: lifecycle scripts and local packages can consume
      // any source file. Reinstall after advancing; only the full checkout is skipped.
      const changed = await withWorktreeGitConfig(
        params.source,
        true,
        { ...gitOptions, signal: templateOptions.signal, beforeRun: templateOptions.commitGuard },
        (git) =>
          git.run(
            params.source,
            [
              "diff-tree",
              "--no-commit-id",
              "-r",
              "--no-renames",
              "--name-only",
              "-z",
              existing.sourceCommit,
              params.baseCommit,
              "--",
            ],
            { signal: templateOptions.signal, killProcessTree: true },
          ),
      );
      changedPaths =
        changed.code === 0 && changed.termination === "exit" && !changed.stdoutTruncatedBytes
          ? changed.stdout.split("\0").filter(Boolean)
          : undefined;
      if (!changedPaths) {
        recordWorktreeTemplateProbeFailure("diff-probe-failed", changed);
        return false;
      }
      if (changedPaths.some((entry) => path.posix.basename(entry) === ".gitattributes")) {
        setWorktreePreparationTemplate(undefined, { refreshRejectReason: "attributes-changed" });
        return false;
      }
      await timeWorktreePreparationPhase("templateClone", () =>
        backend.cloneTemplate(existing.path, preparing.path, templateOptions),
      );
      await prepare(preparing.path, templateOptions, existing.sourceCommit);
      manifest = await prepareManifest(preparing, templateOptions);
      return true;
    },
    prepare: async (preparing, templateOptions) => {
      await prepare(preparing.path, templateOptions);
      manifest = await prepareManifest(preparing, templateOptions);
    },
  });
  if (!record) {
    return undefined;
  }
  try {
    const selected = {
      record,
      backend,
      manifest: manifest ?? (await prepareManifest(record, guard)),
    };
    return {
      ...selected,
      clone: (options: LocalWorkspaceTemplateCloneOptions) =>
        cloneLocalWorkspaceTemplate(selected, options),
    };
  } catch (error) {
    await record.release(error);
    throw error;
  }
}

/** The caller holds worktree mutation before projection custody, matching removal's lock order. */
export async function cloneLocalWorkspaceTemplate(
  prepared: {
    record: Pick<WorktreeTemplateRecord, "path">;
    backend: WorktreeFilesystemBackend;
    manifest: TemplateManifest;
  },
  params: LocalWorkspaceTemplateCloneOptions,
) {
  using _ = observeDiagnosticsTimelinePhases(`${TEMPLATE_PHASE}.clone`);
  const { record, backend } = prepared;
  const { guard } = params;
  guard.commitGuard();
  await guard.requireDiskSpace(
    [
      {
        path: params.destination,
        bytes:
          backend.id === "btrfs" ? backend.estimateCloneBytes(0, 0) : WORKTREE_SETUP_HEADROOM_BYTES,
      },
    ],
    "sandbox workspace clone",
  );
  try {
    await timeWorktreePreparationPhase("templateApply", () =>
      backend.cloneTemplate(record.path, params.destination, guard),
    );
  } catch (error) {
    if (hasWorktreeUnknownOutcome(error)) {
      throw error;
    }
    await nativeWorktreeFilesystem.remove(params.destination, guard);
    log.warn("sandbox dependency snapshot unavailable; using source-only checkout");
    return false;
  }
  // This .git was host-created and read-only throughout installation; guests only
  // receive the independent cloned metadata after its session branch is selected.
  await requireGit(params.destination, ["branch", "-m", params.branch], {
    signal: guard.signal,
    beforeRun: guard.commitGuard,
    stateOwnerPath: guard.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  });
  return {
    ...prepared.manifest,
    ...(backend.id === "btrfs"
      ? { clonedDevice: (await fs.stat(params.destination, { bigint: true })).dev }
      : {}),
  };
}
