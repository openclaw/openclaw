import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { note } from "../../../../packages/terminal-core/src/note.js";
import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import { DEFAULT_PROVIDER } from "../../../agents/defaults.js";
import { resolveCliRuntimeExecutionProvider } from "../../../agents/model-runtime-aliases.js";
import { isCliProvider } from "../../../agents/model-selection-cli.js";
import { resolveDefaultModelForAgent } from "../../../agents/model-selection-config.js";
import { resolveModelRefFromString } from "../../../agents/model-selection-shared.js";
import { isConfiguredCommandOwner } from "../../../auto-reply/command-owner-facts.js";
import { resolveAgentMainSessionKey } from "../../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import {
  assembleScheduledAdmissionFacts,
  parentRowFactsFromEntry,
  scheduledParentOf,
} from "../../../cron/execution-context-admission.js";
import {
  buildScheduledExecutionContext,
  resolveScheduledRequester,
  type ScheduledRequesterRef,
} from "../../../cron/execution-context.js";
import { resolveCronSessionTargetSessionKey } from "../../../cron/session-target.js";
import { rowToCronJob } from "../../../cron/store/row-codec.js";
import { resolveCronRunToolsAllow } from "../../../cron/tools-allow.js";
import type { CronStoredJob } from "../../../cron/types.js";
import { resolveIdentityOperatorScopes } from "../../../gateway/operator-identity-scopes.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../../../gateway/operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "../../../gateway/operator-role-policy.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { operatorScopeSatisfied } from "../../../shared/operator-scope-compat.js";
import { executeExistingOpenClawStateRead } from "../../../state/openclaw-state-db-readonly.js";
import {
  classifyScheduledJob,
  emptyScheduledContextReport,
  formatScheduledContextReport,
  type ScheduledContextReport,
  type ScheduledOwnerCheck,
} from "./execution-context-report.js";
import { inspectCronJobsForDoctor } from "./store-repair.js";

type OwnerResult = { owner: boolean | undefined; check: ScheduledOwnerCheck };

type CreatorProfile =
  | { assignedRole: string | null; githubLogin: string | null }
  | "missing"
  | "unreadable";

async function readCreatorProfile(
  env: NodeJS.ProcessEnv,
  profileId: string,
): Promise<CreatorProfile> {
  try {
    let row = await readProfileRow(env, profileId);
    if (row?.merged_into) {
      row = await readProfileRow(env, row.merged_into);
    }
    return row
      ? { assignedRole: row.role ?? null, githubLogin: row.githubLogin ?? null }
      : "missing";
  } catch {
    return "unreadable";
  }
}

async function readProfileRow(env: NodeJS.ProcessEnv, profileId: string) {
  const reply = await executeExistingOpenClawStateRead(
    { env },
    { type: "userProfiles.reconcile", profileId },
  );
  return reply?.profile;
}

function creatorRoleSandbox(
  cfg: OpenClawConfig,
  job: CronStoredJob,
  profile: CreatorProfile | undefined,
): "required" | "none" {
  const actor = job.createdActor;
  if (actor?.type !== "human" || !actor.id) {
    return "none";
  }
  const facts = typeof profile === "object" ? profile : undefined;
  const policy = resolveOperatorRolePolicyForAssignment(
    actor.id,
    facts?.assignedRole ?? null,
    cfg,
    facts?.githubLogin ?? null,
  );
  return policy?.sandbox === "required" ? "required" : "none";
}

function checkRequesterOwnerReadOnly(
  cfg: OpenClawConfig,
  requester: ScheduledRequesterRef,
  profile: CreatorProfile | undefined,
  ownerProfileId: string | undefined,
): OwnerResult {
  switch (requester.kind) {
    case "unknown":
      return { owner: false, check: "checked" };
    case "profile": {
      if (typeof profile !== "object") {
        return { owner: false, check: profile === "unreadable" ? "unverified" : "checked" };
      }
      if (
        !isNamedOperatorRoleEnforcementEnabled(cfg) ||
        requester.profileId === GATEWAY_OWNER_PROFILE_ID
      ) {
        return { owner: true, check: "checked" };
      }
      const role = resolveOperatorRolePolicyForAssignment(
        requester.profileId,
        profile.assignedRole,
        cfg,
        profile.githubLogin,
      );
      const admin = operatorScopeSatisfied("operator.admin", role?.scopes ?? []);
      return { owner: false, check: admin ? "unverified" : "checked" };
    }
    case "channel": {
      const { channel, accountId, senderId } = requester.requester;
      if (isConfiguredCommandOwner(cfg, { channel, accountId, senderId })) {
        return { owner: true, check: "checked" };
      }
      const linkable = Boolean(
        isNamedOperatorRoleEnforcementEnabled(cfg) || cfg.gateway?.auth?.identityScopes,
      );
      return { owner: false, check: linkable ? "unverified" : "checked" };
    }
    case "operator-source": {
      const { profileId, scopes, authPolicy, openclawIdPrincipal, participationCeiling } =
        requester.source.snapshot;
      if (!operatorScopeSatisfied("operator.admin", scopes)) {
        return { owner: false, check: "checked" };
      }
      const identity = authPolicy?.verifiedIdentity;
      const identityScopes = cfg.gateway?.auth?.identityScopes;
      if (
        profileId !== ownerProfileId ||
        openclawIdPrincipal ||
        participationCeiling ||
        (identity &&
          !operatorScopeSatisfied(
            "operator.admin",
            resolveIdentityOperatorScopes(identity, identityScopes),
          ))
      ) {
        return { owner: false, check: "unverified" };
      }
      const current = checkRequesterOwnerReadOnly(
        cfg,
        { kind: "profile", profileId },
        profile,
        ownerProfileId,
      );
      return typeof profile === "object" && current.check === "unverified"
        ? { owner: true, check: "checked" }
        : current;
    }
  }
  return { owner: false, check: "unverified" };
}

function readRequester(job: CronStoredJob): ScheduledRequesterRef | undefined {
  try {
    return resolveScheduledRequester(job);
  } catch {
    return undefined;
  }
}

function resolveCliBackend(cfg: OpenClawConfig, agentId: string, job: CronStoredJob) {
  if (job.payload.kind !== "agentTurn") {
    return undefined;
  }
  const selection = {
    cfg,
    agentId,
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  };
  const fallback = resolveDefaultModelForAgent(selection);
  const ref = job.payload.model
    ? resolveModelRefFromString({
        ...selection,
        raw: job.payload.model,
        defaultProvider: fallback?.provider ?? DEFAULT_PROVIDER,
      })?.ref
    : fallback;
  if (!ref) {
    return undefined;
  }
  if (isCliProvider(ref.provider, cfg)) {
    return ref.provider;
  }
  return resolveCliRuntimeExecutionProvider({
    cfg,
    agentId,
    provider: ref.provider,
    modelId: ref.model,
  });
}

async function readParentEntry(cfg: OpenClawConfig, agentId: string, sessionKey: string) {
  return readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    readConsistency: "latest",
  });
}

async function reviewJob(
  report: ScheduledContextReport,
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  job: CronStoredJob,
): Promise<void> {
  const agentId = tryResolveCronJobEffectiveAgentId(job, tryResolveAmbientOwnerAgentId(cfg));
  if (!agentId) {
    return;
  }
  const actor = job.createdActor;
  const profile =
    actor?.type === "human" && actor.id ? await readCreatorProfile(env, actor.id) : undefined;
  const parent = scheduledParentOf(job, agentId);
  let entry: SessionEntry | undefined;
  let parentRow;
  let owner: OwnerResult = { owner: undefined, check: "not-needed" };
  if (parent) {
    entry = await readParentEntry(cfg, parent.agentId, parent.sessionKey);
    parentRow = parentRowFactsFromEntry(entry);
  }
  const requester = parent || job.operatorSource ? readRequester(job) : undefined;
  if (requester) {
    const requesterProfileId =
      requester.kind === "operator-source"
        ? requester.source.snapshot.profileId
        : requester.kind === "profile"
          ? requester.profileId
          : undefined;
    const requesterProfile =
      requesterProfileId && requesterProfileId !== (actor?.type === "human" ? actor.id : undefined)
        ? await readCreatorProfile(env, requesterProfileId)
        : profile;
    owner = checkRequesterOwnerReadOnly(cfg, requester, requesterProfile, job.ownerProfileId);
  }
  const runSessionKey =
    job.sessionTarget === "main"
      ? resolveAgentMainSessionKey({ cfg, agentId })
      : (resolveCronSessionTargetSessionKey(job.sessionTarget) ??
        `agent:${agentId}:cron:${job.id}:run:doctor`);
  const facts = assembleScheduledAdmissionFacts(
    {
      cfg,
      job,
      trigger: "cron",
      runId: "doctor",
      agentId,
      runSessionKey,
      toolsAllow: resolveCronRunToolsAllow(job),
      creatorRoleSandbox: creatorRoleSandbox(cfg, job, profile),
    },
    parentRow,
    owner.owner,
  );
  classifyScheduledJob(report, {
    job,
    facts,
    result: buildScheduledExecutionContext(job, facts),
    ownerCheck: owner.check,
    ...(entry?.sessionId
      ? { parentChat: { chatType: entry.chatType, spawned: entry.spawnedBy !== undefined } }
      : {}),
    ...withCliBackend(resolveCliBackend(cfg, agentId, job)),
  });
}

function withCliBackend(cliBackend: string | undefined) {
  return cliBackend ? { cliBackend } : {};
}

async function collectScheduledContextReport(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<ScheduledContextReport> {
  const env = params.env ?? process.env;
  const report = emptyScheduledContextReport();
  const inventory = await inspectCronJobsForDoctor({ env });
  for (const row of inventory.jobs) {
    const job =
      row.invalidReason || !row.definition
        ? null
        : rowToCronJob(
            { job_id: row.id, state_json: "{}", runtime_updated_at_ms: null, updated_at: 0 },
            row.definition,
          );
    if (!job) {
      continue;
    }
    try {
      await reviewJob(report, params.cfg, env, job);
    } catch (error) {
      report.failed.push({
        job: { id: job.id, name: job.name?.trim() || job.id, enabled: job.enabled },
        reason: formatErrorMessage(error),
      });
    }
  }
  return report;
}

export async function noteScheduledContextReport(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  let text: string | null;
  try {
    text = formatScheduledContextReport(await collectScheduledContextReport(params));
  } catch (error) {
    text = `Scheduled-run access review could not read stored automations: ${formatErrorMessage(error)}`;
  }
  if (text) {
    note(text, "Cron");
  }
}
