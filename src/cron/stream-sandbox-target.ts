import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  decodeQueuedOperatorRecoverySource,
  type QueuedOperatorRecoverySource,
} from "../gateway/operator-run-recovery-source.codec.js";

/** Creator-owned logical target; physical process custody belongs to the sandbox registry. */
export type CronStreamSandboxTarget = {
  version: 1;
  backendId: "docker";
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  workspaceAccess: "none" | "ro" | "rw";
  containerWorkdir: string;
  workspaceSource?: "managed-worktree";
  configLabel: string;
  operatorSource: QueuedOperatorRecoverySource;
};

const TARGET_FIELDS = new Set([
  "version",
  "backendId",
  "agentId",
  "sessionKey",
  "sessionId",
  "lifecycleRevision",
  "scopeKey",
  "workspaceDir",
  "agentWorkspaceDir",
  "workspaceAccess",
  "containerWorkdir",
  "workspaceSource",
  "configLabel",
  "operatorSource",
  // Legacy targets retain their location, but profile attribution cannot authorize recovery.
  "operator",
]);

function isTargetString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

/** Invalid or incomplete authority is never normalized into an unrestricted target. */
export function parseCronStreamSandboxTarget(value: unknown): CronStreamSandboxTarget | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !TARGET_FIELDS.has(key)) ||
    value.version !== 1 ||
    value.backendId !== "docker" ||
    !isTargetString(value.agentId) ||
    !isTargetString(value.sessionKey) ||
    !isTargetString(value.sessionId) ||
    (value.lifecycleRevision !== undefined && !isTargetString(value.lifecycleRevision)) ||
    !isTargetString(value.scopeKey) ||
    !isTargetString(value.workspaceDir) ||
    !isTargetString(value.agentWorkspaceDir) ||
    (value.workspaceAccess !== "none" &&
      value.workspaceAccess !== "ro" &&
      value.workspaceAccess !== "rw") ||
    !isTargetString(value.containerWorkdir) ||
    (value.workspaceSource !== undefined && value.workspaceSource !== "managed-worktree") ||
    !isTargetString(value.configLabel)
  ) {
    return undefined;
  }
  let operatorSource: QueuedOperatorRecoverySource;
  try {
    operatorSource = decodeQueuedOperatorRecoverySource(
      value.operatorSource === undefined
        ? { kind: "unavailable", reason: "no-source" }
        : value.operatorSource,
    );
  } catch {
    return undefined;
  }

  return {
    version: 1,
    backendId: "docker",
    agentId: value.agentId,
    sessionKey: value.sessionKey,
    sessionId: value.sessionId,
    ...(value.lifecycleRevision !== undefined
      ? { lifecycleRevision: value.lifecycleRevision }
      : {}),
    scopeKey: value.scopeKey,
    workspaceDir: value.workspaceDir,
    agentWorkspaceDir: value.agentWorkspaceDir,
    workspaceAccess: value.workspaceAccess,
    containerWorkdir: value.containerWorkdir,
    ...(value.workspaceSource !== undefined ? { workspaceSource: value.workspaceSource } : {}),
    configLabel: value.configLabel,
    operatorSource,
  };
}
