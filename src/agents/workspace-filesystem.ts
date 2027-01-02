import { getFsSafeNativeConfig, type FsSafeNativeMode } from "@openclaw/fs-safe/config";
import { hasErrnoCode } from "../infra/errno.js";
import { runFsSafeFilesystemTask } from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { createWorkerMutationAuthority } from "../infra/worker-mutation-authority.js";
import { decodeNativeWorkerFailure } from "../infra/worker-native-error.js";
import { SandboxStateOwnerRequiredError } from "./sandbox/state-owner-path.js";
import { createWorkspaceFileMutationGuard } from "./workspace-file-mutation-guard.js";
import type {
  LegacyWorkspaceResetResult,
  WorkspaceFilesystemMutation,
  WorkspaceFilesystemOperation,
  WorkspaceFilesystemReply,
  WorkspaceLegacyResetOperation,
} from "./workspace-filesystem.types.js";
import {
  captureWorkspaceFilesystemEvidence,
  installWorkspaceFilesystemEvidence,
} from "./workspace-state-guard.js";
import { WorkspaceAliasRepointedError } from "./workspace-state-identity.js";
import type { WorkspaceStateGuard } from "./workspace-state-store.worker-contract.js";

type WorkspaceMutationGuard = WorkspaceStateGuard & { onPublished?: (object: string) => void };

export function runWorkspaceFilesystemOperation(
  operation: WorkspaceLegacyResetOperation,
  guard?: WorkspaceStateGuard,
  nativeMode?: FsSafeNativeMode,
): Promise<LegacyWorkspaceResetResult>;
export function runWorkspaceFilesystemOperation<T extends WorkspaceFilesystemMutation>(
  operation: T,
  guard?: WorkspaceMutationGuard,
  nativeMode?: FsSafeNativeMode,
  signal?: AbortSignal,
): Promise<T extends { kind: "stage-input" } ? string : boolean>;
export async function runWorkspaceFilesystemOperation(
  operation: WorkspaceFilesystemOperation,
  guard?: WorkspaceMutationGuard,
  nativeMode = getFsSafeNativeConfig().mode,
  signal?: AbortSignal,
): Promise<boolean | string | LegacyWorkspaceResetResult> {
  const legacyReset = operation.kind === "legacy-reset";
  const toolFile = operation.kind === "tool-file";
  const filesystem = legacyReset
    ? []
    : guard?.filesystem?.length
      ? [...guard.filesystem]
      : [await captureWorkspaceFilesystemEvidence(operation.dir)];
  if (!legacyReset && !toolFile) {
    guard?.assertHost?.();
    guard?.beforeLegacyApply?.();
  }
  const assertCurrent = createWorkspaceFileMutationGuard({
    ...guard,
    beforeLegacyApply: undefined,
  })!;
  if (!legacyReset && !toolFile) {
    assertCurrent();
  }
  const authority = createWorkerMutationAuthority(assertCurrent, signal);
  let reply: WorkspaceFilesystemReply;
  try {
    reply = await runFsSafeFilesystemTask(
      {
        type: "workspace",
        nativeMode,
        operation,
        filesystem,
        stateOwnerPath: guard?.stateOwnerPath,
        decision: authority.buffer,
      },
      {
        onNotification: authority.onNotification,
        signal: operation.kind === "stage-input" ? signal : undefined,
      },
    );
    if (reply.type !== "workspace-legacy-reset" && reply.published) {
      guard?.onPublished?.(reply.published);
    }
    if (!legacyReset) {
      authority.throwIfRefused();
      if (!toolFile) {
        assertCurrent();
      }
    }
  } catch (error) {
    if (!legacyReset) {
      authority.throwIfRefused();
    }
    throw error;
  } finally {
    authority.dispose();
  }
  if (reply.type === "workspace-legacy-reset") {
    let refusal: { error: unknown } | undefined;
    try {
      authority.throwIfRefused();
    } catch (error) {
      refusal = { error };
    }
    return {
      removedPaths: reply.removedPaths,
      warnings: reply.warnings.map(
        (warning) =>
          `Could not ${warning.action} retired workspace state at ${warning.sourcePath}: ${
            warning.authorityRefused && refusal ? String(refusal.error) : warning.error
          }`,
      ),
    };
  }
  if (reply.type === "workspace-failed") {
    if (reply.alias) {
      throw new WorkspaceAliasRepointedError(reply.alias);
    }
    const error = decodeNativeWorkerFailure(reply.error);
    if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
      throw new SandboxStateOwnerRequiredError(error instanceof Error ? error.cause : undefined);
    }
    throw reply.fsCode && error instanceof Error
      ? new FsSafeError(reply.fsCode, error.message, { cause: error.cause, details: reply.details })
      : error;
  }
  installWorkspaceFilesystemEvidence(filesystem, reply.filesystem);
  return reply.stagedPath ?? reply.created;
}
