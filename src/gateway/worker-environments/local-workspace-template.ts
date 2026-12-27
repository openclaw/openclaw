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
import {
  withWorktreeGitConfig,
  worktreeHasGitlinks,
} from "../../agents/worktrees/checkout-git-config.js";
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
import { requireGit, runGit, worktreePathExists } from "../../agents/worktrees/git.js";
import {
  recordWorktreeTemplateProbeFailure,
  setWorktreePreparationTemplate,
  timeWorktreePreparationPhase,
} from "../../agents/worktrees/preparation-timing.js";
import { acquireWorktreeRunLease } from "../../agents/worktrees/run-lease.js";
import {
  prepareWorktreeTemplate,
  retainWorktreeTemplate,
  type PreparedWorktreeTemplate,
} from "../../agents/worktrees/template-cache.js";
import {
  listTemplatesAsync,
  readTemplateAsync,
  readTemplateManifest,
  prepareTemplateManifest,
  type TemplateManifest,
} from "../../agents/worktrees/template-registry-async.js";
import {
  worktreeTemplateMutationKey,
  type WorktreeTemplateRecord,
} from "../../agents/worktrees/template-registry.js";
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
import { requestLocalWorkspaceTemplate } from "./local-workspace-prewarm.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { captureTemplateWorkspaceManifest } from "./workspace-manifest-worker.js";
import { buildCacheInputPaths, WORKSPACE_PATH_EXCLUSIONS_JS } from "./workspace-path-exclusions.js";

const log = createSubsystemLogger("agents/worktrees");
const TEMPLATE_PHASE = "attempt.setup.sandbox.workspace_selection.prepare.reconcile.template";
const DEPENDENCY_INPUTS = [
  ":(glob)**/pnpm-lock.yaml",
  ":(glob)**/pnpm-workspace.yaml",
  ":(glob)**/package.json",
  ":(glob)**/package.json5",
  ":(glob)**/package.yaml",
  ":(glob)**/.npmrc",
  ":(glob)**/.pnpmfile.*",
  ":(glob)**/.gitattributes",
  ":(glob)**/*.patch",
  ":(glob)**/*.diff",
];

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
      if (await worktreeHasGitlinks(git, directory)) {
        return false;
      }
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
  requestForAgent?: string;
  buildCacheInputs: string[];
  guard: Pick<WorktreeAllocationGuard, "commitGuard" | "waitBudget"> &
    Pick<WorktreeFilesystemOptions, "workerAuthority" | "idleIoPriority"> & {
      signal: AbortSignal;
    };
};

function sandboxTemplateCacheKey(commonDir: string, templateRoot: string, identity: string) {
  return digest(`sandbox-v1\n${commonDir}\n${templateRoot}\n${identity}`);
}

export async function prepareLocalWorkspaceTemplate(params: LocalWorkspaceTemplateParams) {
  using _ = observeDiagnosticsTimelinePhases(`${TEMPLATE_PHASE}.select`);
  return await timeWorktreePreparationPhase("templatePrepare", () => selectTemplate(params));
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
      requestForAgent: owner.agentId,
      source: owner.worktree.path,
      repoRoot: owner.worktree.repoRoot,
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

async function retainReadyDependencyTemplate(
  params: LocalWorkspaceTemplateParams,
  selection: {
    cacheKey: string;
    backend: string;
    contentKey: (commit: string) => string;
  },
  gitOptions: NonNullable<Parameters<typeof runGit>[2]>,
) {
  const { env, guard, source, baseCommit } = params;
  const { cacheKey, backend, contentKey } = selection;
  const exactKey = contentKey(baseCommit);
  const preferred = await readTemplateAsync(
    env,
    cacheKey,
    guard.commitGuard,
    exactKey,
    guard.workerAuthority,
  );
  const exact =
    preferred?.status === "ready" &&
    preferred.backend === backend &&
    preferred.contentKey === exactKey &&
    (await worktreePathExists(path.join(preferred.path, "node_modules", ".modules.yaml")))
      ? preferred
      : undefined;
  const generations = (await listTemplatesAsync(env, guard.commitGuard, guard.workerAuthority))
    .filter(
      (row) =>
        row.status === "ready" &&
        row.backend === backend &&
        worktreeTemplateMutationKey(row.cacheKey) === cacheKey,
    )
    .toSorted((left, right) => right.createdAt - left.createdAt);
  const candidates = generations.filter(
    (row) => row.contentKey === contentKey(row.sourceCommit) && row.contentKey !== exactKey,
  );
  const retain = (candidate: WorktreeTemplateRecord) => {
    guard.signal.throwIfAborted();
    return retainWorktreeTemplate(
      env,
      { cacheKey, backend, contentKey: candidate.contentKey, now: Date.now() },
      guard.commitGuard,
      undefined,
      guard.workerAuthority,
    );
  };
  // Any ready generation beats a full copy: the clone moves its source to the selected commit.
  // Accepted: its node_modules can predate the selected commit until the agent reinstalls. A
  // changed lockfile triggers the turn's reinstall notice; a changed install input the lockfile
  // does not record (for example .npmrc) does not.
  // Checking out across a .gitattributes change leaves unchanged files in their old form, so
  // those generations are skipped.
  const newest = async () => {
    for (const generation of generations) {
      const attributes = await withWorktreeGitConfig(source, true, gitOptions, (git) =>
        git.run(
          source,
          [
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--no-renames",
            "--name-only",
            generation.sourceCommit,
            baseCommit,
            "--",
            ":(glob)**/.gitattributes",
          ],
          gitOptions,
        ),
      );
      if (attributes.code !== 0 || attributes.termination !== "exit" || attributes.stdout.trim()) {
        continue;
      }
      const record = await retain(generation);
      if (record) {
        return { record, stale: true };
      }
    }
    return undefined;
  };
  if (!exact && candidates.length === 0) {
    return await newest();
  }
  const [sourceDependentInstall, installFiles] = await Promise.all([
    runGit(
      source,
      [
        "grep",
        "-q",
        "-i",
        "-E",
        "-e",
        "pnpm[-_]?file|patched[-_]?dependencies|only[-_]?built[-_]?dependencies[-_]?file|(^|[^[:alnum:]_])file:",
        "-e",
        `(^|[[:space:]"'{,])(directories|pnpm:devPreinstall|preinstall|install|postinstall|preprepare|prepare|postprepare)["']?[[:space:]]*:`,
        baseCommit,
        "--",
        ":(glob)**/.npmrc",
        "pnpm-workspace.yaml",
        ":(glob)**/package.json",
        ":(glob)**/package.json5",
        ":(glob)**/package.yaml",
        ":(glob)**/pnpm-lock.yaml",
      ],
      gitOptions,
    ),
    runGit(
      source,
      [
        "ls-tree",
        baseCommit,
        "--",
        "pnpm-lock.yaml",
        ".pnpmfile.cjs",
        ".pnpmfile.mjs",
        ".pnpmfile.js",
      ],
      gitOptions,
    ),
  ]);
  const requireUnchangedSource =
    sourceDependentInstall.code !== 1 ||
    sourceDependentInstall.termination !== "exit" ||
    installFiles.code !== 0 ||
    installFiles.termination !== "exit" ||
    !/^100(?:644|755) blob [0-9a-f]+\tpnpm-lock\.yaml$/u.test(installFiles.stdout.trimEnd());
  const paths = requireUnchangedSource ? [] : DEPENDENCY_INPUTS;
  const diff = ["diff", "--quiet", "--no-ext-diff", "--no-textconv"];
  const [tracked, untracked] = await withWorktreeGitConfig(source, true, gitOptions, (git) =>
    Promise.all([
      git.run(source, ["--no-optional-locks", ...diff, baseCommit, "--", ...paths], gitOptions),
      git.run(
        source,
        [
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
          "--",
          ...paths,
          ":(glob,exclude)**/node_modules/**",
        ],
        gitOptions,
      ),
    ]),
  );
  if (
    tracked.code !== 0 ||
    tracked.termination !== "exit" ||
    untracked.code !== 0 ||
    untracked.termination !== "exit" ||
    untracked.stdout ||
    untracked.stdoutTruncatedBytes
  ) {
    return await newest();
  }
  if (exact) {
    const record = await retain(exact);
    if (record) {
      return { record, stale: false };
    }
  }
  for (const candidate of candidates) {
    if (!(await worktreePathExists(path.join(candidate.path, "node_modules", ".modules.yaml")))) {
      continue;
    }
    const older = await runGit(
      source,
      ["merge-base", "--is-ancestor", candidate.sourceCommit, baseCommit],
      gitOptions,
    );
    if (older.code !== 0 || older.termination !== "exit") {
      continue;
    }
    const unchanged = await runGit(
      source,
      [
        ...diff,
        candidate.sourceCommit,
        baseCommit,
        "--",
        ...paths,
        ...(requireUnchangedSource ? [] : [":(glob)**/node_modules/**"]),
      ],
      gitOptions,
    );
    if (unchanged.code === 0 && unchanged.termination === "exit") {
      const record = await retain(candidate);
      if (record) {
        return { record, stale: false };
      }
    }
  }
  return await newest();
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
    env: { GIT_NO_REPLACE_OBJECTS: "1" },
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
  const commonDir = path.resolve(
    params.source,
    await requireGit(params.source, ["rev-parse", "--git-common-dir"], gitOptions),
  );
  const templateBackend = `sandbox-${backend.id}`;
  const requestTemplate = (agentId: string, identityKey?: string) =>
    requestLocalWorkspaceTemplate(
      JSON.stringify([commonDir, params.templateRoot, params.baseCommit, agentId, identityKey]),
      {
        agentId,
        repoRoot: params.repoRoot,
        templateRoot: params.templateRoot,
        baseCommit: params.baseCommit,
        identityKey,
      },
    );
  if (params.requestForAgent !== undefined) {
    const templates = await listTemplatesAsync(
      params.env,
      guard.commitGuard,
      guard.workerAuthority,
    );
    // The image identity needs the container engine, which can be slow to answer.
    if (
      !templates.some(
        (row) =>
          row.status === "ready" &&
          row.backend === templateBackend &&
          row.commonDir === commonDir &&
          row.worktreeRoot === params.templateRoot,
      )
    ) {
      requestTemplate(params.requestForAgent);
      setWorktreePreparationTemplate("unavailable", { reason: "no-ready" });
      return undefined;
    }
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
  const cacheKey = sandboxTemplateCacheKey(commonDir, params.templateRoot, identity.key);
  const lockfileDigest = digest(lockfile.stdout);
  const contentKeyFor = (commit: string) => digest(`${commit}\n${lockfileDigest}\n${identity.key}`);
  const contentKey = contentKeyFor(params.baseCommit);
  const selectedTemplate = async (record: PreparedWorktreeTemplate) => {
    try {
      const selected = {
        record,
        backend,
        manifest: manifest ?? (await prepareManifest(record, guard)),
      };
      return {
        record,
        clone: (options: LocalWorkspaceTemplateCloneOptions) =>
          cloneLocalWorkspaceTemplate(selected, options, buildCacheInputs),
      };
    } catch (error) {
      await record.release(error);
      throw error;
    }
  };
  if (params.requestForAgent !== undefined) {
    const selected = await retainReadyDependencyTemplate(
      params,
      { cacheKey, backend: templateBackend, contentKey: contentKeyFor },
      gitOptions,
    );
    const record = selected?.record;
    if (!record || selected.stale) {
      requestTemplate(params.requestForAgent, identity.key);
    }
    setWorktreePreparationTemplate(record ? "warm" : "unavailable", {
      reason: !record
        ? "no-ready"
        : selected.stale
          ? "stale-ready"
          : record.sourceCommit === params.baseCommit
            ? "ready"
            : "compatible-ready",
    });
    return record && (await selectedTemplate(record));
  }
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
    backend: templateBackend,
    requireSpace: (options) =>
      options.requireDiskSpace(
        [{ path: params.templateRoot, bytes: WORKTREE_SETUP_HEADROOM_BYTES }],
        "sandbox dependency template",
      ),
    refresh: async (existing, preparing, templateOptions) => {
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
        changedPaths = undefined;
        setWorktreePreparationTemplate(undefined, { refreshRejectReason: "attributes-changed" });
        return false;
      }
      previousGeneration = existing;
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
  return record && (await selectedTemplate(record));
}

async function cloneLocalWorkspaceTemplate(
  prepared: {
    record: Pick<WorktreeTemplateRecord, "path" | "sourceCommit">;
    backend: WorktreeFilesystemBackend;
    manifest: TemplateManifest;
  },
  params: LocalWorkspaceTemplateCloneOptions,
  buildCacheInputs: string[],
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
  const clonedDevice =
    backend.id === "btrfs" ? (await fs.stat(params.destination, { bigint: true })).dev : undefined;
  await requireGit(params.destination, ["branch", "-m", params.branch], {
    signal: guard.signal,
    beforeRun: guard.commitGuard,
    stateOwnerPath: guard.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  });
  if (record.sourceCommit === params.baseCommit) {
    return { ...prepared.manifest, clonedDevice };
  }
  // The checkout only moves tracked files, so the template manifest plus the commit diff
  // describes the clone without rescanning it. The diff runs first: the checkout prunes the
  // retained commit from the clone.
  const changed = await runGit(
    params.destination,
    [
      "diff-tree",
      "--no-commit-id",
      "-r",
      "--no-renames",
      "--name-only",
      "-z",
      record.sourceCommit,
      params.baseCommit,
      "--",
    ],
    { signal: guard.signal, beforeRun: guard.commitGuard, killProcessTree: true },
  );
  await timeWorktreePreparationPhase("checkout", () =>
    prepareLocalWorkspaceCheckout({
      ...params,
      retainedCommit: record.sourceCommit,
      signal: guard.signal,
      assertCurrent: guard.commitGuard,
      workerAuthority: guard.workerAuthority,
    }),
  );
  const changedPaths =
    changed.code === 0 && changed.termination === "exit" && !changed.stdoutTruncatedBytes
      ? changed.stdout.split("\0").filter(Boolean)
      : undefined;
  const manifest = await timeWorktreePreparationPhase("snapshot", () =>
    captureTemplateWorkspaceManifest(
      {
        root: params.destination,
        baseCommit: params.baseCommit,
        buildCacheInputs,
        captureFingerprints: clonedDevice !== undefined,
        previous:
          changedPaths &&
          !changedPaths.some((entry) => path.posix.basename(entry) === ".gitattributes")
            ? { ...prepared.manifest, changedPaths }
            : undefined,
      },
      guard.signal,
    ),
  );
  return { ...manifest, clonedDevice };
}
