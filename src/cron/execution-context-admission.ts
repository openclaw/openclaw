import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import {
  resolveScheduledToolPolicyContext,
  type ScheduledOwnerSender,
} from "../agents/scheduled-tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { captureTelegramPostingRestrictions } from "../channels/telegram-posting-restrictions.js";
import type { TelegramPostingRestriction } from "../channels/telegram-posting-restrictions.types.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitScheduledRequesterGrant } from "../gateway/operator-admission.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { resolveCreatorSandbox } from "../gateway/operator-role-policy.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import { hasExternalDeliveryTarget } from "../utils/delivery-context.shared.js";
import { bindActiveCronJobOperator } from "./active-jobs.js";
import { resolveCronCreatorActor } from "./creator-actor.js";
import { bindScheduledExecutionContext } from "./execution-context-registry.js";
import {
  buildScheduledExecutionContext,
  checksCronOwnerAtStart,
  classifyScheduledParent,
  resolveScheduledPrincipal,
  resolveScheduledRequester,
  type ScheduledAdmissionFacts,
  type ScheduledExecutionContextResult,
  type ScheduledRequesterRef,
} from "./execution-context.js";
import { cronExecutionActor } from "./human-owner.js";
import { type ParentResetWatch, watchParentReset } from "./parent-reset-watch.js";
import {
  failedScheduledExecution,
  type ScheduledExecutionContext,
  type ScheduledOccurrence,
  unadmittedScheduledOccurrence,
} from "./scheduled-occurrence.js";
import { resolveCronOwnerSender } from "./scheduled-owner-sender.js";
import { resolveCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { assertCronScriptToolScopes } from "./script-activation.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import type { CronParentUnavailable, CronStoredJob } from "./types.js";

type OccurrenceAdmissionParams = {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  agentId: string;
  trigger: "cron" | "event";
  ingressBoundary?: string;
  resolveGatewayContext?: import("../gateway/server-methods/types.js").GatewayContextResolver;
};

function ingressFor(boundary: string | undefined): ScheduledAdmissionFacts["ingress"] {
  if (boundary === "gateway.hooks.plugin") {
    return "plugin-hook";
  }
  return boundary === "gateway.hooks.agent" ? "webhook" : "channel-join";
}

export function scheduledParentOf(job: CronStoredJob, agentId: string) {
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId });
  return "parent" in principal ? principal.parent : undefined;
}

async function readParent(cfg: OpenClawConfig, parent: { agentId: string; sessionKey: string }) {
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId: parent.agentId });
  const entry = await readSessionEntryInWorker({
    sessionKey: parent.sessionKey,
    storePath,
    readConsistency: "latest",
    projection: "list",
  });
  return {
    entry,
    ref: chatRef({ ...parent, storePath }),
    row: parentRowFactsFromEntry(entry),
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

export function parentRowFactsFromEntry(
  entry: ParentEntry | undefined,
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
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(entry.spawnedCwd ? { cwd: entry.spawnedCwd } : {}),
    ...(worktreePath ? { worktree: { path: worktreePath } } : {}),
    sandboxRequired: entry.sandbox === "required",
  };
}

export function assembleScheduledAdmissionFacts(
  params: {
    cfg: OpenClawConfig;
    job: CronStoredJob;
    trigger: "cron" | "event";
    ingressBoundary?: string;
    runId: string;
    agentId: string;
    runSessionKey: string;
    toolsAllow?: ToolGrant<readonly string[]>;
    creatorRoleSandbox?: "required" | "none";
    creatorActor?: SessionCreatedActor;
  },
  parentRow: ScheduledAdmissionFacts["parentRow"],
  owner: boolean | undefined,
): ScheduledAdmissionFacts {
  return {
    trigger: params.trigger,
    ...(params.trigger === "event" ? { ingress: ingressFor(params.ingressBoundary) } : {}),
    occurrence: { runId: params.runId },
    agentId: params.agentId,
    runSessionKey: params.runSessionKey,
    agentMainSessionKey: resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.agentId }),
    agentSandboxMode: resolveSandboxConfigForAgent(params.cfg, params.agentId).mode,
    ...((params.creatorRoleSandbox ??
      resolveCreatorSandbox(params.cfg, {
        actor: "creatorActor" in params ? params.creatorActor : cronExecutionActor(params.job),
      })) === "required"
      ? { creatorRoleSandbox: "required" as const }
      : {}),
    ...(params.toolsAllow ? { resolvedToolsAllow: params.toolsAllow } : {}),
    ...(parentRow ? { parentRow } : {}),
    ...(owner !== undefined ? { requesterCheck: { owner } } : {}),
  };
}

export async function admitScheduledOccurrence(
  params: OccurrenceAdmissionParams,
): Promise<ScheduledOccurrence> {
  const { job } = params;
  const principal = resolveScheduledPrincipal(job, {
    trigger: params.trigger,
    ...(params.trigger === "event" ? { ingress: ingressFor(params.ingressBoundary) } : {}),
    agentId: params.agentId,
  });
  let parentRow: ScheduledAdmissionFacts["parentRow"];
  let requester: ScheduledRequesterRef | undefined;
  let generation: TranscriptLease | undefined;
  let pause: CronParentUnavailable | undefined;
  let childParent: ScheduledOccurrence["childParent"];
  let parentWatch: ParentResetWatch | undefined;
  let ownerSender: ScheduledOwnerSender | undefined;
  try {
    if (params.trigger === "cron") {
      requester = resolveScheduledRequester(job);
    }
    const ownRunSession =
      job.sessionTarget !== "main" && !resolveCronSessionTargetSessionKey(job.sessionTarget);
    if (!("error" in principal) && principal.kind === "unbound-parent" && ownRunSession) {
      parentRow = await readParent(params.cfg, principal.parent).then(
        (parent) => parent.row,
        () => undefined,
      );
    }
    if (!("error" in principal) && principal.kind === "parent") {
      const parent = await readParent(params.cfg, principal.parent);
      parentRow = parent.row;
      requester ??= principal.requester;
      const live = classifyScheduledParent(parentRow);
      const parentSessionKey = principal.parent.sessionKey;
      if (typeof live === "string") {
        pause = { reason: live, parentSessionKey };
      }
      if (typeof live !== "string" && ownRunSession && parent.entry) {
        const entry = parent.entry;
        childParent = {
          ...(live.workspaceDir || live.cwd || live.worktree
            ? { binding: { sessionKey: parentSessionKey, entry } }
            : {}),
          ...(entry.sandbox === "required" ? { sandbox: "required" as const } : {}),
          assertCurrent: () => {
            if (!generation) {
              throw new Error("Scheduled occurrence has settled");
            }
            generation.assertCurrent();
          },
        };
      }
      if (typeof live !== "string") {
        generation = await acquireTranscriptLease(
          parent.ref,
          { sessionId: live.sessionId, lifecycleRevision: live.lifecycleRevision },
          { exact: "lifecycle" },
        );
      }
      if (childParent?.binding && generation) {
        parentWatch = watchParentReset({
          parentSessionKey: principal.parent.sessionKey,
          assertCurrent: childParent.assertCurrent,
        });
        childParent = { ...childParent, signal: parentWatch.signal };
      }
    }
  } catch (error) {
    parentWatch?.stop();
    generation?.release();
    return unadmittedScheduledOccurrence(error instanceof Error ? error.message : String(error));
  }
  const startScope =
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    job.schedule.kind === "stream"
      ? "operator.write"
      : "operator.cron";
  const signedIn = job.accessSource !== undefined && !job.accessSource.unsigned;
  const admitGuest = async (agentId: string) => {
    if (!job.guestLimit) {
      return undefined;
    }
    const { admitCronGuest } = await import("../gateway/operator-run-recovery.js");
    return admitCronGuest(
      agentId,
      job.guestLimit,
      params.resolveGatewayContext?.(),
      startScope,
      job.scopeLimit,
    );
  };
  const admitRequester = async (run: Parameters<ScheduledOccurrence["admitRequester"]>[0]) => {
    if (
      job.guestLimit ||
      run.operatorAuthority ||
      (requester?.kind !== "channel" && requester?.kind !== "profile")
    ) {
      return undefined;
    }
    const noteOperator = bindActiveCronJobOperator(job.id);
    const admission = await admitScheduledRequesterGrant(
      await captureRuntimeConfigAsyncReader()(),
      run.agentId,
      requester,
      undefined,
      checksCronOwnerAtStart(job) ? startScope : null,
    );
    noteOperator(
      admission?.principal.kind === "profile" ? admission.principal.profileId : undefined,
    );
    return admission;
  };
  return {
    agentId: params.agentId,
    ...(pause ? { pause } : {}),
    ...(childParent ? { childParent } : {}),
    ownerSender: () => ownerSender,
    admitGuest,
    async admitRequester(run) {
      await admitRequester(run);
    },
    async mint(input) {
      let run = input;
      let guest: Awaited<ReturnType<typeof admitGuest>>;
      let result: ScheduledExecutionContextResult;
      let telegramPostingRestrictions: TelegramPostingRestriction[] | undefined;
      let requesterCeiling: ScheduledExecutionContext["requesterCeiling"];
      let requesterAccess: ScheduledExecutionContext["requesterAccess"];
      let requesterProfileId: string | undefined;
      let verifiedJobOwner = false;
      let ownerChecked = false;
      try {
        guest = run.operatorAuthority ? undefined : await admitGuest(run.agentId);
        run = guest ? { ...run, operatorAuthority: guest.authority } : run;
        if (guest && (job.payload.kind === "script" || job.trigger)) {
          assertCronScriptToolScopes(guest.authority, run.toolsAllow);
        }
        const requesterAdmission = await admitRequester(run);
        if (
          requesterAdmission?.ceiling &&
          (job.payload.kind === "script" || job.trigger !== undefined)
        ) {
          assertCronScriptToolScopes(requesterAdmission.ceiling, run.toolsAllow);
          if (job.accessSource?.ownerScript) {
            throw new TypeError(
              operatorRefusalText("owner-only", "authorize scheduled messaging for this script"),
            );
          }
        }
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
            creatorActor: await resolveCronCreatorActor(run.cfg, job, cronExecutionActor(job)),
            ...(requesterAdmission?.sandboxRequired && job.trigger && !job.agentId?.trim()
              ? { creatorRoleSandbox: "required" as const }
              : {}),
          },
          parentRow,
          requesterAdmission?.grant.owner,
        );
        requesterCeiling = requesterAdmission?.ceiling;
        const profileId =
          requesterAdmission?.principal.kind === "profile"
            ? requesterAdmission.principal.profileId
            : requester?.kind === "channel"
              ? requester.profileId
              : undefined;
        requesterProfileId = requesterAdmission ? profileId : undefined;
        ownerChecked = requesterAdmission !== undefined && checksCronOwnerAtStart(job);
        if (ownerChecked && profileId && profileId !== GATEWAY_OWNER_PROFILE_ID) {
          requesterAccess = {
            profileId,
            scopes: requesterCeiling?.scopes ?? ["operator.admin"],
            gatewayAccessGrant: requesterAdmission?.gatewayAccessGrant,
            rolePolicy: requesterAdmission?.rolePolicy,
            modelPolicy: signedIn ? requesterAdmission?.modelPolicy : undefined,
          };
        }
        result = buildScheduledExecutionContext(
          job,
          run.operatorAuthority ? { ...facts, operatorGrant: run.operatorAuthority.grant } : facts,
        );
        ownerSender =
          params.trigger === "cron" && result.status === "ready" && !result.facts.authority.owner
            ? resolveCronOwnerSender(run.cfg, job)
            : undefined;
        verifiedJobOwner =
          requesterAdmission?.grant.owner === true &&
          profileId !== undefined &&
          profileId === job.ownerProfileId;
        if (
          result.status === "ready" &&
          (params.trigger === "cron" ||
            result.facts.placement !== "in-session" ||
            !hasExternalDeliveryTarget(run.executionSessionDelivery))
        ) {
          telegramPostingRestrictions = await captureTelegramPostingRestrictions(
            run.cfg,
            run.agentId,
          );
        }
      } catch (error) {
        guest?.release();
        return failedScheduledExecution(error instanceof Error ? error.message : String(error));
      }
      const lease = generation;
      const assertParentCurrent =
        result.status === "ready" && result.facts.principal.kind === "parent" && lease
          ? () => lease.assertCurrent()
          : () => {};
      let context: ScheduledExecutionContext | undefined;
      let unbind = () => {};
      return {
        result,
        operatorAuthority: guest?.authority,
        bind(admittedRun, assertAdmitted) {
          if (result.status !== "ready") {
            return;
          }
          let released = false;
          const assertCurrent = () => {
            if (released) {
              throw new Error("Scheduled occurrence has settled");
            }
            assertAdmitted();
            assertParentCurrent();
          };
          context = {
            ...result.facts,
            telegramPostingRestrictions,
            ...(requesterCeiling ? { requesterCeiling } : {}),
            ...(requesterAccess ? { requesterAccess } : {}),
            ownerChecked,
            signedIn,
            requesterProfileId,
            assertCurrent,
            ...(result.facts.authority.owner ? { assertOwnerCurrent: assertCurrent } : {}),
            verifiedJobOwner,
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
          guest?.release();
          guest = undefined;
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

export function resolveCronJobToolPolicyContext(
  job: CronStoredJob,
  toolsAllow: ToolGrant | undefined,
  ownerSender?: ScheduledOwnerSender,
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
    ownerSender,
  });
}
