import { formatCliCommand } from "../../../cli/command-format.js";
import {
  compareScheduledDecisions,
  type ScheduledDivergence,
} from "../../../cron/execution-context-projection.js";
import type {
  ScheduledAdmissionFacts,
  ScheduledExecutionContextResult,
} from "../../../cron/execution-context.js";
import type { CronStoredJob } from "../../../cron/types.js";
import { countLabel as pluralize } from "../../doctor-state-integrity-format.js";

type JobRef = Readonly<{ id: string; name: string; enabled: boolean }>;

type LostField = ScheduledDivergence["changes"][number];

export type ScheduledOwnerCheck = "checked" | "unverified" | "not-needed";

export type ScheduledLoss = {
  job: JobRef;
  fields: LostField[];
  ownerCheck: ScheduledOwnerCheck;
  owner?: boolean;
  ownerScopeLimit?: boolean;
  missingRequester?: boolean;
};

export type ScheduledContextReport = {
  losses: ScheduledLoss[];
  pauses: Array<{
    job: JobRef;
    parentSessionKey: string;
    cause: "removed" | "archived";
  }>;
  unbound: Array<{ job: JobRef; parentSessionKey: string }>;
  runtimeOwner: Array<{ job: JobRef; cliBackend: string }>;
  missingChatType: Array<{ job: JobRef; parentSessionKey: string }>;
  failed: Array<{ job: JobRef; reason: string }>;
};

export function emptyScheduledContextReport(): ScheduledContextReport {
  return {
    losses: [],
    pauses: [],
    unbound: [],
    runtimeOwner: [],
    missingChatType: [],
    failed: [],
  };
}

export type ScheduledJobObservation = {
  job: CronStoredJob;
  facts: ScheduledAdmissionFacts;
  result: ScheduledExecutionContextResult;
  ownerCheck: ScheduledOwnerCheck;
  owner?: boolean;
  ownerScopeLimit?: boolean;
  missingRequester?: boolean;
  parentChat?: Readonly<{ chatType?: string; spawned: boolean }>;
  cliBackend?: string;
};

function jobRef(job: CronStoredJob): JobRef {
  return { id: job.id, name: job.name?.trim() || job.id, enabled: job.enabled };
}

export function classifyScheduledJob(
  report: ScheduledContextReport,
  observation: ScheduledJobObservation,
): void {
  const { job, facts, result } = observation;
  const ref = jobRef(job);
  const runsCommand = job.payload.kind === "command";
  const usesContext = Boolean(job.trigger) || (!runsCommand && job.sessionTarget !== "main");
  if (result.status === "pause") {
    if (!runsCommand) {
      report.pauses.push({
        job: ref,
        parentSessionKey: result.parentSessionKey,
        cause: result.reason,
      });
    }
    return;
  }
  if (!usesContext) {
    return;
  }
  if (result.status === "fail") {
    report.failed.push({ job: ref, reason: result.error });
    return;
  }
  const { principal, authority } = result.facts;
  if (principal.kind === "unbound-parent") {
    report.unbound.push({ job: ref, parentSessionKey: principal.parent.sessionKey });
  }
  const lost = compareScheduledDecisions(job, facts, result).changes.filter(
    (change) => change.label === "loss",
  );
  if (lost.length > 0) {
    report.losses.push({
      job: ref,
      fields: lost,
      ownerCheck: observation.ownerCheck,
      ...(observation.owner !== undefined ? { owner: observation.owner } : {}),
      ...(observation.ownerScopeLimit ? { ownerScopeLimit: true } : {}),
      ...(observation.missingRequester ? { missingRequester: true } : {}),
    });
  }
  if (observation.cliBackend && authority.owner) {
    report.runtimeOwner.push({ job: ref, cliBackend: observation.cliBackend });
  }
  const parentChat = observation.parentChat;
  const { memory } = result.facts.resources;
  if (memory.source === "parent" && parentChat && !parentChat.spawned && !parentChat.chatType) {
    report.missingChatType.push({ job: ref, parentSessionKey: memory.parent.sessionKey });
  }
}

function label(job: JobRef) {
  return `${job.name} (${job.id})${job.enabled ? "" : " [disabled]"}`;
}

function describeLostField(change: LostField, entry: ScheduledLoss): string {
  switch (change.field) {
    case "ownerEmbedded":
      if (entry.ownerScopeLimit) {
        return "owner-only tools such as nodes and portal (the automation's recorded access limit does not include operator admin access). To do the work now, run the tools in an interactive owner turn; if you are not an owner, ask the Gateway owner";
      }
      if (entry.missingRequester) {
        return "owner-only tools such as nodes and portal (the automation has no recorded requester). To do the work now, run the tools in an interactive owner turn; if you are not an owner, ask the Gateway owner";
      }
      if (entry.ownerCheck === "checked" && entry.owner === false) {
        return "owner-only tools such as nodes and portal (the requester is not currently an owner). To do the work now, run the tools in an interactive owner turn; if you are not an owner, ask the Gateway owner";
      }
      return "owner-only tools such as nodes and portal (Doctor could not verify the requester's owner status offline; the Gateway checks it when the job starts; if the scheduled call is refused, run them in an interactive owner turn)";
    case "automations":
      return `automations tool (${String(change.legacy)} -> ${String(change.context)})`;
    case "sandbox":
      return "unsandboxed execution (the creating conversation requires a sandbox)";
    case "admissionSource":
      return "operator admission";
    case "automationsCli":
      return "unscoped automations tool on CLI backends (now limited to this automation, as on embedded runs)";
    case "requesterYield":
      return "sessions_yield (scheduled runs cannot wait for child sessions; the run must finish its turn)";
    default:
      return change.field;
  }
}

const PAUSE_CAUSE: Record<ScheduledContextReport["pauses"][number]["cause"], string> = {
  removed: "was removed",
  archived: "is archived",
};

function section(heading: string, lines: string[], footer?: string): string[] {
  return lines.length === 0 ? [] : [heading, ...lines, ...(footer ? [footer] : [])];
}

export function formatScheduledContextReport(report: ScheduledContextReport): string | null {
  const lines = [
    ...section(
      `${pluralize(report.losses.length, "automation")} will lose access at the next run:`,
      report.losses.map(
        (entry) =>
          `- ${label(entry.job)}: ${entry.fields
            .map((change) => describeLostField(change, entry))
            .join("; ")}${
            entry.ownerCheck === "unverified" &&
            !entry.fields.some((change) => change.field === "ownerEmbedded")
              ? " (Doctor could not verify the requester's owner status offline)"
              : ""
          }`,
      ),
    ),
    ...section(
      `${pluralize(report.pauses.length, "automation")} will pause at the next run because the conversation that created ${report.pauses.length === 1 ? "it" : "them"} is unavailable:`,
      report.pauses.map(
        (entry) =>
          `- ${label(entry.job)}: \`${entry.parentSessionKey}\` ${PAUSE_CAUSE[entry.cause]}`,
      ),
      `  Restore the conversation and run ${formatCliCommand("openclaw automations enable <id>")} after a pause, or recreate the automation from another conversation.`,
    ),
    ...section(
      `${pluralize(report.unbound.length, "automation")} ${report.unbound.length === 1 ? "is" : "are"} not bound to the conversation that created ${report.unbound.length === 1 ? "it" : "them"}:`,
      report.unbound.map(
        (entry) => `- ${label(entry.job)}: \`${entry.parentSessionKey}\` is recorded by key only`,
      ),
      "  Detached runs read the conversation's current memory; all runs keep their own board and workspace. Recreate one from its conversation to bind it.",
    ),
    ...section(
      `${pluralize(report.runtimeOwner.length, "automation")} ${report.runtimeOwner.length === 1 ? "runs" : "run"} on a CLI backend, where scheduled runs now get the owner-only tools embedded runs already had:`,
      report.runtimeOwner.map((entry) => `- ${label(entry.job)}: ${entry.cliBackend}`),
      "  Earlier versions gave these scheduled CLI runs no owner-only tools; both runtimes now read the same scheduled-run authority.",
    ),
    ...section(
      `${pluralize(report.missingChatType.length, "automation")} ${report.missingChatType.length === 1 ? "has" : "have"} a creating conversation with no stored chat type, so ${report.missingChatType.length === 1 ? "its" : "their"} runs get no conversation memory:`,
      report.missingChatType.map((entry) => `- ${label(entry.job)}: \`${entry.parentSessionKey}\``),
      "  A Doctor repair to record the chat type for these conversations is planned; nothing is changed here.",
    ),
    ...section(
      `${pluralize(report.failed.length, "automation")} could not be evaluated:`,
      report.failed.map((entry) => `- ${label(entry.job)}: ${entry.reason}`),
    ),
  ];
  if (lines.length === 0) {
    return null;
  }
  return ["Scheduled-run access review (read-only; nothing was changed).", ...lines].join("\n");
}
