import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import type { TurnGrant } from "../agents/admitted-run-operator-authority.types.js";
import { KNOWLEDGE_CONVERSATION_SCRIBE } from "../agents/knowledge-scribe-scope.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { CronAuthenticatedChannelRequester } from "../gateway/cron-creator-authority-grant.types.js";
import {
  decodeGatewayOperatorRecoverySource,
  type RestartRecoveryOperatorSource,
} from "../gateway/operator-run-recovery-source.codec.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveCronRunAdmissionSource } from "./run-authority.js";
import type { CronRuntimeAuthority } from "./runtime-authority.js";
import {
  type CronScheduledToolCallerOrigin,
  type CronScheduledToolPolicy,
  type CronToolsAllowExecTarget,
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import type { CronStoredJob } from "./types.js";

type ScheduledIngress = "webhook" | "plugin-hook" | "channel-join";

type ScheduledParentLink = Readonly<{ agentId: string; sessionKey: string }>;

type ScheduledParentRef = ScheduledParentLink &
  Readonly<{ sessionId: string; lifecycleRevision?: string }>;

export type ScheduledRequesterRef =
  | Readonly<{ kind: "operator-source"; source: RestartRecoveryOperatorSource }>
  | Readonly<{ kind: "channel"; requester: CronAuthenticatedChannelRequester; profileId?: string }>
  | Readonly<{ kind: "profile"; profileId: string }>
  | Readonly<{ kind: "unknown" }>;

type ParentlessScheduledPrincipal =
  | Readonly<{ kind: "unbound-parent"; parent: ScheduledParentLink }>
  | Readonly<{ kind: "operator"; basis: "trusted-policy" | "unlinked-legacy" | "operator-source" }>
  | Readonly<{ kind: "ingress"; ingress: ScheduledIngress }>;

type ScheduledPrincipal =
  | Readonly<{ kind: "parent"; parent: ScheduledParentRef; requester: ScheduledRequesterRef }>
  | ParentlessScheduledPrincipal;

type StoredScheduledPrincipal =
  | Readonly<{ kind: "parent"; parent: ScheduledParentLink; requester: ScheduledRequesterRef }>
  | ParentlessScheduledPrincipal;

type ScheduledPlacement = "child" | "in-session" | "detached";

type ScheduledAuthority = Readonly<{
  owner: boolean;
  basis:
    | "operator-source"
    | "channel-owner"
    | "profile-role"
    | "trusted-policy"
    | "legacy"
    | "none";
  admissionSource?: NonNullable<AdmittedRunContext["admissionSource"]>;
}>;

type ScheduledAutomationsScope =
  | Readonly<{ scope: "self"; jobId: string }>
  | Readonly<{ scope: "self-and-parent-wake"; jobId: string; parentSessionKey: string }>
  | Readonly<{ scope: "none" }>;

type ScheduledToolPolicy = Readonly<{
  allow?: readonly string[];
  policy?: CronScheduledToolPolicy;
  callerOrigin: CronScheduledToolCallerOrigin;
  execTarget?: CronToolsAllowExecTarget;
  sessionReadAgentOnly?: true;
  automations: ScheduledAutomationsScope;
}>;

type ScheduledResourceScopes = Readonly<{
  memory:
    | Readonly<{ source: "parent"; parent: ScheduledParentRef; owner: boolean }>
    | Readonly<{ source: "run-session" }>;
  boardSessionKey: string;
  mediaSessionKey: string;
  eventTargetSessionKey: string;
  workspace:
    | Readonly<{ source: "parent-row"; dir: string; cwd?: string; worktreePath?: string }>
    | Readonly<{ source: "run-session" }>;
  fileScope: "root" | "session";
  bootstrap: "cron-allowlist" | "default";
  sandbox: Readonly<{
    required: boolean;
    basis: readonly ("agent-config" | "creator-role" | "parent-row")[];
  }>;
  execHost?: CronToolsAllowExecTarget;
  messageAccounts: Readonly<{
    ownerAccountId?: string;
    channelRequester?: CronAuthenticatedChannelRequester;
  }>;
  delivery: Readonly<{ sourceConversation?: CronStoredJob["sourceConversation"] }>;
}>;

type ScheduledInferenceAccount =
  | Readonly<{ kind: "runtime"; authority: CronRuntimeAuthority }>
  | Readonly<{ kind: "runtime-recovery-required" }>
  | Readonly<{ kind: "none" }>;

export type ScheduledExecutionFacts = Readonly<{
  version: 1;
  jobId: string;
  systemDeclaration?: string;
  occurrence: Readonly<{ runId: string; executionRevision: string }>;
  principal: ScheduledPrincipal;
  placement: ScheduledPlacement;
  authority: ScheduledAuthority;
  toolPolicy: ScheduledToolPolicy;
  resources: ScheduledResourceScopes;
  inference: ScheduledInferenceAccount;
}>;

type ScheduledParentRowFacts = Readonly<{ missing: true }> | LiveScheduledParentRow;

type LiveScheduledParentRow = Readonly<{
  missing?: false;
  sessionId: string;
  lifecycleRevision?: string;
  archived: boolean;
  workspaceDir?: string;
  cwd?: string;
  worktree?: Readonly<{ path: string; exists: boolean }>;
  sandboxRequired: boolean;
}>;

export type ScheduledAdmissionFacts = Readonly<{
  trigger: "cron" | "event";
  ingress?: ScheduledIngress;
  occurrence: Readonly<{ runId: string; executionRevision: string }>;
  agentId: string;
  runSessionKey: string;
  agentMainSessionKey: string;
  agentSandboxMode: "off" | "non-main" | "all";
  creatorRoleSandbox?: "required";
  resolvedToolsAllow?: readonly string[];
  parentRow?: ScheduledParentRowFacts;
  requesterCheck?: Readonly<{ owner: boolean }>;
  operatorGrant?: Pick<TurnGrant, "owner">;
}>;

type ScheduledParentUnavailableReason = "removed" | "archived" | "worktree-missing";

export type ScheduledExecutionContextResult =
  | Readonly<{ status: "ready"; facts: ScheduledExecutionFacts }>
  | Readonly<{
      status: "pause";
      reason: ScheduledParentUnavailableReason;
      parentSessionKey: string;
      worktreePath?: string;
    }>
  | Readonly<{ status: "fail"; error: string }>;

type BuilderJob = Pick<
  CronStoredJob,
  | "id"
  | "declarationKey"
  | "sessionKey"
  | "sessionTarget"
  | "owner"
  | "scheduledToolPolicy"
  | "payload"
  | "operatorSource"
  | "sourceConversation"
  | "ownerProfileId"
  | "createdActor"
  | "toolsAllowProvenance"
  | "toolsAllowExecTarget"
  | "runtimeAuthority"
  | "runtimeAuthorityRecoveryRequired"
>;

export function resolveScheduledRequester(
  job: Pick<
    CronStoredJob,
    "operatorSource" | "toolsAllowProvenance" | "createdActor" | "ownerProfileId"
  >,
): ScheduledRequesterRef {
  if (job.operatorSource) {
    return {
      kind: "operator-source",
      source: decodeGatewayOperatorRecoverySource(job.operatorSource.source),
    };
  }
  const profileId = job.ownerProfileId ?? profileIdOf(job.createdActor);
  const channelRequester = job.toolsAllowProvenance?.channelRequester;
  if (channelRequester) {
    return { kind: "channel", requester: channelRequester, ...(profileId ? { profileId } : {}) };
  }
  return profileId ? { kind: "profile", profileId } : { kind: "unknown" };
}

function profileIdOf(actor: SessionCreatedActor | undefined) {
  return actor?.type === "human" && actor.source === "profile" ? actor.id : undefined;
}

function parentLink(sessionKey: string, fallbackAgentId: string): ScheduledParentLink {
  return { agentId: parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId, sessionKey };
}

export function resolveScheduledPrincipal(
  job: BuilderJob,
  facts: Pick<ScheduledAdmissionFacts, "trigger" | "ingress" | "agentId">,
): StoredScheduledPrincipal | { error: string } {
  if (facts.trigger === "event") {
    return facts.ingress
      ? { kind: "ingress", ingress: facts.ingress }
      : { error: "event-triggered runs must name their ingress" };
  }
  if (job.operatorSource) {
    let source: RestartRecoveryOperatorSource;
    try {
      source = decodeGatewayOperatorRecoverySource(job.operatorSource.source);
    } catch {
      return {
        error:
          "stored operator source is invalid. Recreate the automation from a chat that still has access.",
      };
    }
    const parent = source.kind === "gateway" ? job.sourceConversation : source;
    if (!parent) {
      return { kind: "operator", basis: "operator-source" };
    }
    return {
      kind: "parent",
      parent:
        source.kind === "gateway"
          ? parentLink(parent.sessionKey, source.agentId)
          : { agentId: source.agentId, sessionKey: source.sessionKey },
      requester: { kind: "operator-source", source },
    };
  }
  const source = job.sourceConversation;
  if (source) {
    return {
      kind: "parent",
      parent: parentLink(source.sessionKey, facts.agentId),
      requester: resolveScheduledRequester(job),
    };
  }
  const policy = job.scheduledToolPolicy;
  const runsInSession =
    job.sessionTarget === "main" || Boolean(resolveCronSessionTargetSessionKey(job.sessionTarget));
  const parentKey =
    (policy?.mode === "account" ? policy.ownerSessionKey : undefined) ??
    job.owner?.sessionKey ??
    (runsInSession ? undefined : job.sessionKey);
  if (parentKey && policy?.mode !== "trusted") {
    return { kind: "unbound-parent", parent: parentLink(parentKey, facts.agentId) };
  }
  return {
    kind: "operator",
    basis: policy?.mode === "trusted" ? "trusted-policy" : "unlinked-legacy",
  };
}

export function classifyScheduledParent(
  row: ScheduledParentRowFacts,
): "removed" | "archived" | LiveScheduledParentRow {
  if (row.missing) {
    return "removed";
  }
  return row.archived ? "archived" : row;
}

function resolveAuthority(
  job: BuilderJob,
  principal: ScheduledPrincipal,
  facts: ScheduledAdmissionFacts,
): ScheduledAuthority {
  const admissionSource = facts.trigger === "cron" ? resolveCronRunAdmissionSource(job) : undefined;
  const withSource = (owner: boolean, basis: ScheduledAuthority["basis"]): ScheduledAuthority => ({
    owner,
    basis,
    ...(admissionSource ? { admissionSource } : {}),
  });
  if (facts.trigger === "cron" && facts.operatorGrant) {
    return withSource(facts.operatorGrant.owner, "operator-source");
  }
  if (facts.trigger === "cron" && job.operatorSource) {
    return withSource(facts.requesterCheck?.owner === true, "operator-source");
  }
  if (facts.trigger === "cron") {
    const requester = resolveScheduledRequester(job);
    if (requester.kind === "unknown") {
      if (principal.kind === "parent") {
        return job.scheduledToolPolicy?.mode === "trusted"
          ? withSource(true, "trusted-policy")
          : withSource(false, "none");
      }
    } else {
      const owner = facts.requesterCheck?.owner === true;
      const basis =
        requester.kind === "operator-source"
          ? "operator-source"
          : requester.kind === "channel"
            ? "channel-owner"
            : "profile-role";
      return withSource(owner, owner ? basis : "none");
    }
  }
  if (principal.kind === "unbound-parent" || principal.kind === "operator") {
    return withSource(true, "legacy");
  }
  return withSource(false, "none");
}

function resolvePlacement(job: BuilderJob, principal: ScheduledPrincipal): ScheduledPlacement {
  if (job.sessionTarget === "main" || resolveCronSessionTargetSessionKey(job.sessionTarget)) {
    return "in-session";
  }
  return principal.kind === "parent" ? "child" : "detached";
}

function resolveAutomationsScope(
  job: BuilderJob,
  principal: ScheduledPrincipal,
  authority: ScheduledAuthority,
  allow: readonly string[] | undefined,
): ScheduledAutomationsScope {
  if (!isRuntimeToolAllowed(AUTOMATIONS_TOOL_NAME, allow)) {
    return { scope: "none" };
  }
  if (principal.kind === "parent" && authority.owner) {
    return {
      scope: "self-and-parent-wake",
      jobId: job.id,
      parentSessionKey: principal.parent.sessionKey,
    };
  }
  return { scope: "self", jobId: job.id };
}

function resolveInference(job: BuilderJob): ScheduledInferenceAccount {
  if (job.runtimeAuthority) {
    return { kind: "runtime", authority: job.runtimeAuthority };
  }
  if (job.runtimeAuthorityRecoveryRequired) {
    return { kind: "runtime-recovery-required" };
  }
  return { kind: "none" };
}

function bindScheduledParent(
  resolved: StoredScheduledPrincipal,
  row: ScheduledParentRowFacts | undefined,
):
  | { principal: ScheduledPrincipal; liveRow?: LiveScheduledParentRow }
  | Extract<ScheduledExecutionContextResult, { status: "fail" | "pause" }> {
  if (resolved.kind !== "parent") {
    return { principal: resolved };
  }
  if (!row) {
    return { status: "fail", error: "parent session facts are required for a parent-linked job" };
  }
  const live = classifyScheduledParent(row);
  if (typeof live === "string") {
    return { status: "pause", reason: live, parentSessionKey: resolved.parent.sessionKey };
  }
  const parent = {
    ...resolved.parent,
    sessionId: live.sessionId,
    ...(live.lifecycleRevision ? { lifecycleRevision: live.lifecycleRevision } : {}),
  };
  return { principal: { ...resolved, parent }, liveRow: live };
}

export function buildScheduledExecutionContext(
  job: BuilderJob,
  facts: ScheduledAdmissionFacts,
): ScheduledExecutionContextResult {
  const resolved = resolveScheduledPrincipal(job, facts);
  if ("error" in resolved) {
    return { status: "fail", error: resolved.error };
  }
  const bound = bindScheduledParent(resolved, facts.parentRow);
  if ("status" in bound) {
    return bound;
  }
  const { principal, liveRow } = bound;
  if (liveRow?.worktree && !liveRow.worktree.exists && principal.kind === "parent") {
    return {
      status: "pause",
      reason: "worktree-missing",
      parentSessionKey: principal.parent.sessionKey,
      worktreePath: liveRow.worktree.path,
    };
  }

  const placement = resolvePlacement(job, principal);
  const authority = resolveAuthority(job, principal, facts);
  const allow =
    facts.resolvedToolsAllow ??
    (job.payload.kind === "agentTurn" ? job.payload.toolsAllow : undefined);
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.kind === "agentTurn" ? job.payload.toolsAllow : undefined,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  const childOfParent = principal.kind === "parent" && placement === "child";
  const detached = placement === "detached";
  const systemDeclaration =
    detached &&
    principal.kind === "operator" &&
    authority.admissionSource === "operator-schedule" &&
    !job.createdActor &&
    !job.ownerProfileId
      ? job.declarationKey
      : undefined;
  const resourceSessionKey = childOfParent ? principal.parent.sessionKey : facts.runSessionKey;

  const sandboxBasis: ("agent-config" | "creator-role" | "parent-row")[] = [];
  if (
    facts.agentSandboxMode === "all" ||
    (facts.agentSandboxMode === "non-main" && facts.runSessionKey !== facts.agentMainSessionKey)
  ) {
    sandboxBasis.push("agent-config");
  }
  if (facts.creatorRoleSandbox === "required") {
    sandboxBasis.push("creator-role");
  }
  if (liveRow?.sandboxRequired) {
    sandboxBasis.push("parent-row");
  }

  const channelRequester = job.toolsAllowProvenance?.channelRequester;
  const ownerAccountId = policy?.mode === "account" ? policy.ownerAccountId : undefined;
  let memory: ScheduledResourceScopes["memory"] = { source: "run-session" };
  if (principal.kind === "parent") {
    memory = { source: "parent", parent: principal.parent, owner: authority.owner };
  } else if (principal.kind === "unbound-parent" && detached && facts.parentRow) {
    const live = classifyScheduledParent(facts.parentRow);
    if (typeof live !== "string") {
      memory = {
        source: "parent",
        parent: {
          ...principal.parent,
          sessionId: live.sessionId,
          ...(live.lifecycleRevision ? { lifecycleRevision: live.lifecycleRevision } : {}),
        },
        owner:
          resolveScheduledRequester(job).kind === "unknown"
            ? authority.owner
            : facts.requesterCheck?.owner === true,
      };
    }
  }

  return {
    status: "ready",
    facts: {
      version: 1,
      jobId: job.id,
      ...(systemDeclaration ? { systemDeclaration } : {}),
      occurrence: facts.occurrence,
      principal,
      placement,
      authority,
      toolPolicy: {
        ...(allow ? { allow } : {}),
        ...(policy ? { policy } : {}),
        callerOrigin: normalizeCronScheduledToolCallerOrigin(
          job.toolsAllowProvenance?.callerOrigin,
        ),
        ...(job.toolsAllowExecTarget ? { execTarget: job.toolsAllowExecTarget } : {}),
        ...(job.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE
          ? { sessionReadAgentOnly: true }
          : {}),
        automations: resolveAutomationsScope(job, principal, authority, allow),
      },
      resources: {
        memory,
        boardSessionKey: resourceSessionKey,
        mediaSessionKey: resourceSessionKey,
        eventTargetSessionKey: detached ? facts.agentMainSessionKey : resourceSessionKey,
        workspace:
          childOfParent && liveRow?.workspaceDir
            ? {
                source: "parent-row",
                dir: liveRow.workspaceDir,
                ...(liveRow.cwd ? { cwd: liveRow.cwd } : {}),
                ...(liveRow.worktree ? { worktreePath: liveRow.worktree.path } : {}),
              }
            : { source: "run-session" },
        fileScope: placement === "in-session" ? "session" : "root",
        bootstrap: detached ? "cron-allowlist" : "default",
        sandbox: { required: sandboxBasis.length > 0, basis: sandboxBasis },
        ...(job.toolsAllowExecTarget ? { execHost: job.toolsAllowExecTarget } : {}),
        messageAccounts: {
          ...(ownerAccountId ? { ownerAccountId } : {}),
          ...(channelRequester ? { channelRequester } : {}),
        },
        delivery: job.sourceConversation ? { sourceConversation: job.sourceConversation } : {},
      },
      inference: resolveInference(job),
    },
  };
}
