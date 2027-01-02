import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import { resolveScheduledSenderBit } from "./execution-context-registry.js";
import type {
  ScheduledAdmissionFacts,
  ScheduledExecutionContextResult,
} from "./execution-context.js";
import { resolveCronRunAdmissionSource } from "./run-authority.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import type { CronStoredJob } from "./types.js";

type ScheduledDivergenceLabel =
  | "equal"
  | "gain-intended"
  | "gain-unexpected"
  | "loss"
  | "retarget"
  | "pause";

type ScheduledDecisionField =
  | "admissionSource"
  | "ownerEmbedded"
  | "ownerCli"
  | "automations"
  | "automationsCli"
  | "requesterYield"
  | "board"
  | "eventTarget"
  | "memory"
  | "workspace"
  | "sandbox"
  | "parentState";

type ScheduledOwnerSurface = "owner" | "non-owner" | "session-turn";

type ScheduledDecisionVector = Readonly<{
  admissionSource?: "operator-schedule" | "requester-schedule";
  ownerEmbedded: ScheduledOwnerSurface;
  ownerCli: ScheduledOwnerSurface;
  automations: "none" | "self" | "self-and-parent-wake";
  automationsCli: "none" | "self" | "self-and-parent-wake" | "session-turn";
  requesterYield: "offered" | "refused";
  board: string;
  eventTarget: string;
  memory: "run-session" | "parent-owner" | "parent-conversation";
  workspace: "run-session" | "parent-row";
  sandbox: boolean;
  parentState: "ready" | "pause";
}>;

type ProjectionJob = Pick<
  CronStoredJob,
  "sessionTarget" | "owner" | "scheduledToolPolicy" | "payload" | "toolsAllowProvenance"
>;

function projectLegacyDecisions(
  job: ProjectionJob,
  facts: ScheduledAdmissionFacts,
): ScheduledDecisionVector {
  const inSession = resolveCronSessionTargetSessionKey(job.sessionTarget) !== undefined;
  const sessionTurn = inSession || job.sessionTarget === "main";
  const allow = facts.resolvedToolsAllow;
  const automationsAllowed = isRuntimeToolAllowed(AUTOMATIONS_TOOL_NAME, allow);
  return {
    ...(facts.trigger === "cron" ? { admissionSource: resolveCronRunAdmissionSource(job) } : {}),
    ownerEmbedded: sessionTurn ? "session-turn" : "owner",
    ownerCli: sessionTurn ? "session-turn" : "non-owner",
    automations: !automationsAllowed ? "none" : "self",
    automationsCli: sessionTurn ? "session-turn" : "none",
    requesterYield: isCronSessionKey(facts.runSessionKey) ? "refused" : "offered",
    board: facts.runSessionKey,
    eventTarget: inSession ? facts.runSessionKey : facts.agentMainSessionKey,
    memory: "run-session",
    workspace: "run-session",
    sandbox:
      facts.agentSandboxMode === "all" ||
      (facts.agentSandboxMode === "non-main" &&
        facts.runSessionKey !== facts.agentMainSessionKey) ||
      facts.creatorRoleSandbox === "required",
    parentState: "ready",
  };
}

function projectContextDecisions(
  result: ScheduledExecutionContextResult,
  legacy: ScheduledDecisionVector,
): ScheduledDecisionVector | "pause" | "fail" {
  if (result.status === "pause") {
    return "pause";
  }
  if (result.status === "fail") {
    return "fail";
  }
  const { facts } = result;
  return {
    ...(facts.authority.admissionSource
      ? { admissionSource: facts.authority.admissionSource }
      : {}),
    ...projectContextOwner(result, legacy),
    ...projectContextAutomations(result, legacy),
    board: facts.resources.boardSessionKey,
    eventTarget: facts.resources.eventTargetSessionKey,
    memory:
      facts.resources.memory.source === "parent"
        ? facts.resources.memory.owner
          ? "parent-owner"
          : "parent-conversation"
        : "run-session",
    workspace: facts.resources.workspace.source,
    sandbox: facts.resources.sandbox.required,
    parentState: legacy.parentState,
  };
}

function projectContextOwner(
  result: ScheduledExecutionContextResult,
  legacy: ScheduledDecisionVector,
): Pick<ScheduledDecisionVector, "ownerEmbedded" | "ownerCli"> {
  const bit = resolveScheduledSenderBit(result);
  if (!bit) {
    return { ownerEmbedded: legacy.ownerEmbedded, ownerCli: legacy.ownerCli };
  }
  const surface = bit.senderIsOwner === false ? "non-owner" : "owner";
  return { ownerEmbedded: surface, ownerCli: surface };
}

function projectContextAutomations(
  result: Extract<ScheduledExecutionContextResult, { status: "ready" }>,
  legacy: ScheduledDecisionVector,
): Pick<ScheduledDecisionVector, "automations" | "automationsCli" | "requesterYield"> {
  const { facts } = result;
  const offered = facts.toolPolicy.automations.scope === "none" ? "none" : "self";
  if (facts.principal.kind === "ingress") {
    return {
      automations: offered,
      automationsCli: legacy.automationsCli,
      requesterYield: legacy.requesterYield,
    };
  }
  return { automations: offered, automationsCli: offered, requesterYield: "refused" };
}

const AUTOMATIONS_RANK: Record<ScheduledDecisionVector["automations"], number> = {
  none: 0,
  self: 1,
  "self-and-parent-wake": 2,
};

const INTENDED_GAINS = new Set<ScheduledDecisionField>(["memory", "workspace", "automations"]);
const RETARGETS = new Set<ScheduledDecisionField>(["board", "eventTarget"]);

function labelField(
  field: ScheduledDecisionField,
  legacy: ScheduledDecisionVector,
  context: ScheduledDecisionVector,
): ScheduledDivergenceLabel {
  const before = legacy[field];
  const after = context[field];
  if (before === after) {
    return "equal";
  }
  if (RETARGETS.has(field)) {
    return "retarget";
  }
  if (field === "ownerEmbedded" || field === "ownerCli") {
    if (after === "non-owner") {
      return "loss";
    }
    return field === "ownerCli" && legacy.ownerEmbedded === after
      ? "gain-intended"
      : "gain-unexpected";
  }
  if (field === "sandbox") {
    return after ? "loss" : "gain-unexpected";
  }
  if (field === "automations") {
    return AUTOMATIONS_RANK[context.automations] > AUTOMATIONS_RANK[legacy.automations]
      ? "gain-intended"
      : "loss";
  }
  if (field === "automationsCli") {
    if (before === "session-turn" || after === "none") {
      return "loss";
    }
    return after === legacy.automations ? "gain-intended" : "gain-unexpected";
  }
  if (field === "requesterYield") {
    return after === "refused" ? "loss" : "gain-unexpected";
  }
  if (field === "admissionSource") {
    return after === "operator-schedule" ? "gain-unexpected" : "loss";
  }
  return INTENDED_GAINS.has(field) ? "gain-intended" : "gain-unexpected";
}

export type ScheduledDivergence = Readonly<{
  status: "ready" | "pause" | "fail";
  labels: Readonly<Partial<Record<ScheduledDecisionField, ScheduledDivergenceLabel>>>;
  changes: ReadonlyArray<
    Readonly<{
      field: ScheduledDecisionField;
      legacy: unknown;
      context: unknown;
      label: ScheduledDivergenceLabel;
    }>
  >;
  reason?: string;
}>;

const FIELDS: readonly ScheduledDecisionField[] = [
  "admissionSource",
  "ownerEmbedded",
  "ownerCli",
  "automations",
  "automationsCli",
  "requesterYield",
  "board",
  "eventTarget",
  "memory",
  "workspace",
  "sandbox",
];

export function compareScheduledDecisions(
  job: ProjectionJob,
  facts: ScheduledAdmissionFacts,
  result: ScheduledExecutionContextResult,
): ScheduledDivergence {
  const legacy = projectLegacyDecisions(job, facts);
  const context = projectContextDecisions(result, legacy);
  if (context === "pause" || context === "fail") {
    return {
      status: context,
      labels: context === "pause" ? { parentState: "pause" } : {},
      changes: [],
      ...(result.status === "pause"
        ? { reason: `${result.reason}: ${result.parentSessionKey}` }
        : result.status === "fail"
          ? { reason: result.error }
          : {}),
    };
  }
  const labels: Partial<Record<ScheduledDecisionField, ScheduledDivergenceLabel>> = {};
  const changes: Array<ScheduledDivergence["changes"][number]> = [];
  for (const field of FIELDS) {
    const label = labelField(field, legacy, context);
    labels[field] = label;
    if (label !== "equal") {
      changes.push({ field, legacy: legacy[field], context: context[field], label });
    }
  }
  return { status: "ready", labels, changes };
}
