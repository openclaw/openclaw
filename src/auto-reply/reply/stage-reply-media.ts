import { resolveSessionPermissionCoreToolPolicy } from "../../agents/session-permission-exec-mode.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { RuntimeMsgContext, TemplateContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { stageSandboxMedia } from "./stage-sandbox-media.js";

export async function stageReplyMedia(params: {
  run: Pick<InternalGetReplyOptions, "operatorAuthority" | "admittedSessionSettings"> | undefined;
  sourceInput?: SessionControllerInput;
  directReplySettled?: Promise<void>;
  ctx: RuntimeMsgContext;
  sessionCtx: TemplateContext;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  sessionEntry?: SessionEntry;
  skillFilter?: string[];
  skillOverrides?: Record<string, boolean>;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  awaitSessionDiffBaseline?: () => Promise<void>;
}) {
  const { sessionEntry, workspaceDir, cfg, agentId } = params;
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    params.assertCurrent?.();
  };
  assertCurrent();
  if (sessionEntry?.deviceFolder) {
    return { staged: new Map<number, string>() };
  }
  const stagingWorkspaceDir =
    resolveIngressWorkspaceOverrideForSessionRun({
      spawnedBy: sessionEntry?.spawnedBy,
      workspaceDir: sessionEntry?.spawnedWorkspaceDir,
      cwd: sessionEntry?.spawnedCwd,
    }) ?? workspaceDir;
  const selectedSkills =
    sessionEntry?.skillLibrarySelections ?? sessionEntry?.skillsSnapshot?.librarySelections;
  const skillsSnapshot = selectedSkills?.length
    ? (
        await (
          await import("../../skills/runtime/session-snapshot.js")
        ).resolveReusableWorkspaceSkillSnapshot({
          workspaceDir,
          config: cfg,
          agentId,
          executionWorkspaceDir: sessionEntry?.worktree?.canonicalWorkspaceDir ?? workspaceDir,
          existingSnapshot: sessionEntry?.skillsSnapshot,
          librarySelections: selectedSkills,
          skillFilter: params.skillFilter,
          skillOverrides: params.skillOverrides,
          assertCurrent,
        })
      ).snapshot
    : undefined;
  assertCurrent();
  const mode = (params.run?.admittedSessionSettings ?? sessionEntry)?.permissionMode;
  const input = params.sourceInput;
  const waitForTurn = () =>
    input?.consumingTurnSettlement ?? input?.claim?.operation?.ownerSettlement;
  const result = await stageSandboxMedia({
    turnSettled:
      input?.settlement.promise.then(waitForTurn, waitForTurn) ?? params.directReplySettled,
    ctx: params.ctx,
    sessionCtx: params.sessionCtx,
    cfg,
    agentId,
    sessionKey: params.sessionKey,
    workspaceDir: stagingWorkspaceDir,
    requireWorkspaceOnly:
      params.run?.operatorAuthority?.participationCeiling !== undefined ||
      (mode !== undefined && resolveSessionPermissionCoreToolPolicy({ mode }).workspaceOnly),
    skillsSnapshot,
    abortSignal: params.abortSignal,
    assertCurrent,
    awaitSessionDiffBaseline: params.awaitSessionDiffBaseline,
  });
  assertCurrent();
  return result;
}
