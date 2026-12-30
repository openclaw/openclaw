import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { acquireSessionActorStorage } from "../../../config/sessions/session-actor-storage-acquisition.js";
import {
  runWithSessionActorStorage,
  type SessionActorStorageBinding,
} from "../../../config/sessions/session-actor-storage-binding.js";
import {
  buildSessionCreationStamp,
  inheritSessionGitContributorProfileIds,
} from "../../../config/sessions/session-entry-provenance.js";
import {
  sessionEntryCommitGuardOptions,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import {
  preparePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import type { InternalSessionEntry, SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { buildDashboardSessionTitleSource } from "../../../gateway/dashboard-session-title.js";
import { deriveTaskSessionTitle } from "../../../gateway/derive-goal-session-title.js";
import type { FreshChildSession } from "../../../gateway/in-process-session-run.js";
import { captureOrdinaryOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import type { ProjectRequester } from "../../../gateway/project-access.js";
import {
  normalizeTrustedGroupMetadata,
  resolveAgentSessionGroup,
  type TrustedGroupMetadata,
} from "../../../gateway/server-methods/agent-subagent-registration.js";
import type { PreparedGatewaySessionLifecycle } from "../../../gateway/session-create-service.types.js";
import { isSessionVisibilityAllowed } from "../../../gateway/session-sharing-policy.js";
import type { GatewaySessionStoreTargetWithStore } from "../../../gateway/session-utils-store.types.js";
import {
  prepareSessionWorktreeCreation,
  resolveSessionProjectRoot,
} from "../../../gateway/session-worktree-preparation.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../../sessions/session-controller.target.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.js";
import { resolveUserPath } from "../../../utils.js";
import {
  normalizeSessionDeliveryState,
  type DeliveryContext,
} from "../../../utils/delivery-context.shared.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { isDefaultAgentRuntimeId } from "../../agent-runtime-id.js";
import { captureDelegatedToolPolicyAssertion } from "../../delegated-tool-policy.js";
import { getSessionToolUsageRanking } from "../../embedded-agent-runner/session-prompt-state.js";
import { inheritedToolAllowPatch, inheritedToolDenyPatch } from "../../inherited-tool-deny.js";
import { resolvePersistedSessionRuntimeId } from "../../session-runtime-compat.js";
import { readSessionToolUsageRankingSnapshot } from "../../session-tool-usage-snapshot.js";
import type { resolveSpawnAdmission } from "../../spawn-plan.js";
import type { PreparedSessionPermissionPolicy } from "../../tool-fs-policy.types.js";
import { readToolUsageRankingSnapshot } from "../../tool-usage-ranking.js";
import { captureSpawnParentLineage } from "./spawn-parent-lineage.js";
import { withSubagentSessionSource } from "./subagent-session-source.js";
import {
  isSpawnSubagentAdmissionCancelledError,
  type SpawnSubagentAdmissionAuthority,
  type SpawnSubagentParams,
} from "./subagent-spawn-contract.js";
import type { resolveSubagentModelAndThinkingPlan } from "./subagent-spawn-plan.js";
import {
  emitSessionLifecycleEvent,
  getRuntimeConfig,
  upsertSessionEntryCore,
} from "./subagent-spawn.runtime.js";

type InitialSubagentSession = {
  status: "ok";
  storePath: string;
  controllerTarget: SessionTarget;
  entry?: SessionEntry;
  freshChild?: FreshChildSession;
};

export async function createInitialSubagentSession(input: {
  cfg: OpenClawConfig;
  projectRequester: ProjectRequester;
  requesterAgentId: string;
  targetAgentId: string;
  childSessionKey: string;
  label?: string;
  task?: string;
  incognito: boolean;
  requesterInternalKey: string;
  parentTarget: GatewaySessionStoreTargetWithStore;
  senderIsOwner?: boolean;
  gitContributorProfileId?: string;
  expectedParentSessionId?: string;
  assertActive?: SessionSourceAssertion;
  signal?: AbortSignal;
  onCreated?: (session: InitialSubagentSession) => void;
  creationPolicy: Pick<Parameters<typeof buildSessionCreationStamp>[0], "actor" | "sandbox">;
  completionOwnerSessionKey: string;
  spawnedWorkspaceDir?: string;
  spawnedCwd?: string;
  worktree?: Pick<SpawnSubagentParams, "projectId" | "worktreeName" | "worktreeBaseRef" | "task">;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  admissionPatch?: Extract<
    ReturnType<typeof resolveSpawnAdmission>,
    { ok: true }
  >["childSessionPatch"];
  inheritedToolAllowlist?: string[];
  inheritedToolDenylist?: string[];
  inheritedToolPolicySource?: SessionEntry["inheritedToolPolicySource"];
  inheritedToolPolicyScope?: SessionEntry["inheritedToolPolicyScope"];
  operatorAuthority?: AdmittedRunOperatorAuthority;
  delegatedToolPolicy?: SessionEntry["delegatedToolPolicy"];
  modelPatch: Partial<
    Extract<
      Awaited<ReturnType<typeof resolveSubagentModelAndThinkingPlan>>,
      { status: "ok" }
    >["initialSessionPatch"]
  >;
  continuationPatch?: Partial<SessionEntry>;
  swarmGroupId?: string;
  collect: boolean;
  blind?: boolean;
  outputSchema?: Record<string, unknown>;
  continuationDelegateAdmission?: SpawnSubagentAdmissionAuthority;
  firstAdmission?: { delivery?: DeliveryContext; group: TrustedGroupMetadata };
}): Promise<InitialSubagentSession | { status: "error"; error: string }> {
  const params = {
    ...input,
    assertActive: composeSessionSourceAssertion([
      input.assertActive,
      captureDelegatedToolPolicyAssertion(input.cfg, input.delegatedToolPolicy),
    ]),
  };
  const { subagentRole, ...admissionPatch } = params.admissionPatch ?? {};
  const initialChildSessionPatch: Partial<InternalSessionEntry> = {
    ...admissionPatch,
    ...(subagentRole ? { subagentRole } : {}),
    blindPrompt: params.blind ? true : undefined,
    inheritedToolPolicyVersion: 1,
    ...(params.delegatedToolPolicy ? { delegatedToolPolicy: params.delegatedToolPolicy } : {}),
    ...(params.inheritedToolPolicySource
      ? { inheritedToolPolicySource: params.inheritedToolPolicySource }
      : params.inheritedToolPolicyScope
        ? { inheritedToolPolicyScope: params.inheritedToolPolicyScope }
        : {}),
    ...inheritedToolAllowPatch(params.inheritedToolAllowlist),
    ...inheritedToolDenyPatch(params.inheritedToolDenylist),
    ...params.modelPatch,
    ...(params.operatorAuthority?.participationCeiling
      ? { delegatedOperatorSource: captureOrdinaryOperatorRecoverySource(params.operatorAuthority) }
      : {}),
    ...(params.collect ? { swarmCollector: true } : {}),
    ...(params.outputSchema ? { swarmOutputSchema: params.outputSchema } : {}),
    ...(params.incognito ? { incognito: true } : {}),
  };
  for (const [key, raw] of [
    ["spawnedBy", params.requesterInternalKey],
    ["completionOwnerSessionKey", params.completionOwnerSessionKey],
    ["parentSessionKey", params.requesterInternalKey],
    ["spawnedWorkspaceDir", params.worktree ? undefined : params.spawnedWorkspaceDir],
    ["spawnedCwd", params.worktree ? undefined : params.spawnedCwd],
    ["swarmGroupId", params.swarmGroupId],
  ] as const) {
    const value = normalizeOptionalString(raw);
    if (value) {
      initialChildSessionPatch[key] = value;
    }
  }
  try {
    return await withSubagentSessionSource(
      {
        agentId: params.requesterAgentId,
        sessionKey: params.requesterInternalKey,
        assertCurrent: params.assertActive,
      },
      async (parentMemory) => {
        let childMemory: SessionActorStorageBinding | undefined;
        try {
          const parentTarget = params.parentTarget;
          const parentEntry = parentTarget.store[parentTarget.canonicalKey];
          const parentRuntime = resolvePersistedSessionRuntimeId(parentEntry);
          const parentSavesRanking =
            isDefaultAgentRuntimeId(parentRuntime) || parentRuntime === "openclaw";
          const toolUsageRankingSeed =
            params.cfg.agents?.defaults?.experimental?.usageRankedToolIndex === true && parentEntry
              ? (getSessionToolUsageRanking(parentEntry.sessionId) ??
                (parentSavesRanking
                  ? await readSessionToolUsageRankingSnapshot({
                      agentId: params.requesterAgentId,
                      sessionKey: params.requesterInternalKey,
                      config: params.cfg,
                      assertCurrent: () => params.assertActive?.(),
                    })
                  : readToolUsageRankingSnapshot(parentEntry.toolUsageRankingSeed)))
              : undefined;
          const assertDraftCreationAllowed = () => {
            if (
              parentEntry?.visibility === "draft" &&
              !isSessionVisibilityAllowed(getRuntimeConfig(), "draft")
            ) {
              throw new Error(
                "session visibility is disabled: draft. Continue in the existing Draft or ask an administrator to enable Draft creation.",
              );
            }
          };
          if (params.firstAdmission) {
            const group = resolveAgentSessionGroup({
              sessionKey: params.childSessionKey,
              spawnedBy: params.requesterInternalKey,
              stored: {},
              inherited: normalizeTrustedGroupMetadata(parentEntry),
              requested: params.firstAdmission.group,
            });
            const now = Date.now();
            Object.assign(initialChildSessionPatch, {
              sessionStartedAt: now,
              lastInteractionAt: now,
              delivery: normalizeSessionDeliveryState({ context: params.firstAdmission.delivery }),
              groupId: group.groupId,
              groupChannel: group.groupChannel,
              space: group.groupSpace,
            });
          }
          const parentLineage = captureSpawnParentLineage({
            parentEntry,
            expectedParentSessionId: params.expectedParentSessionId,
            senderIsOwner: params.senderIsOwner,
          });
          assertDraftCreationAllowed();
          if (params.incognito) {
            const assertCurrent = () => {
              params.assertActive?.();
              parentMemory?.actor.assertReadable();
              parentMemory?.authority.assertCurrent();
            };
            childMemory = await acquireSessionActorStorage(
              {
                agentId: params.targetAgentId,
                sessionKey: params.childSessionKey,
                sessionActor: parentMemory,
              },
              {
                create: true,
                lifetime: { assertCurrent, assertReadable: assertCurrent },
                authority: { assertCurrent, authorize() {} },
              },
            );
            if (!childMemory) {
              throw new Error("Incognito child actor is unavailable");
            }
          }
          const childSessionIdentity = {
            sessionId: randomUUID(),
            lifecycleRevision: randomUUID(),
          };
          const childScope = {
            agentId: params.targetAgentId,
            sessionKey: params.childSessionKey,
          };
          const storePath = params.incognito
            ? (childMemory?.path ?? resolveIncognitoOpenClawAgentSqlitePath(childScope))
            : resolveSessionStorePathForScope(childScope, params.cfg);
          const physicalStorePath = params.incognito
            ? storePath
            : await preparePhysicalSessionStorePath(childScope, params.cfg);
          params.continuationDelegateAdmission?.assertCurrent("child-session");
          params.assertActive?.();
          let preparedWorktree: PreparedGatewaySessionLifecycle | undefined;
          if (params.worktree) {
            const projectId = params.worktree.projectId;
            if (projectId && params.spawnedCwd) {
              throw new Error("projectId cannot be combined with cwd");
            }
            const project = projectId
              ? await resolveSessionProjectRoot(
                  params.cfg,
                  projectId,
                  true,
                  params.projectRequester,
                )
              : undefined;
            params.assertActive?.();
            if (project && !project.ok) {
              throw new Error(project.error.message);
            }
            const prepared = await prepareSessionWorktreeCreation({
              cfg: params.cfg,
              target: {
                agentId: params.targetAgentId,
                key: params.childSessionKey,
                storePath: physicalStorePath,
                projectId,
                sandboxRequired: params.creationPolicy.sandbox === "required",
              },
              workspace: project?.value ?? params.spawnedCwd,
              inheritParentKey:
                !projectId && !params.spawnedCwd && parentTarget.agentId === params.targetAgentId
                  ? params.requesterInternalKey
                  : undefined,
              projectRequester: params.projectRequester,
              name: params.worktree.worktreeName,
              baseRef: params.worktree.worktreeBaseRef,
              deferWorktree: true,
              label: params.label,
              titleSource: buildDashboardSessionTitleSource({ message: params.worktree.task }),
              useRequestedTitleSelection: false,
              runSetupScript: false,
              signal: params.signal,
              commitGuard: composeSessionSourceAssertion([params.assertActive]),
              onTitleError: (error) => console.warn("subagent worktree title failed", error),
              onTitleStateChanged: () =>
                emitSessionLifecycleEvent({
                  sessionKey: params.childSessionKey,
                  reason: "title",
                }),
            });
            if (!prepared.ok) {
              throw new Error(prepared.error.message);
            }
            preparedWorktree = prepared.value;
            initialChildSessionPatch.projectId = projectId ?? preparedWorktree.projectId;
            initialChildSessionPatch.pendingWorktree = preparedWorktree.pendingWorktree;
          } else if (!params.label && params.task) {
            initialChildSessionPatch.displayName = deriveTaskSessionTitle(params.task);
          }
          const commit = async (assertSourceCurrent?: SessionSourceAssertion) => {
            const write = () =>
              upsertSessionEntryCore(
                {
                  storePath: physicalStorePath,
                  sessionKey: params.childSessionKey,
                },
                {
                  ...initialChildSessionPatch,
                  ...params.continuationPatch,
                  ...(params.label ? { label: params.label } : {}),
                  ...(params.sessionPermissionPolicy
                    ? {
                        permissionMode: params.sessionPermissionPolicy.mode,
                        ...(!params.worktree
                          ? {
                              sessionRoot: resolveUserPath(
                                params.operatorAuthority?.participationCeiling?.source.root ??
                                  (params.inheritedToolPolicySource === "sender"
                                    ? params.sessionPermissionPolicy.root
                                    : (params.spawnedWorkspaceDir ??
                                      params.sessionPermissionPolicy.root)),
                              ),
                            }
                          : {}),
                      }
                    : {}),
                  ...childSessionIdentity,
                  ...(toolUsageRankingSeed ? { toolUsageRankingSeed } : {}),
                  ...parentLineage,
                  ...(parentEntry?.visibility === "draft" ? { visibility: "draft" as const } : {}),
                  ...(parentEntry?.skillLibrarySelections
                    ? {
                        skillLibrarySelections: parentEntry.skillLibrarySelections,
                      }
                    : {}),
                  ...buildSessionCreationStamp({
                    via: "spawn",
                    ...params.creationPolicy,
                    ...(!params.incognito
                      ? {
                          inheritedGitContributorProfileIds: inheritSessionGitContributorProfileIds(
                            parentEntry,
                            {
                              config: params.cfg,
                              agentId: params.requesterAgentId,
                              sessionKey: params.requesterInternalKey,
                              requesterProfileId: params.gitContributorProfileId,
                            },
                          ),
                        }
                      : {}),
                  }),
                },
                sessionEntryCommitGuardOptions(
                  composeSessionSourceAssertion([
                    params.assertActive,
                    assertSourceCurrent,
                    assertDraftCreationAllowed,
                  ]),
                ),
              );
            const entry = childMemory
              ? await runWithSessionActorStorage(childMemory, write)
              : await write();
            const session: InitialSubagentSession = {
              status: "ok",
              storePath: physicalStorePath,
              controllerTarget: captureSessionTarget({
                storeScope: storePath,
                sessionKey: params.childSessionKey,
                agentId: params.targetAgentId,
                incarnation: entry?.sessionId,
              }),
              entry: entry ?? undefined,
              ...(params.firstAdmission && entry
                ? {
                    freshChild: {
                      agentId: params.targetAgentId,
                      storePath,
                      entry,
                    },
                  }
                : {}),
            };
            params.onCreated?.(session);
            return session;
          };
          return preparedWorktree?.withCommit
            ? await preparedWorktree.withCommit(commit)
            : await commit();
        } finally {
          await childMemory?.actor.release();
        }
      },
    );
  } catch (err) {
    if (isSpawnSubagentAdmissionCancelledError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : typeof err === "string" ? err : "error";
    return { status: "error", error: `child session patch failed: ${message}` };
  }
}
