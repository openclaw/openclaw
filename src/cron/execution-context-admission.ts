/**
 * Reads the parent row once and holds its generation for the occurrence.
 * Each trigger or payload run admits its requester when it starts, then keeps
 * that grant fixed for the run.
 */
import { access } from "node:fs/promises";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { resolveScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { captureTelegramPostingRestrictions } from "../channels/telegram-posting-restrictions.js";
import type { TelegramPostingRestriction } from "../channels/telegram-posting-restrictions.types.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitScheduledRequesterGrant } from "../gateway/operator-admission.js";
import {
  prepareCronCreatorSandbox,
  resolveCreatorSandbox,
} from "../gateway/operator-role-policy.js";
import { chatRef } from "../sessions/chat-ref.js";
import { hasExternalDeliveryTarget } from "../utils/delivery-context.shared.js";
import { bindScheduledExecutionContext } from "./execution-context-registry.js";
import {
  buildScheduledExecutionContext,
  classifyScheduledParent,
  resolveScheduledPrincipal,
  resolveScheduledRequester,
  type ScheduledAdmissionFacts,
  type ScheduledExecutionContextResult,
  type ScheduledRequesterRef,
} from "./execution-context.js";
import { cronExecutionActor } from "./human-owner.js";
import { readCronOperatorSnapshot } from "./operator-source-snapshot.js";
import { type ParentResetWatch, watchParentReset } from "./parent-reset-watch.js";
import {
  failedScheduledExecution,
  type ScheduledExecutionContext,
  type ScheduledOccurrence,
  unadmittedScheduledOccurrence,
} from "./scheduled-occurrence.js";
import { resolveCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { assertCronScriptToolScopes } from "./script-activation.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import { resolveCronAuthenticatedChannelRequester } from "./tools-allow-provenance.js";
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

/** The same parent address occurrence admission uses, for Doctor and the development replay. */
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
  const worktreePath = entry?.worktree ? entry.spawnedCwd : undefined;
  const worktreeExists = worktreePath
    ? await access(worktreePath).then(
        () => true,
        () => false,
      )
    : false;
  return {
    entry,
    ref: chatRef({ ...parent, storePath }),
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
  let parentRow: ScheduledAdmissionFacts["parentRow"];
  let requester: ScheduledRequesterRef | undefined;
  let generation: TranscriptLease | undefined;
  let pause: CronParentUnavailable | undefined;
  let childParent: ScheduledOccurrence["childParent"];
  let parentWatch: ParentResetWatch | undefined;
  try {
    // Every source-less requester is admitted at mint, even where its check decides nothing.
    if (params.trigger === "cron" && !job.operatorSource) {
      requester = resolveScheduledRequester(job);
    }
    // Child and detached runs; `main` and `session:<key>` run inside their session.
    const ownRunSession =
      job.sessionTarget !== "main" && !resolveCronSessionTargetSessionKey(job.sessionTarget);
    if (!("error" in principal) && principal.kind === "unbound-parent" && ownRunSession) {
      // A key-only link reads its conversation's current row for memory only. A failed
      // read keeps the run's own memory and never fails or pauses the occurrence.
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
      // A failed read never pauses.
      if (typeof live === "string") {
        pause = { reason: live, parentSessionKey };
      } else if (live.worktree && !live.worktree.exists) {
        pause = { reason: "worktree-missing", parentSessionKey, worktreePath: live.worktree.path };
      }
      // A child run takes its parent's persisted workspace binding and never runs
      // looser than its parent; in-session runs keep their own session's binding.
      if (typeof live !== "string" && !pause && ownRunSession && parent.entry) {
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
  } catch (error) {
    parentWatch?.stop();
    generation?.release();
    return unadmittedScheduledOccurrence(error instanceof Error ? error.message : String(error));
  }
  const operatorSourceRequester =
    params.trigger === "cron" && !("error" in principal) && job.operatorSource !== undefined;
  const actor = cronExecutionActor(job);
  const prepareCreatorSandbox =
    actor?.type === "human" && actor.source === "channel"
      ? (cfg: OpenClawConfig) =>
          prepareCronCreatorSandbox(cfg, {
            actor,
            channelRequester: resolveCronAuthenticatedChannelRequester(job),
          })
      : undefined;
  return {
    ...(pause ? { pause } : {}),
    ...(childParent ? { childParent } : {}),
    prepareCreatorSandbox,
    async mint(run) {
      let result: ScheduledExecutionContextResult;
      let telegramPostingRestrictions: TelegramPostingRestriction[] | undefined;
      let requesterCeiling: ScheduledExecutionContext["requesterCeiling"];
      let creatorSandboxAuthority:
        | Awaited<ReturnType<typeof prepareCronCreatorSandbox>>
        | undefined;
      try {
        // Stored operator sources carry the owner from their run admission's grant.
        // Other requesters are admitted now: run settings can predate a slot wait.
        const requesterAdmission =
          !operatorSourceRequester &&
          (requester?.kind === "channel" || requester?.kind === "profile")
            ? await admitScheduledRequesterGrant(
                await captureRuntimeConfigAsyncReader()(),
                run.agentId,
                requester,
              )
            : undefined;
        if (
          requesterAdmission?.ceiling &&
          (job.payload.kind === "script" || job.trigger !== undefined)
        ) {
          assertCronScriptToolScopes(requesterAdmission.ceiling, run.toolsAllow);
        }
        creatorSandboxAuthority = run.operatorAuthority
          ? undefined
          : await prepareCreatorSandbox?.(run.cfg);
        creatorSandboxAuthority?.assertCurrent?.();
        const creatorRoleSandbox =
          creatorSandboxAuthority?.sandbox ?? (creatorSandboxAuthority ? "none" : undefined);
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
            creatorRoleSandbox,
          },
          parentRow,
          operatorSourceRequester
            ? run.operatorAuthority?.grant.owner === true
            : requesterAdmission?.grant.owner,
        );
        requesterCeiling = requesterAdmission?.ceiling;
        result = buildScheduledExecutionContext(job, facts);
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
        bind(admittedRun, assertAdmitted) {
          if (result.status !== "ready") {
            return;
          }
          // Tools built for the run keep this assertion, so it must also fail once the run settles.
          let released = false;
          const assertCurrent = () => {
            if (released) {
              throw new Error("Scheduled occurrence has settled");
            }
            creatorSandboxAuthority?.assertCurrent?.();
            assertAdmitted();
            assertParentCurrent();
          };
          context = {
            ...result.facts,
            telegramPostingRestrictions,
            ...(requesterCeiling ? { requesterCeiling } : {}),
            assertCurrent,
            ...(result.facts.authority.owner ? { assertOwnerCurrent: assertCurrent } : {}),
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
