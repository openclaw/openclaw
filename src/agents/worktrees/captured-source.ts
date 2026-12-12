import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { withWorktreeMutationLease } from "./allocation.js";
import { worktreePathExists } from "./git.js";
import {
  exportWorktreeSource,
  importWorktreeSource,
  prepareWorktreeExportClone,
  validateCapturedWorktreeIndex,
  withCapturedWorktreeLocks,
  type CapturedWorktreeSource,
} from "./source-capture.js";
import { withWorktreeSourceRuntime } from "./source-runtime.js";
import { configureCapturedWorktreeTransport } from "./source-transport.js";
import type { WorktreeSourceTransport } from "./types.js";

function sourceParent(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "worktree-sources", "captured");
}

export async function capturedWorktreeSourcePath(
  env: NodeJS.ProcessEnv,
  id: string,
): Promise<string> {
  if (!/^[a-f0-9-]{36}$/u.test(id)) {
    throw new Error("Invalid captured worktree source identity");
  }
  await fs.mkdir(sourceParent(env), { recursive: true, mode: 0o700 });
  return path.join(await fs.realpath(sourceParent(env)), id, "workspace");
}

export async function isCapturedWorktreeSource(
  env: NodeJS.ProcessEnv,
  repoRoot: string,
): Promise<boolean> {
  const expected = path.resolve(repoRoot);
  const parent = await fs.realpath(sourceParent(env)).catch((error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return sourceParent(env);
  });
  const relative = path.relative(parent, expected).split(path.sep);
  if (
    relative.length !== 2 ||
    !/^[a-f0-9-]{36}$/u.test(relative[0] ?? "") ||
    relative[1] !== "workspace"
  ) {
    return false;
  }
  for (const directory of [parent, path.dirname(expected), expected, path.join(expected, ".git")]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      throw new Error("Captured worktree source is unavailable; restore its original metadata.");
    }
  }
  return (await fs.realpath(expected)) === expected;
}

export async function captureOwnedWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  id: string;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  source: string;
  admittedWorkspace?: string;
  checkout?: string;
  baseRef?: string;
  fallbackBaseRef?: string;
  checkoutCommit?: string;
  refreshDefault?: boolean;
  trustedTransport?: WorktreeSourceTransport;
  signal: AbortSignal;
  assertCurrent: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  prepare?: (
    root: string,
    source: CapturedWorktreeSource,
    index: Buffer | undefined,
    packPath: string,
  ) => Promise<void>;
  captureLocks?: {
    retained?: { token: string; paths: string[] };
    persist: (locks: { token: string; paths: string[] }) => Promise<void>;
    released?: () => Promise<void>;
  };
  published?: (root: string, source: CapturedWorktreeSource) => Promise<void>;
}): Promise<{ root: string; source: CapturedWorktreeSource }> {
  return withWorktreeMutationLease(
    {
      env: params.env,
      id: `captured-source:${params.id}`,
      signal: params.signal,
      commitGuard: params.assertCurrent,
    },
    (guard) =>
      captureSource({
        ...params,
        signal: guard.signal ?? params.signal,
        assertCurrent: guard.commitGuard,
      }),
  );
}

async function captureSource(params: Parameters<typeof captureOwnedWorktreeSource>[0]) {
  const root = await capturedWorktreeSourcePath(params.env, params.id);
  params.assertCurrent();
  await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  if ((await fs.realpath(path.dirname(root))) !== path.dirname(root)) {
    throw new Error("Captured worktree source parent changed.");
  }
  if (await worktreePathExists(root)) {
    throw new Error("Captured worktree source is already retained; finish its recovery first.");
  }
  const temporary = await fs.mkdtemp(path.join(path.dirname(root), ".capture-"));
  try {
    const workspace = path.join(temporary, "workspace");
    await fs.mkdir(workspace, { mode: 0o700 });
    const packPath = path.join(temporary, "source.pack");
    const indexPath = params.checkout ? path.join(temporary, "source.index") : undefined;
    return await withWorktreeSourceRuntime(
      {
        ...params,
        temporaryRoot: temporary,
        writableSource: Boolean(params.captureLocks),
        writableCheckout: Boolean(params.captureLocks),
      },
      async (backend, sourcePath, checkout) => {
        const exportRoot = checkout ?? "/openclaw-export/repository";
        if (!checkout) {
          await prepareWorktreeExportClone({
            backend,
            source: sourcePath,
            destination: exportRoot,
            checkoutCommit: params.checkoutCommit,
            signal: params.signal,
            assertCurrent: params.assertCurrent,
          });
        }
        const finish = async (lockToken?: string) => {
          const source = await exportWorktreeSource({
            backend,
            workspace: exportRoot,
            baseRef: params.baseRef,
            fallbackBaseRef: params.fallbackBaseRef,
            checkoutCommit: params.checkoutCommit,
            packPath,
            indexPath,
            refreshDefault: params.refreshDefault ?? !checkout,
            lockToken,
            signal: params.signal,
            assertCurrent: params.assertCurrent,
          });
          await importWorktreeSource({
            root: workspace,
            publishedRoot: root,
            packPath,
            source,
            signal: params.signal,
            assertCurrent: params.assertCurrent,
          });
          if (params.trustedTransport !== undefined) {
            await configureCapturedWorktreeTransport({
              root: workspace,
              source,
              trusted: params.trustedTransport,
              capturedFrom: params.checkout ?? params.source,
              worktree: { originPath: params.source },
              signal: params.signal,
              assertCurrent: params.assertCurrent,
            });
          }
          const index = indexPath
            ? await validateCapturedWorktreeIndex({
                root: workspace,
                indexPath,
                source,
                signal: params.signal,
                assertCurrent: params.assertCurrent,
              })
            : undefined;
          await params.prepare?.(workspace, source, index, packPath);
          params.assertCurrent();
          await fs.rename(workspace, root);
          await params.published?.(root, source);
          return { root, source };
        };
        return params.captureLocks && checkout
          ? withCapturedWorktreeLocks(
              {
                ...params.captureLocks,
                backend,
                checkout,
                signal: params.signal,
                assertCurrent: params.assertCurrent,
              },
              finish,
            )
          : finish();
      },
    );
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
