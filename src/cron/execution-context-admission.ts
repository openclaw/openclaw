/**
 * Admits one scheduled occurrence: reads the parent row once, runs the
 * requester's owner check and holds the parent generation for the whole
 * occurrence. Each admitted run then mints its context from those facts. A
 * failure here never fails the run.
 */
import { access } from "node:fs/promises";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { resolveScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { prepareCommandOwnerAuthority } from "../auto-reply/command-auth.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../gateway/operator-role-enforcement.js";
import { resolveCreatorSandbox } from "../gateway/operator-role-policy.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { captureResidentUserProfileAccess } from "../state/user-profile-list.js";
import { resolveCronCreatorSandbox } from "./creator-sandbox.js";
import { bindScheduledExecutionContext } from "./execution-context-registry.js";
import {
  buildScheduledExecutionContext,
  classifyScheduledParent,
  resolveScheduledParentLink,
  resolveScheduledPrincipal,
  resolveScheduledRequester,
  type ScheduledAdmissionFacts,
  type ScheduledExecutionContextResult,
  type ScheduledParentLink,
  type ScheduledRequesterRef,
} from "./execution-context.js";
import { cronExecutionActor, hasTransferredCronOwner } from "./human-owner.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { readCronOperatorSnapshot } from "./operator-source-snapshot.js";
import { type ParentResetWatch, watchParentReset } from "./parent-reset-watch.js";
import {
  failedScheduledExecution,
  type ScheduledExecutionContext,
  type ScheduledOccurrence,
  unadmittedScheduledOccurrence,
} from "./scheduled-occurrence.js";
import {
  normalizeCronScheduledToolPolicy,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import {
  isDetachedCronSessionTarget,
  resolveCronSessionTargetSessionKey,
} from "./session-target.js";
import type { CronParentUnavailable, CronStoredJob } from "./types.js";

type OccurrenceAdmissionParams = {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  agentId: string;
  trigger: "cron" | "event";
  /** Event-triggered runs name their ingress boundary. */
  ingressBoundary?: string;
};

function ingressFor(boundary: string | undefined): ScheduledAdmissionFacts["ingress"] {
  if (boundary === "gateway.hooks.plugin") {
    return "plugin-hook";
  }
  return boundary === "gateway.hooks.agent" ? "webhook" : "channel-join";
}

/**
 * A requester's owner status at admission, plus its live recheck for owner-only effects.
 * `isOwner` evaluates the same rule against a config the caller reads at the effect.
 */
type RequesterOwnerCheck = Readonly<{
  owner: boolean;
  assertCurrent?: () => void;
  isOwner?: (current: OpenClawConfig) => boolean;
}>;

const NOT_OWNER: RequesterOwnerCheck = { owner: false };

// Owner status from a recheck that reads current config; the recheck throws once it fails.
function ownerCheck(cfg: OpenClawConfig, isOwner: (current: OpenClawConfig) => boolean) {
  if (!isOwner(cfg)) {
    return NOT_OWNER;
  }
  return {
    owner: true,
    isOwner,
    assertCurrent: () => {
      if (!isOwner(selectLiveRuntimeConfig(cfg))) {
        throw new Error("The requester that authorized this automation is no longer an owner.");
      }
    },
  };
}

/**
 * Owner check for requesters the occurrence can verify; operator sources are checked per run.
 * Scheduler turns about a job (its repair or notices) take the same check.
 */
export async function checkRequesterOwner(
  cfg: OpenClawConfig,
  requester: Exclude<ScheduledRequesterRef, { kind: "operator-source" }>,
): Promise<RequesterOwnerCheck> {
  switch (requester.kind) {
    case "channel": {
      // The stored envelope's version would select the recovery-reference branch; pass
      // only the native sender identity so configured and linked owners are rechecked.
      const { channel, accountId, senderId } = requester.requester;
      const prepared = await prepareCommandOwnerAuthority(cfg, { channel, accountId, senderId });
      return ownerCheck(
        cfg,
        (current) => prepared.source !== undefined && prepared.isCurrent(current),
      );
    }
    case "profile": {
      let profileAccess: ReturnType<typeof captureResidentUserProfileAccess>;
      try {
        profileAccess = captureResidentUserProfileAccess(requester.profileId);
      } catch {
        return NOT_OWNER;
      }
      // Named roles describe team operators; only an untiered install or the
      // Gateway owner profile carries owner authority.
      return ownerCheck(cfg, (current) => {
        try {
          profileAccess.assertCurrent();
        } catch {
          return false;
        }
        return (
          !isNamedOperatorRoleEnforcementEnabled(current) ||
          requester.profileId === GATEWAY_OWNER_PROFILE_ID
        );
      });
    }
    case "unknown":
      return NOT_OWNER;
  }
  return NOT_OWNER;
}

function keyOnlyMemoryParent(
  job: CronStoredJob,
  principal: ReturnType<typeof resolveScheduledPrincipal>,
): ScheduledParentLink | undefined {
  return !("error" in principal) &&
    principal.kind === "unbound-parent" &&
    job.sessionTarget !== "main" &&
    !resolveCronSessionTargetSessionKey(job.sessionTarget) &&
    !hasTransferredCronOwner(job)
    ? principal.parent
    : undefined;
}

/** The conversation row needed by admission, Doctor, and the development replay. */
export function scheduledParentOf(
  job: CronStoredJob,
  agentId: string,
): ScheduledParentLink | undefined {
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId });
  return !("error" in principal) && principal.kind === "parent"
    ? principal.parent
    : keyOnlyMemoryParent(job, principal);
}

function parentChatRef(cfg: OpenClawConfig, parent: ScheduledParentLink) {
  return chatRef({ ...parent, storePath: resolveSessionStorePathCore(cfg.session?.store, parent) });
}

function readParentEntry(ref: ChatRef) {
  return readSessionEntryInWorker({
    ...ref,
    readConsistency: "latest",
    projection: "list",
  });
}

async function readParent(cfg: OpenClawConfig, parent: ScheduledParentLink) {
  const ref = parentChatRef(cfg, parent);
  const entry = await readParentEntry(ref);
  const worktreePath = entry?.worktree ? entry.spawnedCwd : undefined;
  const worktreeExists = worktreePath
    ? await access(worktreePath).then(
        () => true,
        () => false,
      )
    : false;
  return {
    entry,
    ref,
    row: parentRowFactsFromEntry(entry, worktreeExists),
  };
}

type ParentEntry = Pick<
  SessionEntry,
  | "sessionId"
  | "lifecycleRevision"
  | "archivedAt"
  | "spawnedWorkspaceDir"
  | "spawnedCwd"
  | "worktree"
  | "sandbox"
  | "spawnedBy"
>;

/** Builder facts for a parent session row; shared with the development replay. */
export function parentRowFactsFromEntry(
  entry: ParentEntry | undefined,
  worktreeExists: boolean,
): NonNullable<ScheduledAdmissionFacts["parentRow"]> {
  if (!entry?.sessionId) {
    return { missing: true };
  }
  const worktreePath = entry.worktree ? entry.spawnedCwd : undefined;
  const workspaceDir = resolveIngressWorkspaceOverrideForSessionRun({
    spawnedBy: entry.spawnedBy,
    workspaceDir: entry.spawnedWorkspaceDir,
    cwd: entry.spawnedCwd,
  });
  return {
    sessionId: entry.sessionId,
    ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
    archived: typeof entry.archivedAt === "number",
    // The same persisted-binding rule run preparation applies to the parent's row.
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(entry.spawnedCwd ? { cwd: entry.spawnedCwd } : {}),
    ...(worktreePath ? { worktree: { path: worktreePath, exists: worktreeExists } } : {}),
    sandboxRequired: entry.sandbox === "required",
  };
}

/** Admission facts from already-read inputs; shared with the development replay. */
export function assembleScheduledAdmissionFacts(
  params: {
    cfg: OpenClawConfig;
    job: CronStoredJob;
    trigger: "cron" | "event";
    ingressBoundary?: string;
    runId: string;
    agentId: string;
    runSessionKey: string;
    toolsAllow?: readonly string[];
    /** The creator role's sandbox, when the caller read it without the resident profile catalog. */
    creatorRoleSandbox?: "required" | "none";
  },
  parentRow: ScheduledAdmissionFacts["parentRow"],
  owner: boolean | undefined,
): ScheduledAdmissionFacts {
  let operatorSnapshot: ReturnType<typeof readCronOperatorSnapshot>;
  try {
    operatorSnapshot = readCronOperatorSnapshot(params.job);
  } catch {
    // The context builder reports invalid stored authority and refuses execution.
    operatorSnapshot = undefined;
  }
  return {
    trigger: params.trigger,
    ...(params.trigger === "event" ? { ingress: ingressFor(params.ingressBoundary) } : {}),
    occurrence: {
      runId: params.runId,
      executionRevision: params.job.operatorSource?.executionRevision ?? "",
    },
    agentId: params.agentId,
    runSessionKey: params.runSessionKey,
    agentMainSessionKey: resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.agentId }),
    agentSandboxMode: resolveSandboxConfigForAgent(params.cfg, params.agentId).mode,
    ...((params.creatorRoleSandbox ??
      resolveCreatorSandbox(params.cfg, {
        actor: cronExecutionActor(params.job),
        openclawIdPrincipal: operatorSnapshot?.openclawIdPrincipal,
      })) === "required"
      ? { creatorRoleSandbox: "required" as const }
      : {}),
    ...(params.toolsAllow ? { resolvedToolsAllow: params.toolsAllow } : {}),
    ...(parentRow ? { parentRow } : {}),
    ...(owner !== undefined ? { requesterCheck: { owner } } : {}),
  };
}

/**
 * Admits one occurrence. The single call site for stored jobs is the cron
 * service's `executeJobCore`; hook and join-intro turns admit with
 * `trigger: "event"`. Errors become `fail` results for every run it mints.
 */
export async function admitScheduledOccurrence(
  params: OccurrenceAdmissionParams,
): Promise<ScheduledOccurrence> {
  const { job } = params;
  const principal = resolveScheduledPrincipal(job, {
    trigger: params.trigger,
    ...(params.trigger === "event" ? { ingress: ingressFor(params.ingressBoundary) } : {}),
    agentId: params.agentId,
  });
  const policy = normalizeCronScheduledToolPolicy(job.scheduledToolPolicy);
  const ownerKey =
    params.trigger === "cron" && isDetachedCronSessionTarget(job.sessionTarget)
      ? policy?.mode === "account"
        ? policy.ownerSessionKey
        : job.sessionTarget === "current"
          ? job.sessionKey
          : undefined
      : undefined;
  const ownerLink = ownerKey ? resolveScheduledParentLink(ownerKey, params.agentId) : undefined;
  const permissionParent = ownerLink && {
    agentId: ownerLink.agentId,
    sessionKey: resolveCronAgentSessionKey({
      ...ownerLink,
      cfg: params.cfg,
      mainKey: params.cfg.session?.mainKey,
    }),
  };
  let parentEntry: SessionEntry | undefined;
  let permissionCeiling: ScheduledOccurrence["permissionCeiling"];
  let parentRow: ScheduledAdmissionFacts["parentRow"];
  let requesterOwner: RequesterOwnerCheck | undefined;
  let keyOnlyMemoryOwner: boolean | undefined;
  let generation: TranscriptLease | undefined;
  let pause: CronParentUnavailable | undefined;
  let childParent: ScheduledOccurrence["childParent"];
  let parentWatch: ParentResetWatch | undefined;
  let channelCreatorSandbox: "required" | "none" | undefined;
  try {
    const actor = cronExecutionActor(job);
    if (actor?.type === "human" && actor.source === "channel") {
      channelCreatorSandbox =
        (await resolveCronCreatorSandbox(
          params.cfg,
          job,
          readCronOperatorSnapshot(job)?.openclawIdPrincipal,
        )) ?? "none";
    }
    if (params.trigger === "cron" && hasTransferredCronOwner(job) && !job.operatorSource) {
      const requester = resolveScheduledRequester(job);
      if (requester.kind !== "operator-source") {
        requesterOwner = await checkRequesterOwner(params.cfg, requester);
      }
    }
    const memoryParent = keyOnlyMemoryParent(job, principal);
    const parentLink =
      "parent" in principal && principal.kind === "parent" ? principal.parent : memoryParent;
    const usesAdmittedParent =
      permissionParent !== undefined &&
      parentLink?.agentId === permissionParent.agentId &&
      parentLink.sessionKey === permissionParent.sessionKey;
    if (memoryParent) {
      // Memory alone is best effort. If this row also supplies the permission
      // ceiling, a failed read cannot be treated as permission to run without it.
      await readParentEntry(parentChatRef(params.cfg, memoryParent)).then(
        (entry) => {
          parentEntry = entry;
          parentRow = parentRowFactsFromEntry(entry, false);
        },
        (error: unknown) => {
          if (usesAdmittedParent) {
            throw error;
          }
        },
      );
      if (parentRow && typeof classifyScheduledParent(parentRow) !== "string") {
        const requester = resolveScheduledRequester(job);
        if (requester.kind !== "operator-source" && requester.kind !== "unknown") {
          // Consume only the initial decision, not the live checks used by other paths.
          keyOnlyMemoryOwner = await checkRequesterOwner(params.cfg, requester).then(
            (check) => check.owner,
            () => false,
          );
        }
      }
    }
    if (!("error" in principal) && principal.kind === "parent") {
      const parent = await readParent(params.cfg, principal.parent);
      parentEntry = parent.entry;
      parentRow = parent.row;
      if (!requesterOwner && principal.requester.kind !== "operator-source") {
        requesterOwner = await checkRequesterOwner(params.cfg, principal.requester);
      }
      const live = classifyScheduledParent(parentRow);
      const parentSessionKey = principal.parent.sessionKey;
      // A failed read never pauses.
      if (typeof live === "string") {
        pause = { reason: live, parentSessionKey };
      } else if (live.worktree && !live.worktree.exists) {
        pause = { reason: "worktree-missing", parentSessionKey, worktreePath: live.worktree.path };
      }
      // A child run takes its parent's persisted workspace binding and never runs
      // looser than its parent; in-session runs keep their own session's binding.
      const childPlacement =
        job.sessionTarget !== "main" && !resolveCronSessionTargetSessionKey(job.sessionTarget);
      if (typeof live !== "string" && !pause && childPlacement && parent.entry) {
        const entry = parent.entry;
        childParent = {
          ...(live.workspaceDir || live.cwd || live.worktree
            ? { binding: { sessionKey: parentSessionKey, entry } }
            : {}),
          ...(entry.sandbox === "required" ? { sandbox: "required" as const } : {}),
          // Reads the lease at call time: it fails once the parent resets or the occurrence settles.
          assertCurrent: () => {
            if (!generation) {
              throw new Error("Scheduled occurrence has settled");
            }
            generation.assertCurrent();
          },
        };
      }
      if (typeof live !== "string") {
        // The link is key-only; this occurrence holds the incarnation it was admitted in.
        generation = await acquireTranscriptLease(
          parent.ref,
          { sessionId: live.sessionId, lifecycleRevision: live.lifecycleRevision },
          { exact: "lifecycle" },
        );
      }
      // A child working in its parent's workspace must also stop work that never
      // reaches a tool check, such as a CLI process's native file tools.
      if (childParent?.binding && generation) {
        parentWatch = watchParentReset({
          parentSessionKey: principal.parent.sessionKey,
          assertCurrent: childParent.assertCurrent,
        });
        childParent = { ...childParent, signal: parentWatch.signal };
      }
    }
    if (!pause && permissionParent) {
      const permissionEntry = usesAdmittedParent
        ? parentEntry
        : await readParentEntry(parentChatRef(params.cfg, permissionParent));
      if (permissionEntry?.permissionMode === "read-only") {
        permissionCeiling = "read-only";
      }
    }
  } catch (error) {
    parentWatch?.stop();
    generation?.release();
    return unadmittedScheduledOccurrence(error instanceof Error ? error.message : String(error));
  }
  const operatorSourceRequester =
    params.trigger === "cron" && !("error" in principal) && job.operatorSource !== undefined;
  return {
    ...(pause ? { pause } : {}),
    ...(permissionCeiling ? { permissionCeiling } : {}),
    ...(childParent ? { childParent } : {}),
    mint(run) {
      let result: ScheduledExecutionContextResult;
      try {
        const facts = assembleScheduledAdmissionFacts(
          {
            cfg: run.cfg,
            job,
            trigger: params.trigger,
            ingressBoundary: params.ingressBoundary,
            runId: run.runId,
            agentId: run.agentId,
            runSessionKey: run.runSessionKey,
            toolsAllow: run.toolsAllow,
            creatorRoleSandbox: channelCreatorSandbox,
          },
          parentRow,
          operatorSourceRequester
            ? run.operatorAuthority !== undefined &&
                operatorScopeSatisfied("operator.admin", run.operatorAuthority.scopes)
            : // A fired condition can wait long for a run slot after admission, so the
              // requester's owner bit is read again for each run, not reused.
              (requesterOwner?.isOwner?.(selectLiveRuntimeConfig(run.cfg)) ??
                requesterOwner?.owner ??
                keyOnlyMemoryOwner),
        );
        result = buildScheduledExecutionContext(job, facts);
      } catch (error) {
        return failedScheduledExecution(error instanceof Error ? error.message : String(error));
      }
      const lease = generation;
      // A requester-held owner bit is rechecked before owner-only effects. Legacy and
      // trusted-policy owners have no requester to recheck; non-owners have no
      // owner-only tools to guard.
      const operatorAuthority = run.operatorAuthority;
      const ownerRecheck =
        result.status !== "ready" ||
        !result.facts.authority.owner ||
        result.facts.authority.basis === "legacy" ||
        result.facts.authority.basis === "trusted-policy"
          ? undefined
          : operatorSourceRequester
            ? operatorAuthority && (() => operatorAuthority.assertCurrent())
            : requesterOwner?.assertCurrent;
      const assertParentCurrent =
        result.status === "ready" && result.facts.principal.kind === "parent" && lease
          ? () => lease.assertCurrent()
          : () => {};
      let context: ScheduledExecutionContext | undefined;
      let unbind = () => {};
      return {
        result,
        bind(admittedRun, assertAdmitted) {
          if (result.status !== "ready") {
            return;
          }
          // Tools built for the run keep this assertion, so it must also fail once the run settles.
          let released = false;
          context = {
            ...result.facts,
            assertCurrent: () => {
              if (released) {
                throw new Error("Scheduled occurrence has settled");
              }
              assertAdmitted();
              assertParentCurrent();
            },
            ...(ownerRecheck
              ? {
                  assertOwnerCurrent: () => {
                    if (released) {
                      throw new Error("Scheduled occurrence has settled");
                    }
                    ownerRecheck();
                  },
                }
              : {}),
          };
          const unbindContext = bindScheduledExecutionContext(admittedRun, context);
          unbind = () => {
            released = true;
            unbindContext();
          };
        },
        current: () => context,
        release() {
          unbind();
          unbind = () => {};
          context = undefined;
        },
      };
    },
    release() {
      parentWatch?.stop();
      parentWatch = undefined;
      generation?.release();
      generation = undefined;
    },
  };
}

/** The prompt executor's scheduled tool policy, from the job's stored authority fields. */
export function resolveCronJobToolPolicyContext(
  job: CronStoredJob,
  toolsAllow: string[] | undefined,
) {
  return resolveScheduledToolPolicyContext({
    toolsAllow,
    scheduledToolPolicy: resolveCronScheduledToolPolicy({
      toolsAllow,
      scheduledToolPolicy: job.scheduledToolPolicy,
      owner: job.owner,
    }),
    callerOrigin: job.toolsAllowProvenance?.callerOrigin,
    execTarget: job.toolsAllowExecTarget,
  });
}
