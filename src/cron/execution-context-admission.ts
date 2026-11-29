/**
 * Reads the parent row once and holds its generation for the occurrence.
 * Each trigger or payload run admits its requester when it starts, then keeps
 * that grant fixed for the run.
 */
import { access } from "node:fs/promises";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { resolveScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { listRouteBindings } from "../config/bindings.js";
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
import { resolveCreatorSandbox } from "../gateway/operator-role-policy.js";
import { resolveNormalizedRouteBindingMatch } from "../routing/binding-scope.js";
import { normalizeAgentId } from "../routing/session-key.js";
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
import { cronExecutionActor, hasTransferredCronOwner } from "./human-owner.js";
import { readCronOperatorSnapshot } from "./operator-source-snapshot.js";
import { type ParentResetWatch, watchParentReset } from "./parent-reset-watch.js";
import {
  failedScheduledExecution,
  type ScheduledExecutionContext,
  type ScheduledOccurrence,
  unadmittedScheduledOccurrence,
} from "./scheduled-occurrence.js";
import { resolveCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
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
 * The stored parent key the builder's principal names: an exact link or a key-only one.
 * Shared with the development replay.
 */
export function scheduledParentKeyOf(job: CronStoredJob): string | undefined {
  // The parent's key does not depend on the agent the run resolves to.
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId: "" });
  if ("error" in principal) {
    return undefined;
  }
  if (principal.kind === "parent") {
    return principal.parent.sessionKey;
  }
  return principal.kind === "unbound-parent" ? principal.parentSessionKey : undefined;
}

function foreignTelegramAccounts(cfg: OpenClawConfig, agentId: string): ReadonlySet<string> {
  const own = new Set<string>();
  const other = new Set<string>();
  const agent = normalizeAgentId(agentId);
  for (const binding of listRouteBindings(cfg)) {
    const { peer, guildId, teamId, roles } = binding.match;
    if (peer || guildId || teamId || roles?.length) {
      continue;
    }
    const match = resolveNormalizedRouteBindingMatch(binding, {
      includeImplicitDefaultAccount: true,
    });
    if (match?.channelId === "telegram") {
      (match.agentId === agent ? own : other).add(match.accountId);
    }
  }
  for (const accountId of own) {
    other.delete(accountId);
  }
  return other;
}

async function readParent(parentSessionKey: string, storePath: string) {
  const entry = await readSessionEntryInWorker({
    sessionKey: parentSessionKey,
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
  return { entry, row: parentRowFactsFromEntry(entry, worktreeExists) };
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
    if (params.trigger === "cron" && hasTransferredCronOwner(job) && !job.operatorSource) {
      requester = resolveScheduledRequester(job);
    }
    // Child and detached runs; `main` and `session:<key>` run inside their session.
    const ownRunSession =
      job.sessionTarget !== "main" && !resolveCronSessionTargetSessionKey(job.sessionTarget);
    const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
      agentId: params.agentId,
    });
    if (!("error" in principal) && principal.kind === "unbound-parent" && ownRunSession) {
      // A key-only link reads its conversation's current row for memory only. A failed
      // read keeps the run's own memory and never fails or pauses the occurrence.
      parentRow = await readParent(principal.parentSessionKey, storePath).then(
        (parent) => parent.row,
        () => undefined,
      );
      if (parentRow) {
        requester ??= resolveScheduledRequester(job);
      }
    }
    if (!("error" in principal) && principal.kind === "parent") {
      const parent = await readParent(principal.parent.sessionKey, storePath);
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
          chatRef({ agentId: params.agentId, storePath, sessionKey: parentSessionKey }),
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
  return {
    ...(pause ? { pause } : {}),
    ...(childParent ? { childParent } : {}),
    async mint(run) {
      let result: ScheduledExecutionContextResult;
      try {
        // Stored operator sources carry the owner from their run admission's grant.
        // Other requesters are admitted now: run settings can predate a slot wait.
        const requesterGrant =
          !operatorSourceRequester &&
          (requester?.kind === "channel" || requester?.kind === "profile")
            ? await admitScheduledRequesterGrant(
                await captureRuntimeConfigAsyncReader()(),
                run.agentId,
                requester,
              )
            : undefined;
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
          },
          parentRow,
          operatorSourceRequester
            ? run.operatorAuthority?.grant.owner === true
            : requesterGrant?.owner,
        );
        result = buildScheduledExecutionContext(job, facts);
      } catch (error) {
        return failedScheduledExecution(error instanceof Error ? error.message : String(error));
      }
      const blockedTelegramAccounts =
        params.trigger === "cron" &&
        result.status === "ready" &&
        (job.sessionTarget === "isolated" ||
          result.facts.placement === "detached" ||
          (result.facts.placement === "in-session" &&
            !hasExternalDeliveryTarget(run.executionSessionDelivery)))
          ? foreignTelegramAccounts(run.cfg, run.agentId)
          : undefined;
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
            assertAdmitted();
            assertParentCurrent();
          };
          context = {
            ...result.facts,
            blockedTelegramAccounts,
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
