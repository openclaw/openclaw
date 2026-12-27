import fs from "node:fs/promises";
import path from "node:path";
import type { WorktreeAllocationGuard } from "../../agents/worktrees/allocation.js";
import { withWorktreeGitConfig } from "../../agents/worktrees/checkout-git-config.js";
import type { WorktreeFilesystemOptions } from "../../agents/worktrees/filesystem-backend.types.js";
import {
  nativeWorktreeFilesystem,
  prepareWorktreeFilesystemMutation,
} from "../../agents/worktrees/filesystem-native.js";
import { commandError, gitEnvironment, requireGit, runGit } from "../../agents/worktrees/git.js";
import { timeWorktreePreparationPhase } from "../../agents/worktrees/preparation-timing.js";
import type { TemplateManifest } from "../../agents/worktrees/template-registry-async.js";
import type { WorktreeWorkerAuthority } from "../../agents/worktrees/types.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceEffect,
  type PreparedSessionSourceEffect,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { openCommandStdinFile } from "../../process/command-stdin-file.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { idleIoPriorityArgv } from "../../process/idle-io-priority.js";
import { withGitProcessOperation } from "../../process/spawn-diagnostics.js";
import { prepareSandboxMountSources } from "../../skills/runtime/refresh.js";
import { parseGitHubRemoteUrl } from "../github-remote.js";
import { localWorkspaceProjectionRoot } from "./local-workspace-paths.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { prepareWorkerWorkspaceGitPack } from "./workspace-git-base.js";
import { captureInitialLocalWorkspaceManifest } from "./workspace-manifest-worker.js";

const RECONCILE_PHASE = "attempt.setup.sandbox.workspace_selection.prepare.reconcile";

export type LocalWorkspaceTemplateCloneOptions = {
  source: string;
  baseCommit: string;
  temporaryRoot: string;
  branch: string;
  destination: string;
  guard: WorktreeFilesystemOptions &
    Pick<WorktreeAllocationGuard, "requireDiskSpace"> & { signal: AbortSignal };
};

type CheckoutAuthority = {
  signal: AbortSignal;
  assertCurrent: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
  idleIoPriority?: boolean;
};

function checkoutCurrent(source: PreparedSessionSourceEffect, params: CheckoutAuthority) {
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    source.assertCurrent();
  };
  const workspaceEvidence = [
    ...new Set([
      ...(source.workspaceEvidence ?? []),
      ...(params.workerAuthority?.workspaceEvidence ?? []),
    ]),
  ];
  return Object.assign(assertCurrent, {
    prepareSessionSourceEffect: async () => ({
      ...source,
      release: undefined,
      assertCurrent,
      workspaceEvidence,
    }),
  });
}

function checkoutGitEnvironment(home: string) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitNullConfigPath(),
    GIT_CONFIG_SYSTEM: gitNullConfigPath(),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function configureProjectionFetch(
  params: CheckoutAuthority & {
    source: string;
    destination: string;
  },
  cleanEnv: NodeJS.ProcessEnv,
) {
  const options = {
    idleIoPriority: params.idleIoPriority,
    baseEnv: cleanEnv,
    env: cleanEnv,
    signal: params.signal,
    beforeRun: params.assertCurrent,
    stateOwnerPath: params.workerAuthority?.stateOwnerPath,
  };
  await requireGit(
    params.destination,
    ["config", "--local", "--replace-all", "openclaw.projection", "true"],
    options,
  );
  const origin = await runGit(params.source, ["config", "--get", "remote.origin.url"], options);
  if (origin.code !== 0 && origin.code !== 1) {
    throw commandError("git config remote.origin.url", origin);
  }
  const repository = parseGitHubRemoteUrl(origin.stdout);
  if (!repository) {
    return;
  }
  const url = `https://github.com/${repository.owner}/${repository.repo}`;
  const config: Record<string, string> = { "remote.origin.url": `${url}.git` };
  for (const remote of ["origin", url, `${url}.git`]) {
    config[`remote.${remote}.promisor`] = "true";
    config[`remote.${remote}.partialclonefilter`] = "blob:none";
  }
  for (const [key, value] of Object.entries(config)) {
    await requireGit(
      params.destination,
      ["config", "--local", "--replace-all", key, value],
      options,
    );
  }
}

export async function localWorkspaceProjectionPath(owner: {
  worktree: { id: string };
  env?: NodeJS.ProcessEnv;
}) {
  if (!/^[a-f0-9-]{36}$/u.test(owner.worktree.id)) {
    throw new Error("Invalid managed worktree identity");
  }
  return path.join(await localWorkspaceProjectionRoot(owner.env), owner.worktree.id, "workspace");
}

export async function prepareLocalWorkspaceCheckout(
  params: CheckoutAuthority & {
    source: string;
    destination: string;
    temporaryRoot: string;
    baseCommit: string;
    retainedCommit?: string;
    callerCleansTemporaryRoot?: true;
    branch: string;
  },
) {
  using phases = observeDiagnosticsTimelinePhases(`${RECONCILE_PHASE}.checkout.pack`);
  const { signal, destination: repo } = params;
  const source = await prepareSessionSourceEffect(
    composeSessionSourceAssertion([params.assertCurrent, params.workerAuthority?.assertCurrent]),
  );
  await using _ = { [Symbol.asyncDispose]: async () => await source.release?.() };
  const current = checkoutCurrent(source, params);
  const filesystem = { commitGuard: current, signal, workerAuthority: params.workerAuthority };
  const prepare = () => prepareWorktreeFilesystemMutation(filesystem, source);
  await prepare();
  current();
  const temporary = await fs.mkdtemp(path.join(params.temporaryRoot, "git-"));
  let staged: string | undefined;
  try {
    await prepare();
    current();
    await fs.mkdir(repo, { recursive: true, mode: 0o700 });
    const cleanEnv = checkoutGitEnvironment(temporary);
    const git = (args: string[], input?: Uint8Array) =>
      requireGit(repo, args, {
        idleIoPriority: params.idleIoPriority,
        baseEnv: cleanEnv,
        env: cleanEnv,
        input,
        signal,
        killProcessTree: true,
        beforeRun: current,
        stateOwnerPath: params.workerAuthority?.stateOwnerPath,
      });
    const gitDirectory = path.join(repo, ".git");
    const packDirectory = path.join(gitDirectory, "objects", "pack");
    if (!params.retainedCommit) {
      if (process.platform !== "win32") {
        await prepare();
        current();
        try {
          await fs.mkdir(gitDirectory);
          staged = path.join(packDirectory, `tmp_${path.basename(temporary)}`);
        } catch (error) {
          if (!hasErrnoCode(error, "EEXIST")) {
            throw error;
          }
        }
      }
      await git([
        "init",
        "--quiet",
        "--template=",
        "--object-format=" + (params.baseCommit.length === 40 ? "sha1" : "sha256"),
      ]);
    }
    const preparedPack = await withWorktreeGitConfig(
      params.source,
      true,
      {
        idleIoPriority: params.idleIoPriority,
        signal,
        beforeRun: current,
        stateOwnerPath: params.workerAuthority?.stateOwnerPath,
      },
      (sourceGit) =>
        sourceGit.withContentEnvironment(async (baseEnv) => {
          await prepare();
          current();
          if (staged) {
            return await prepareWorkerWorkspaceGitPack({
              root: params.source,
              baseCommit: params.baseCommit,
              retainedCommit: params.retainedCommit,
              fastLocalPack: !params.retainedCommit,
              temporaryRoot: temporary,
              outputPackPath: `${staged}.pack`,
              outputPackPrefix: staged,
              signal,
              baseEnv,
              idleIoPriority: params.idleIoPriority,
            });
          }
          return {
            packPath: await prepareWorkerWorkspaceGitPack({
              root: params.source,
              baseCommit: params.baseCommit,
              retainedCommit: params.retainedCommit,
              fastLocalPack: !params.retainedCommit,
              temporaryRoot: temporary,
              signal,
              baseEnv,
              idleIoPriority: params.idleIoPriority,
            }),
          };
        }),
    );
    const pack = preparedPack.packPath;
    let packId = preparedPack.indexedPackId;
    if (staged && packId) {
      staged = `${staged}-${packId}`;
    }
    phases.mark(`${RECONCILE_PHASE}.checkout.index`);
    if (!packId) {
      await using input = staged ? undefined : await openCommandStdinFile(pack);
      const indexArgs = staged ? [pack] : ["--stdin", "--fix-thin"];
      await prepare();
      current();
      const result = await withGitProcessOperation(
        "workspace.inventory",
        () =>
          runCommandWithTimeout(
            idleIoPriorityArgv(
              ["git", "-C", repo, "index-pack", ...indexArgs],
              params.idleIoPriority,
            ),
            {
              stdinFile: input?.stdinFile,
              baseEnv: gitEnvironment(cleanEnv),
              signal,
              timeoutMs: resolveTimeoutMs("gateway.local-workspace-checkout", 300_000),
              maxOutputBytes: 4096,
              terminateOnOutputLimit: true,
              killProcessTree: true,
              requireProcessTreeExtinction: true,
            },
          ),
        "default",
      );
      if (result.code !== 0 || result.termination !== "exit") {
        throw commandError("git index-pack", result);
      }
      if (staged) {
        packId = result.stdout.trim();
      }
    }
    if (staged) {
      if (!packId || packId.length !== params.baseCommit.length || !/^[a-f0-9]+$/u.test(packId)) {
        throw new Error("Git returned an invalid workspace pack identity");
      }
      const installed = path.join(packDirectory, `pack-${packId}`);
      await prepare();
      current();
      {
        await using packFile = await fs.open(pack, "r");
        await prepare();
        current();
        await packFile.sync();
      }
      await prepare();
      current();
      const modePath = `${staged}.mode`;
      let mode: number;
      {
        await using probe = await fs.open(modePath, "wx", 0o444);
        mode = (await probe.stat()).mode & 0o777;
      }
      await prepare();
      current();
      await fs.unlink(modePath);
      for (const extension of [".pack", ".rev", ".idx"]) {
        const file = `${staged}${extension}`;
        await prepare();
        current();
        try {
          await fs.chmod(file, mode);
        } catch (error) {
          if (extension !== ".rev" || !hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          continue;
        }
        await prepare();
        current();
        await fs.rename(file, `${installed}${extension}`);
      }
      staged = undefined;
    }
    await prepare();
    current();
    phases.mark(`${RECONCILE_PHASE}.checkout.materialize`);
    await fs.appendFile(path.join(repo, ".git", "shallow"), params.baseCommit + "\n", {
      mode: 0o600,
    });
    await git([
      "-c",
      "checkout.workers=0",
      "checkout",
      "--quiet",
      params.retainedCommit ? "-B" : "-b",
      params.branch,
      params.baseCommit,
    ]);
    if (params.retainedCommit) {
      phases.mark(`${RECONCILE_PHASE}.checkout.repack`);
      await git(["reflog", "expire", "--expire=all", "--all"]);
      await git(["repack", "-ad", "--window=0"]);
      await prepare();
      current();
      await fs.writeFile(path.join(repo, ".git", "shallow"), params.baseCommit + "\n");
    }
    phases.mark(`${RECONCILE_PHASE}.checkout.configure`);
    await configureProjectionFetch({ ...params, assertCurrent: current }, cleanEnv);
  } finally {
    phases.mark(`${RECONCILE_PHASE}.checkout.cleanup`);
    if (staged) {
      for (const extension of [".mode", ".idx", ".rev", ".pack"]) {
        await fs.rm(`${staged}${extension}`, { force: true });
      }
    }
    if (!params.callerCleansTemporaryRoot) {
      await nativeWorktreeFilesystem.remove(temporary, { commitGuard: () => {} });
    }
  }
}

export async function assertLocalWorkspaceDirectory(directory: string) {
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await fs.realpath(directory)) !== directory
  ) {
    throw new Error("Local sandbox workspace directory changed; preserved for recovery");
  }
}

export async function initializeLocalWorkspaceProjection(
  params: CheckoutAuthority & {
    owner: LocalWorkspaceOwner;
    projectionPath: string;
    baseCommit: string;
    buildCacheInputs: () => Promise<string[]>;
    dependencies?: {
      allocation?: WorktreeAllocationGuard;
      template?: {
        record: { sourceCommit: string };
        clone: (
          options: LocalWorkspaceTemplateCloneOptions,
        ) => Promise<false | (TemplateManifest & { clonedDevice?: bigint })>;
      };
    };
  },
): Promise<{
  rawManifest: string;
  manifestRef: string;
  projectionFingerprints?: Buffer | null;
  clonedDevice?: bigint;
  buildCacheInputs: string[];
  preparedDirectories?: string[];
}> {
  using phases = observeDiagnosticsTimelinePhases(`${RECONCILE_PHASE}.initialize`);
  const { signal, dependencies } = params;
  const workerAuthority = {
    ...params.owner.workerAuthority,
    ...params.workerAuthority,
    workspaceEvidence: [
      ...new Set([
        ...(params.owner.workerAuthority?.workspaceEvidence ?? []),
        ...(params.workerAuthority?.workspaceEvidence ?? []),
      ]),
    ],
  };
  const source = await prepareSessionSourceEffect(
    composeSessionSourceAssertion([
      params.assertCurrent,
      params.owner.assertCurrent,
      params.owner.workerAuthority?.assertCurrent,
      params.workerAuthority?.assertCurrent,
    ]),
  );
  await using _ = { [Symbol.asyncDispose]: async () => await source.release?.() };
  const current = checkoutCurrent(source, { ...params, workerAuthority });
  const filesystem = { commitGuard: current, signal, workerAuthority };
  const prepare = () => prepareWorktreeFilesystemMutation(filesystem, source);
  const parent = path.dirname(params.projectionPath);
  await prepare();
  current();
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  await assertLocalWorkspaceDirectory(parent);
  await prepare();
  current();
  await nativeWorktreeFilesystem.remove(params.projectionPath, filesystem);
  await prepare();
  current();
  const temporary = await fs.mkdtemp(path.join(parent, ".prepare-"));
  try {
    const repo = path.join(temporary, "workspace");
    const checkout = {
      source: params.owner.worktree.path,
      destination: repo,
      temporaryRoot: temporary,
      baseCommit: params.baseCommit,
      branch: params.owner.worktree.branch,
      signal,
      assertCurrent: current,
      workerAuthority,
    };
    const buildCacheInputs = await params.buildCacheInputs();
    phases.mark(`${RECONCILE_PHASE}.template`);
    const cloned =
      dependencies?.template &&
      dependencies.allocation &&
      (await dependencies.template.clone({
        ...checkout,
        guard: {
          ...dependencies.allocation,
          signal: dependencies.allocation.signal
            ? AbortSignal.any([signal, dependencies.allocation.signal])
            : signal,
          commitGuard: composeSessionSourceAssertion([
            dependencies.allocation.commitGuard,
            current,
          ]),
          workerAuthority: {
            ...dependencies.allocation.workerAuthority,
            assertCurrent: composeSessionSourceAssertion([
              dependencies.allocation.workerAuthority.assertCurrent,
              workerAuthority.assertCurrent,
              current,
            ]),
            stateOwnerPath:
              workerAuthority.stateOwnerPath ??
              dependencies.allocation.workerAuthority.stateOwnerPath,
            workspaceEvidence: [
              ...new Set([
                ...(dependencies.allocation.workerAuthority.workspaceEvidence ?? []),
                ...(workerAuthority.workspaceEvidence ?? []),
              ]),
            ],
          },
        },
      }));
    if (!cloned) {
      phases.mark(`${RECONCILE_PHASE}.checkout`);
      await timeWorktreePreparationPhase("checkout", () =>
        prepareLocalWorkspaceCheckout({ ...checkout, callerCleansTemporaryRoot: true }),
      );
    } else if (dependencies?.template?.record.sourceCommit === checkout.baseCommit) {
      await configureProjectionFetch(checkout, checkoutGitEnvironment(temporary));
    }
    phases.mark(`${RECONCILE_PHASE}.layout`);
    let preparedDirectories: string[] = [];
    for (const root of dependencies ? [params.owner.worktree.path, repo] : []) {
      const created = await prepareSandboxMountSources(
        {
          workspaceDir: root,
          agentWorkspaceDir: root,
          workdir: "/workspace",
          workspaceAccess: "none",
        },
        current,
        workerAuthority.stateOwnerPath,
      );
      if (root === repo) {
        preparedDirectories = created.map((directory) =>
          path.relative(repo, directory).split(path.sep).join("/"),
        );
      }
    }
    phases.mark(`${RECONCILE_PHASE}.manifest_scan`);
    const initial =
      cloned ||
      (await timeWorktreePreparationPhase("snapshot", async () =>
        captureInitialLocalWorkspaceManifest({
          root: repo,
          baseCommit: params.baseCommit,
          buildCacheInputs: new Set(buildCacheInputs),
          signal,
        }),
      ));
    await prepare();
    current();
    phases.mark(`${RECONCILE_PHASE}.publish`);
    await fs.rename(repo, params.projectionPath);
    return { ...initial, buildCacheInputs, ...(cloned ? { preparedDirectories } : {}) };
  } finally {
    phases.mark(`${RECONCILE_PHASE}.cleanup`);
    await nativeWorktreeFilesystem.remove(temporary, { commitGuard: () => {} });
  }
}
