import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  listWorkspaceProjects,
  resolveRecordedProjectByRoot,
} from "../../projects/project-registry.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import {
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
  resolveSessionAgentId,
} from "../agent-scope.js";
import { quiesceLocalWorkspace } from "../sandbox/local-workspace-quiescence.js";
import { withSandboxWorkspaceMigration } from "../sandbox/registry-lifecycle.js";
import {
  captureWorkspaceFilesystemEvidence,
  assertWorkspaceFilesystemEvidence,
} from "../workspace-state-guard.js";
import { withWorktreeMutationLease, type WorktreeAllocationGuard } from "./allocation.js";
import {
  capturedWorktreeSourcePath,
  captureOwnedWorktreeSource,
  isCapturedWorktreeSource,
} from "./captured-source.js";
import { commandError, requireGit, runGit } from "./git.js";
import { readRegistryWorktree } from "./registry-read.js";
import { updateRegistryWorktree } from "./registry.js";
import { assertExactStateSourceIdentity } from "./removal-git.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { exactSnapshotPrefix, exactStateSnapshotSchema } from "./snapshot-exact-state.js";
import {
  withOwnedWorktreeSource,
  admitWritableWorktreeSourcePaths,
  waitForWorktreeSourceAccesses,
  WorktreeSourceCaptureRequiredError,
} from "./source-access.js";
import {
  capturedWorktreeCheckoutSchema,
  capturedWorktreeStashesSchema,
  capturedWorktreeSettingsSchema,
  capturedCheckoutDefaults,
  capturedSourceGitEnvironment,
  importWorktreeSource,
  inspectWorktreeSource,
  withCapturedWorktreeLocks,
} from "./source-capture.js";
import { withWorktreeSourceRuntime } from "./source-runtime.js";
import {
  findCapturedWorktreeSource,
  readWorktreeSource,
  readWorktreeSourceMigration,
  readWorktreeSourceStashHistory,
  writeWorktreeSource,
  writeWorktreeSourceMigration,
} from "./source-store.js";
import {
  configureCapturedWorktreeScopedTransport,
  configureCapturedWorktreeTransport,
  resolveWorktreeTransportAuthority,
} from "./source-transport.js";
import type {
  ManagedWorktreeRecord,
  ManagedWorktreeSource,
  WorktreeWorkerAuthority,
} from "./types.js";

const locksSchema = z.object({
  token: z.string().uuid(),
  paths: z.array(z.string().min(1)).max(4),
});
const receiptSchema = z
  .object({
    version: z.literal(1),
    migrationId: z.string().uuid(),
    sourceId: z.string().uuid(),
    sourceCreatedAt: z.number().int().nonnegative(),
    originPath: z.string().min(1),
    capturePath: z.string().min(1),
    previousSourceId: z.string().uuid().optional(),
    originKey: z.string().min(1),
    phase: z.enum(["capturing", "ready", "rebound"]),
    originalGit: z.string(),
    checkoutPath: z.string().optional(),
    gitdir: z.string().optional(),
    checkout: capturedWorktreeCheckoutSchema.optional(),
    stashes: capturedWorktreeStashesSchema.optional(),
    originUrl: z.string().optional(),
    restoreTransport: z
      .object({
        transport: z.array(z.tuple([z.string(), z.string()])),
        pushDestinations: z.array(z.tuple([z.string(), z.array(z.string())])),
        pushFallback: z.tuple([z.string(), z.array(z.string())]).nullable(),
      })
      .strict()
      .optional(),
    restoreSettings: capturedWorktreeSettingsSchema.optional(),
    locks: locksSchema.optional(),
    paused: z.array(
      z.object({
        workspace: z.string(),
        runtimes: z.array(z.object({ name: z.string(), id: z.string().regex(/^[a-f0-9]{64}$/u) })),
      }),
    ),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;

async function configureMigratedCheckoutSettings(params: {
  root: string;
  gitdir: string;
  publishedGitdir: string;
  settings: z.infer<typeof capturedWorktreeSettingsSchema>;
  signal?: AbortSignal;
  assertCurrent: () => void;
}) {
  const env = capturedSourceGitEnvironment(params.root);
  const options = { baseEnv: env, env, signal: params.signal, beforeRun: params.assertCurrent };
  const write = async (key: string, value: string) => {
    await requireGit(
      params.root,
      ["config", "--local", "extensions.worktreeConfig", "true"],
      options,
    );
    await requireGit(
      params.root,
      ["config", "--file", path.join(params.gitdir, "config.worktree"), key, value],
      options,
    );
  };
  const excludesFile = params.settings.excludesFiles.at(-1);
  const inheritedExcludes = await runGit(
    params.root,
    [`--git-dir=${params.gitdir}`, "config", "--get", "core.excludesFile"],
    options,
  );
  if (inheritedExcludes.code !== 0 && inheritedExcludes.code !== 1) {
    throw commandError("git config checkout excludes", inheritedExcludes);
  }
  if (excludesFile || inheritedExcludes.code === 0) {
    const filename = "source-excludes";
    if (excludesFile) {
      await fs.writeFile(
        path.join(params.gitdir, filename),
        Buffer.from(excludesFile[0], "base64"),
        { mode: 0o600 },
      );
    }
    await write(
      "core.excludesFile",
      excludesFile ? path.join(params.publishedGitdir, filename) : gitNullConfigPath(),
    );
  }
  const desired = new Map<string, string>([
    ...Object.entries(capturedCheckoutDefaults),
    ...params.settings.checkoutSettings.map(([setting]) => setting),
  ]);
  for (const [key, value] of desired) {
    const existing = await runGit(
      params.root,
      [`--git-dir=${params.gitdir}`, "config", "--get", key],
      options,
    );
    if (existing.code !== 0 && existing.code !== 1) {
      throw commandError("git config checkout settings", existing);
    }
    const effective =
      existing.code === 0
        ? existing.stdout.trim()
        : capturedCheckoutDefaults[key as keyof typeof capturedCheckoutDefaults];
    if (effective !== value) {
      await write(key, value);
    }
  }
}

export async function restoreMigratedWorktreeConfiguration(params: {
  env: NodeJS.ProcessEnv;
  record: ManagedWorktreeRecord;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const saved = await readWorktreeSourceMigration(params.env, params.record.id);
  const receipt = saved ? receiptSchema.parse(JSON.parse(saved.receipt_json)) : undefined;
  if (
    (!receipt?.restoreTransport && !receipt?.restoreSettings) ||
    receipt.sourceId !== params.record.source?.id
  ) {
    return;
  }
  const source = params.record.source;
  const env = capturedSourceGitEnvironment(source.storagePath);
  const gitdir = await requireGit(params.record.path, ["rev-parse", "--absolute-git-dir"], {
    baseEnv: env,
    env,
    signal: params.signal,
    beforeRun: params.assertCurrent,
  });
  if (receipt.restoreTransport) {
    await configureCapturedWorktreeTransport({
      root: source.storagePath,
      source: receipt.restoreTransport,
      trusted: [],
      capturedFrom: receipt.capturePath,
      worktree: { originPath: params.record.path, gitdir },
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    });
  }
  if (receipt.restoreSettings) {
    await configureMigratedCheckoutSettings({
      root: source.storagePath,
      gitdir,
      publishedGitdir: gitdir,
      settings: receipt.restoreSettings,
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    });
  }
}

export function worktreeSourceMigrationNeedsRecovery(receipt: string): boolean {
  const value = receiptSchema.parse(JSON.parse(receipt));
  return (
    value.phase !== "rebound" ||
    Boolean(value.locks) ||
    value.paused.some(({ runtimes }) => runtimes.length !== 0)
  );
}

async function readGitPointer(checkout: string): Promise<Buffer> {
  const handle = await fs.open(
    path.join(checkout, ".git"),
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536) {
      throw new Error(
        "Managed checkout Git metadata must be a regular file; existing files are preserved.",
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function migrateSource(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig;
    record: ManagedWorktreeRecord;
  },
  guard: Pick<WorktreeAllocationGuard, "signal" | "commitGuard" | "workerAuthority">,
): Promise<ManagedWorktreeRecord> {
  const context = captureWorktreeRunEndContext(params.env);
  const record = await readRegistryWorktree(context, params.record.id);
  guard.commitGuard();
  if (!record) {
    throw new WorktreeSourceCaptureRequiredError(
      "The managed worktree record is unavailable. Restore its registry record and retry; existing files are preserved.",
    );
  }
  const storedSource = record.source && (await readWorktreeSource(params.env, record.source.id));
  const saved = await readWorktreeSourceMigration(params.env, record.id);
  const previousReceipt = saved ? receiptSchema.parse(JSON.parse(saved.receipt_json)) : undefined;
  const savedReceipt =
    storedSource?.exposedAt !== undefined &&
    previousReceipt &&
    !worktreeSourceMigrationNeedsRecovery(saved!.receipt_json)
      ? undefined
      : previousReceipt;
  if (
    storedSource &&
    storedSource.exposedAt === undefined &&
    (!savedReceipt ||
      (savedReceipt.phase === "rebound" &&
        !savedReceipt.locks &&
        savedReceipt.paused.every(({ runtimes }) => runtimes.length === 0)))
  ) {
    return { ...record, source: storedSource };
  }
  if ((await readTrial(resolvePrefix(params.env)))?.phase === "trial") {
    throw new WorktreeSourceCaptureRequiredError(
      "The update is still starting. Retry this worktree after the Gateway reports ready; existing files are preserved.",
    );
  }
  const agentId =
    record.ownerKind === "session" && record.ownerId
      ? resolveSessionAgentId({ config: params.cfg, sessionKey: record.ownerId })
      : resolveDefaultAgentId(params.cfg);
  const sessionKey =
    record.ownerKind === "session" && record.ownerId
      ? record.ownerId
      : `agent:${agentId}:worktree-source`;
  const entry =
    record.ownerKind === "session" && record.ownerId
      ? await readSessionEntryReadOnlyInWorker({
          agentId,
          sessionKey,
          env: params.env,
          storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
            agentId,
            env: params.env,
          }),
          clone: false,
        })
      : undefined;
  const project = await resolveRecordedProjectByRoot(record.repoRoot, { env: params.env });
  const workspaceProject = listWorkspaceProjects(params.cfg).find(
    (candidate) => path.resolve(candidate.repoRoot) === path.resolve(record.repoRoot),
  );
  guard.commitGuard();
  const admittedRoot =
    storedSource?.originPath ??
    savedReceipt?.originPath ??
    (entry?.worktree?.id === record.id ? entry.worktree.canonicalWorkspaceDir : undefined) ??
    project?.repoRoot ??
    workspaceProject?.repoRoot ??
    record.repoRoot;
  if (!admittedRoot) {
    throw new WorktreeSourceCaptureRequiredError(
      "The legacy worktree has no retained source directory authority. Register its original repository as a project or restore its original session binding, then retry; existing files are preserved.",
    );
  }
  const filesystem = await captureWorkspaceFilesystemEvidence(admittedRoot);
  if (filesystem.canonical !== path.resolve(admittedRoot)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The managed source path was redirected. Restore its registered directory and retry; existing files are preserved.",
    );
  }
  const capturePath =
    savedReceipt?.capturePath ?? storedSource?.storagePath ?? filesystem.canonical;
  const captureFilesystem = await captureWorkspaceFilesystemEvidence(capturePath);
  if (captureFilesystem.canonical !== path.resolve(capturePath)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The managed source storage path was redirected. Restore its registered directory and retry; existing files are preserved.",
    );
  }
  const assertSourceCurrent = () => {
    guard.commitGuard();
    assertWorkspaceFilesystemEvidence(filesystem);
    assertWorkspaceFilesystemEvidence(captureFilesystem);
  };
  const workspaceBoundary = await fs
    .realpath(resolveAgentWorkspaceDir(params.cfg, agentId))
    .catch((error: unknown) => {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
      return undefined;
    });
  const admittedWorkspace =
    workspaceBoundary && isPathInside(workspaceBoundary, filesystem.canonical)
      ? workspaceBoundary
      : undefined;
  let checkoutPath = savedReceipt?.checkoutPath ?? record.path;
  if (!savedReceipt?.checkoutPath && record.snapshotRef?.startsWith(exactSnapshotPrefix)) {
    const temporaryRoot = await fs.mkdtemp(
      path.join(
        path.dirname(path.dirname(await capturedWorktreeSourcePath(params.env, randomUUID()))),
        ".inspect-",
      ),
    );
    try {
      const retained = await withWorktreeSourceRuntime(
        {
          env: params.env,
          cfg: params.cfg,
          agentId,
          sessionKey,
          source: captureFilesystem.canonical,
          admittedWorkspace,
          temporaryRoot,
          signal: guard.signal ?? new AbortController().signal,
          assertCurrent: assertSourceCurrent,
        },
        async (backend, source) => {
          const result = await backend.runShellCommand({
            script:
              'git -C "$1" -c core.hooksPath=/dev/null -c core.fsmonitor=false show "$2^2:manifest.json" | python3 -c \'import json,sys; value=json.load(sys.stdin); print(json.dumps({key:value[key] for key in ("retirementName", "sourceIdentity")}))\'',
            args: [source, record.snapshotRef!],
            signal: guard.signal,
          });
          return exactStateSnapshotSchema
            .pick({ retirementName: true, sourceIdentity: true })
            .parse(JSON.parse(result.stdout.toString("utf8")));
        },
      );
      const retainedPath = path.join(path.dirname(record.path), retained.retirementName);
      const retainedEvidence = await captureWorkspaceFilesystemEvidence(retainedPath);
      if (retainedEvidence.root[0]) {
        assertExactStateSourceIdentity(retainedPath, retained);
        checkoutPath = retainedPath;
      }
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  }
  const checkoutEvidence =
    record.removedAt === undefined || record.snapshotRef?.startsWith(exactSnapshotPrefix)
      ? await captureWorkspaceFilesystemEvidence(checkoutPath)
      : undefined;
  const checkout = checkoutEvidence?.root[0] ? checkoutEvidence : undefined;
  if (checkout && checkout.canonical !== path.resolve(checkoutPath)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The managed checkout path was redirected. Restore its registered directory and retry; existing files are preserved.",
    );
  }
  const assertCurrent = () => {
    assertSourceCurrent();
    if (checkout) {
      assertWorkspaceFilesystemEvidence(checkout);
    }
  };
  if (!storedSource) {
    await admitWritableWorktreeSourcePaths({
      env: params.env,
      paths: [filesystem.canonical, captureFilesystem.canonical],
      signal: guard.signal,
      commitGuard: assertCurrent,
      workerAuthority: guard.workerAuthority,
    });
  }
  const previousSource = savedReceipt?.previousSourceId
    ? await readWorktreeSource(params.env, savedReceipt.previousSourceId)
    : storedSource;
  if (previousSource?.exposedAt !== undefined) {
    await waitForWorktreeSourceAccesses({
      env: params.env,
      sourceIds: [previousSource.id],
      signal: guard.signal,
      commitGuard: assertCurrent,
    });
  }
  const projectId =
    storedSource?.projectId ??
    (entry?.worktree?.id === record.id ? entry.projectId : undefined) ??
    project?.id;
  const trustedTransport = await resolveWorktreeTransportAuthority({
    env: params.env,
    originPath: filesystem.canonical,
    projectId,
  });
  const originKey =
    storedSource?.originKey ??
    savedReceipt?.originKey ??
    (projectId ? `project:${projectId}` : `workspace:${filesystem.canonical}`);
  const originLease = `source-origin:${createHash("sha256").update(originKey).digest("hex")}`;
  return withWorktreeMutationLease(
    {
      env: params.env,
      id: originLease,
      signal: guard.signal,
      commitGuard: assertCurrent,
      workerAuthority: guard.workerAuthority,
    },
    async (origin) => {
      const receipt: Receipt = savedReceipt ?? {
        version: 1,
        migrationId: randomUUID(),
        sourceId: randomUUID(),
        sourceCreatedAt: Date.now(),
        originPath: filesystem.canonical,
        capturePath: captureFilesystem.canonical,
        ...(storedSource ? { previousSourceId: storedSource.id } : {}),
        originKey,
        phase: "capturing",
        originalGit: checkout ? (await readGitPointer(checkout.canonical)).toString("base64") : "",
        ...(checkout ? { checkoutPath: checkout.canonical } : {}),
        paused: [],
      };
      if (receipt.originPath !== filesystem.canonical || receipt.originKey !== originKey) {
        throw new Error(
          "The saved source migration belongs to another source. Restore its recorded directory before retrying; existing files are preserved.",
        );
      }
      let sourceRetained = Boolean(savedReceipt && saved?.source_id === receipt.sourceId);
      const persist = async () => {
        origin.commitGuard();
        await writeWorktreeSourceMigration(
          params.env,
          {
            migrationId: receipt.migrationId,
            worktreeId: record.id,
            ...(sourceRetained ? { sourceId: receipt.sourceId } : {}),
            receipt: JSON.stringify(receipt),
            now: Date.now(),
          },
          origin.workerAuthority,
        );
      };
      await persist();
      const migrate = async (assertRuntimeCurrent: () => void) => {
        const current = () => {
          origin.commitGuard();
          assertCurrent();
          assertRuntimeCurrent();
        };
        const quiescences: Awaited<ReturnType<typeof quiesceLocalWorkspace>>[] = [];
        try {
          for (const workspace of new Set([
            captureFilesystem.canonical,
            ...(checkout ? [checkout.canonical] : []),
          ])) {
            const retained =
              receipt.paused.find((item) => item.workspace === workspace)?.runtimes ?? [];
            quiescences.push(
              await quiesceLocalWorkspace({
                workspaceDir: workspace,
                env: params.env,
                reason: "restore",
                retained,
                assertCurrent: current,
                persist: async (runtimes) => {
                  receipt.paused = [
                    ...receipt.paused.filter((item) => item.workspace !== workspace),
                    { workspace, runtimes },
                  ];
                  await persist();
                },
              }),
            );
          }
          const rebound = async (source: ManagedWorktreeSource) => {
            if (checkout) {
              if (!receipt.gitdir) {
                throw new Error(
                  "Captured checkout metadata is incomplete; existing files are preserved.",
                );
              }
              const replacement = Buffer.from(`gitdir: ${receipt.gitdir}\n`);
              const previous = await readGitPointer(checkout.canonical);
              if (!previous.equals(replacement)) {
                if (!previous.equals(Buffer.from(receipt.originalGit, "base64"))) {
                  throw new Error(
                    "Checkout Git metadata changed during migration. Restore its recorded pointer before retrying; existing files are preserved.",
                  );
                }
                current();
                const temporary = path.join(checkout.canonical, `.openclaw-git-${randomUUID()}`);
                try {
                  await fs.writeFile(temporary, replacement, { flag: "wx", mode: 0o600 });
                  current();
                  await fs.rename(temporary, path.join(checkout.canonical, ".git"));
                } finally {
                  await fs.rm(temporary, { force: true });
                }
              }
            }
            current();
            await updateRegistryWorktree(
              params.env,
              record.id,
              { sourceId: source.id },
              { workerAuthority: origin.workerAuthority },
            );
            receipt.phase = "rebound";
            await persist();
            for (const quiescence of quiescences.toReversed()) {
              await quiescence.retire();
            }
            return { ...record, source };
          };
          const makeSource = (originUrl: string, destination: string): ManagedWorktreeSource => ({
            id: receipt.sourceId,
            originKey,
            originPath: filesystem.canonical,
            repoRoot: record.repoRoot,
            repoFingerprint: record.repoFingerprint,
            storagePath: destination,
            commonDir: path.join(destination, ".git"),
            originUrl,
            trustedTransport,
            capturedStashes: receipt.stashes,
            ownership: "captured",
            ...(projectId ? { projectId } : {}),
            createdAt: receipt.sourceCreatedAt,
          });
          const clearLocks = async () => {
            delete receipt.locks;
            await persist();
          };
          let source = await readWorktreeSource(params.env, receipt.sourceId);
          sourceRetained = Boolean(source);
          const retainedRoot = await capturedWorktreeSourcePath(params.env, receipt.sourceId);
          if (
            !source &&
            receipt.originUrl !== undefined &&
            (!checkout || receipt.gitdir) &&
            (await isCapturedWorktreeSource(params.env, retainedRoot).catch((error: unknown) => {
              if (hasErrnoCode(error, "ENOENT")) {
                return false;
              }
              throw error;
            }))
          ) {
            source = makeSource(receipt.originUrl, retainedRoot);
            await writeWorktreeSource(params.env, source, origin.workerAuthority);
            sourceRetained = true;
            receipt.phase = "ready";
            await persist();
          }
          if (source && receipt.phase !== "capturing") {
            const finishRecovery = () =>
              withOwnedWorktreeSource(
                { env: params.env, source: source!, signal: origin.signal, commitGuard: current },
                ({ source: owned }) => rebound(owned),
              );
            if (!checkout) {
              return finishRecovery();
            }
            const replacement = receipt.gitdir && Buffer.from(`gitdir: ${receipt.gitdir}\n`);
            const alreadyRebound =
              replacement && (await readGitPointer(checkout.canonical)).equals(replacement);
            if (alreadyRebound && !receipt.locks) {
              return finishRecovery();
            }
            const temporaryRoot = await fs.mkdtemp(
              path.join(path.dirname(retainedRoot), ".recover-"),
            );
            try {
              const recovered = await withWorktreeSourceRuntime(
                {
                  env: params.env,
                  cfg: params.cfg,
                  agentId,
                  sessionKey,
                  source: captureFilesystem.canonical,
                  admittedWorkspace,
                  checkout: checkout.canonical,
                  writableSource: true,
                  temporaryRoot,
                  signal: origin.signal ?? new AbortController().signal,
                  assertCurrent: current,
                },
                (backend, _source, guestCheckout) =>
                  withCapturedWorktreeLocks(
                    {
                      backend,
                      checkout: guestCheckout!,
                      retained: receipt.locks,
                      persist: async (locks) => {
                        receipt.locks = locks;
                        await persist();
                      },
                      released: clearLocks,
                      signal: origin.signal ?? new AbortController().signal,
                      assertCurrent: current,
                    },
                    async (lockToken) => {
                      if (!alreadyRebound) {
                        const incoming = await inspectWorktreeSource({
                          backend,
                          workspace: guestCheckout!,
                          captureCheckout: true,
                          lockToken,
                          signal: origin.signal ?? new AbortController().signal,
                          assertCurrent: current,
                        });
                        if (
                          JSON.stringify(incoming.checkout) !== JSON.stringify(receipt.checkout) ||
                          JSON.stringify(incoming.stashes) !== JSON.stringify(receipt.stashes)
                        ) {
                          receipt.phase = "capturing";
                          delete receipt.checkout;
                          delete receipt.stashes;
                          await persist();
                          return undefined;
                        }
                      }
                      return finishRecovery();
                    },
                  ),
              );
              if (recovered) {
                return recovered;
              }
            } finally {
              await fs.rm(temporaryRoot, { recursive: true, force: true });
            }
          }
          source = await findCapturedWorktreeSource(params.env, originKey);
          if (
            source &&
            (source.repoRoot !== record.repoRoot ||
              source.repoFingerprint !== record.repoFingerprint)
          ) {
            source = undefined;
          }
          const destination =
            source?.storagePath ?? (await capturedWorktreeSourcePath(params.env, receipt.sourceId));
          if (source) {
            receipt.sourceId = source.id;
            receipt.sourceCreatedAt = source.createdAt;
            sourceRetained = true;
            await persist();
          }
          const metadataName = `migration-${createHash("sha256").update(record.id).digest("hex").slice(0, 24)}`;
          const finish = async (target: ManagedWorktreeSource | undefined) => {
            const id = target ? randomUUID() : receipt.sourceId;
            const captured = await captureOwnedWorktreeSource({
              env: params.env,
              cfg: params.cfg,
              agentId,
              sessionKey,
              id,
              trustedTransport: target ? undefined : trustedTransport,
              source: captureFilesystem.canonical,
              admittedWorkspace,
              checkout: checkout?.canonical,
              baseRef: checkout ? "HEAD" : (record.snapshotRef ?? `refs/heads/${record.branch}`),
              ...(!checkout && !record.snapshotRef ? { fallbackBaseRef: record.baseRef } : {}),
              signal: origin.signal ?? new AbortController().signal,
              assertCurrent: current,
              ...(checkout
                ? {
                    captureLocks: {
                      retained: receipt.locks,
                      persist: async (locks: { token: string; paths: string[] }) => {
                        receipt.locks = locks;
                        await persist();
                      },
                      released: clearLocks,
                    },
                  }
                : {}),
              prepare: async (root, incoming, index, packPath) => {
                if (
                  checkout &&
                  (!incoming.checkout ||
                    !index ||
                    (incoming.checkout.branch !== null &&
                      incoming.checkout.branch !== `refs/heads/${record.branch}`))
                ) {
                  throw new Error(
                    "Return the checkout to its recorded managed branch or detach HEAD, then retry; existing files are preserved.",
                  );
                }
                if (target) {
                  const history = await readWorktreeSourceStashHistory(params.env, originKey);
                  const capturedHistories = [
                    ...(history?.captures ?? []).flatMap(({ captured_stashes_json }) =>
                      captured_stashes_json
                        ? [capturedWorktreeStashesSchema.parse(JSON.parse(captured_stashes_json))]
                        : [],
                    ),
                    ...(history?.migrations ?? []).map(
                      ({ receipt_json }) =>
                        receiptSchema.parse(JSON.parse(receipt_json)).stashes ?? [],
                    ),
                  ];
                  const previouslyImported = new Map<string, number>();
                  for (const entries of capturedHistories) {
                    const counts = new Map<string, number>();
                    for (const { object, message } of entries) {
                      const key = `${object}\0${message}`;
                      counts.set(key, (counts.get(key) ?? 0) + 1);
                    }
                    for (const [key, count] of counts) {
                      previouslyImported.set(
                        key,
                        Math.max(previouslyImported.get(key) ?? 0, count),
                      );
                    }
                  }
                  const stashes = incoming.stashes.filter(({ object, message }) => {
                    const key = `${object}\0${message}`;
                    const count = previouslyImported.get(key) ?? 0;
                    if (!count) {
                      return true;
                    }
                    previouslyImported.set(key, count - 1);
                    return false;
                  });
                  const retainedExclude = await fs
                    .readFile(path.join(target.commonDir, "info", "exclude"))
                    .catch((error: unknown) => {
                      if (!hasErrnoCode(error, "ENOENT")) {
                        throw error;
                      }
                      return Buffer.alloc(0);
                    });
                  if (!retainedExclude.equals(Buffer.from(incoming.exclude, "base64"))) {
                    throw new Error(
                      "The source and retained checkout have different local Git ignore rules. Reconcile their info/exclude files and retry; existing files are preserved.",
                    );
                  }
                  await importWorktreeSource({
                    root: target.storagePath,
                    packPath,
                    source: { ...incoming, stashes },
                    signal: origin.signal,
                    assertCurrent: current,
                    merge: {
                      refs: incoming.refs
                        .filter(
                          ({ name }) =>
                            !name.startsWith("refs/remotes/") &&
                            ((!name.startsWith("refs/heads/openclaw/") &&
                              !name.startsWith("refs/openclaw/")) ||
                              name === `refs/heads/${record.branch}` ||
                              name === record.snapshotRef ||
                              name.startsWith(`refs/openclaw/snapshots/${record.id}/`) ||
                              name.startsWith(`refs/openclaw/removals/${record.id}/`) ||
                              name === `refs/openclaw/restores/exact-v1/${record.id}`),
                        )
                        .map(({ name }) => name),
                    },
                  });
                  if (!checkout) {
                    receipt.restoreTransport = {
                      pushDestinations: incoming.pushDestinations,
                      pushFallback: incoming.pushFallback,
                      transport: incoming.transport.filter(([key]) =>
                        key.startsWith(`branch.${record.branch}.`),
                      ),
                    };
                  }
                  if (incoming.checkout?.branch) {
                    const env = capturedSourceGitEnvironment(target.storagePath);
                    const options = {
                      baseEnv: env,
                      env,
                      signal: origin.signal,
                      beforeRun: current,
                    };
                    const retained = await requireGit(
                      target.storagePath,
                      ["rev-parse", "--verify", `${incoming.checkout.branch}^{commit}`],
                      options,
                    );
                    if (retained !== incoming.checkout.head) {
                      const ancestor = await runGit(
                        target.storagePath,
                        ["merge-base", "--is-ancestor", retained, incoming.checkout.head],
                        options,
                      );
                      if (ancestor.code === 1) {
                        throw new Error(
                          "The retained source branch has advanced. Reconcile the original and retained branches before retrying; existing files and commits are preserved.",
                        );
                      }
                      if (ancestor.code !== 0) {
                        throw commandError("git merge-base retained branch", ancestor);
                      }
                      await requireGit(
                        target.storagePath,
                        [
                          "update-ref",
                          "--no-deref",
                          incoming.checkout.branch,
                          incoming.checkout.head,
                          retained,
                        ],
                        options,
                      );
                    }
                  }
                }
                if (checkout && incoming.checkout && index) {
                  const localGitdir = path.join(
                    target?.commonDir ?? path.join(root, ".git"),
                    "worktrees",
                    metadataName,
                  );
                  await fs.mkdir(localGitdir, { recursive: true, mode: 0o700 });
                  current();
                  await fs.writeFile(path.join(localGitdir, "commondir"), "../..\n", {
                    mode: 0o600,
                  });
                  await fs.writeFile(
                    path.join(localGitdir, "gitdir"),
                    `${path.join(checkout.canonical, ".git")}\n`,
                    { mode: 0o600 },
                  );
                  await fs.writeFile(
                    path.join(localGitdir, "HEAD"),
                    incoming.checkout.branch
                      ? `ref: ${incoming.checkout.branch}\n`
                      : `${incoming.checkout.head}\n`,
                    { mode: 0o600 },
                  );
                  await fs.writeFile(path.join(localGitdir, "index"), index, { mode: 0o600 });
                  const settingsRoot = target?.storagePath ?? root;
                  const publishedGitdir = path.join(
                    target?.commonDir ?? path.join(destination, ".git"),
                    "worktrees",
                    metadataName,
                  );
                  await configureMigratedCheckoutSettings({
                    root: settingsRoot,
                    gitdir: localGitdir,
                    publishedGitdir,
                    settings: incoming,
                    signal: origin.signal,
                    assertCurrent: current,
                  });
                  if (target) {
                    await configureCapturedWorktreeTransport({
                      root: settingsRoot,
                      source: {
                        pushDestinations: incoming.pushDestinations,
                        pushFallback: incoming.pushFallback,
                        transport: incoming.transport.filter(([key]) =>
                          key.startsWith(`branch.${record.branch}.`),
                        ),
                      },
                      trusted: [],
                      capturedFrom: checkout.canonical,
                      worktree: { originPath: checkout.canonical, gitdir: localGitdir },
                      signal: origin.signal,
                      assertCurrent: current,
                    });
                  } else {
                    await configureCapturedWorktreeScopedTransport({
                      root: settingsRoot,
                      worktree: { originPath: checkout.canonical, gitdir: localGitdir },
                      trusted: trustedTransport,
                      signal: origin.signal,
                      assertCurrent: current,
                    });
                  }
                  receipt.gitdir = publishedGitdir;
                  receipt.checkout = incoming.checkout;
                }
                if (!checkout) {
                  receipt.restoreSettings = {
                    checkoutSettings: incoming.checkoutSettings.filter(
                      ([, scope]) => scope === "local",
                    ),
                    excludesFiles: incoming.excludesFiles.filter(([, scope]) => scope === "local"),
                  };
                }
                receipt.stashes = incoming.stashes;
                receipt.originUrl = incoming.originUrl;
                await persist();
              },
              published: async (_root, incoming) => {
                const owned = target ?? makeSource(incoming.originUrl, destination);
                if (!target) {
                  await writeWorktreeSource(params.env, owned, origin.workerAuthority);
                  sourceRetained = true;
                }
                receipt.phase = "ready";
                await persist();
                await rebound(owned);
              },
            });
            if (target) {
              await fs.rm(path.dirname(captured.root), { recursive: true });
            }
            return {
              ...record,
              source: target ?? (await readWorktreeSource(params.env, receipt.sourceId))!,
            };
          };
          return source
            ? withOwnedWorktreeSource(
                { env: params.env, source, signal: origin.signal, commitGuard: current },
                ({ source: owned }) => finish(owned),
              )
            : finish(undefined);
        } finally {
          for (const quiescence of quiescences.toReversed()) {
            await quiescence.resume();
          }
        }
      };
      return withSandboxWorkspaceMigration(
        captureFilesystem.canonical,
        (sourceCurrent) =>
          !checkout || checkout.canonical === captureFilesystem.canonical
            ? migrate(sourceCurrent)
            : withSandboxWorkspaceMigration(
                checkout.canonical,
                (checkoutCurrent) =>
                  migrate(() => {
                    sourceCurrent();
                    checkoutCurrent();
                  }),
                context,
              ),
        context,
      );
    },
  );
}

export async function migrateManagedWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
  record: ManagedWorktreeRecord;
  signal?: AbortSignal;
  commitGuard?: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<ManagedWorktreeRecord> {
  if (params.workerAuthority?.leaseSet?.mutationWorktreeIds?.includes(params.record.id)) {
    return migrateSource(params, {
      signal: params.signal,
      commitGuard: () => {
        params.signal?.throwIfAborted();
        params.commitGuard?.();
        params.workerAuthority?.assertCurrent?.();
      },
      workerAuthority: { ...params.workerAuthority, leaseSet: params.workerAuthority.leaseSet },
    });
  }
  return withWorktreeMutationLease({ ...params, id: params.record.id }, (guard) =>
    migrateSource(params, guard),
  );
}
