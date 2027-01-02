import { Type } from "typebox";
import {
  attachInternalToolResultAcknowledgement,
  internalRunsAfterOtherCalls,
} from "../../../packages/agent-core/src/internal-hooks.js";
import { getAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { bindAgentToolExecutionLocation } from "../agent-tool-metadata.js";
import type { UnsettledRequesterChild } from "../subagents/registry/subagent-registry-requester-yield.js";
import { normalizeToolPolicyName } from "../tool-policy-shared.js";
import { readToolResultDetails, readToolResultStatus } from "../tool-result-error.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readToolStringParam } from "./common.js";

const NO_PENDING_CHILD_COMPLETION_MESSAGE =
  "Nothing is pending that can resume this session: no child completion, background command with a completion notifier, or registered wake source. This call did not end or pause your turn. Reply to the user now. If work is unfinished, continue it or start the work you intended to wait for before yielding.";

const WAIT_FOR_NOT_APPLIED_NOTE =
  'waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them. Your requester did not get the acknowledgment; put any question in your final reply.';

const QUESTION_REGISTERED_NOTE =
  "Your requester gets the acknowledgment as your question. Your commands keep running; the answer or the next command or child result resumes you, whichever comes first. Do not ask again if a result comes first.";

const ACKNOWLEDGMENT_REQUIRED_NOTE =
  "The user is still waiting for a visible reply. This call did not end your turn. If you still need to wait, call sessions_yield again with a brief acknowledgment. Otherwise, reply to the user now.";

const EXEC_EXITED_MESSAGE =
  "Your background command already exited. This call did not end your turn. Use the results and continue. If you still need to wait for a child or another command, call sessions_yield again.";

export type SessionsYieldRuntimeClaim =
  | boolean
  | { pendingChildren: readonly UnsettledRequesterChild[] };
export type SessionsYieldClaimResult =
  | SessionsYieldRuntimeClaim
  | { schedulerOwned: true }
  | { resumesInPlace: true }
  | { execWakeArmed: true; childCompletionClaimed?: true; questionRegistered?: true }
  | { messageWaitRegistered: boolean }
  | {
      exitedExecs: readonly { text: string; details: object; acknowledge: () => void }[];
    }
  | { error: string };
export type SessionsYieldIntent = { waitFor?: "message"; acknowledgment?: string };
export type SessionsYieldCallback = (
  message: string,
  acknowledgment?: string,
  messageWaitRegistered?: boolean,
  options?: {
    conditional?: true;
    terminal?: import("../agent-tools.abort.js").ToolTurnHandoff;
    resumesInPlace?: true;
    execWakeArmed?: true;
  },
) => Promise<void> | void;

function hasResumingPendingChild(children: readonly unknown[]): boolean {
  return children.some(
    (child) =>
      typeof child === "object" &&
      child !== null &&
      Reflect.get(child, "wakeArmed") === true &&
      Reflect.get(child, "state") !== "paused",
  );
}

export function isResumingAlreadyPendingSessionsYieldResult(
  toolName: string,
  result: unknown,
): boolean {
  if (
    normalizeToolPolicyName(toolName) !== "sessions_yield" ||
    readToolResultStatus(result) !== "already_pending"
  ) {
    return false;
  }
  const children = readToolResultDetails(result)?.pendingChildren;
  return Array.isArray(children) && hasResumingPendingChild(children);
}

function describePendingChild(child: UnsettledRequesterChild): string {
  const name = child.label ? `${child.label} (${child.childSessionKey})` : child.childSessionKey;
  const started =
    typeof child.startedAt === "number"
      ? `, started ${new Date(child.startedAt).toISOString()}`
      : "";
  return `${name}, ${child.state}${started}`;
}

function describeChildCount(count: number): string {
  return `${count} ${count === 1 ? "child session" : "child sessions"}`;
}

function formatPendingChildrenMessage(children: readonly UnsettledRequesterChild[]): string {
  const paused = children.filter((child) => child.state === "paused");
  const active = children.filter((child) => child.state !== "paused");
  const parts: string[] = [];
  if (active.length > 0) {
    const childrenWithWake = active.map(
      (child) =>
        `${describePendingChild(child)} (${child.wakeArmed ? "wake registered" : "no wake registered"})`,
    );
    parts.push(
      `This session already spawned ${describeChildCount(active.length)}: ${childrenWithWake.join("; ")}. Do not re-spawn, re-send, or poll. A registered wake does not confirm a parent turn or user notification.`,
    );
  }
  if (paused.length > 0) {
    parts.push(
      `${describeChildCount(paused.length)} spawned by an earlier turn of this session ${paused.length === 1 ? "is" : "are"} paused by ${paused.length === 1 ? "its" : "their"} own sessions_yield and will not complete until an incoming continuation arrives: ${paused.map(describePendingChild).join("; ")}. An authorized caller can send that continuation with sessions_send; owning a child does not grant that tool. Otherwise the work stays waiting.`,
    );
  }
  parts.push("This turn owns no new claim, so no yield is needed: end this turn normally.");
  return parts.join(" ");
}

const SessionsYieldToolSchema = Type.Object({
  waitFor: Type.Optional(
    Type.Literal("message", {
      description:
        "Only for a subagent with no pending children of its own that waits for its requester to send it a continuation, or asks it a question while its own background commands keep running. Omit when yielding for your own children: their completions resume this session. Does not send or schedule that message or submit a final result.",
    }),
  ),
  message: Type.Optional(
    Type.String({ description: "Private context for the resumed turn; not sent to the user." }),
  ),
  acknowledgment: Type.Optional(
    Type.String({
      description:
        "Optional brief waiting status shown to the user (never a blocking question); put answers in normal assistant text. With waitFor, your requester receives it: put your question here.",
    }),
  ),
});

const OrchestratorYieldSchema = Type.Object({
  message: SessionsYieldToolSchema.properties.message,
  acknowledgment: Type.Optional(
    Type.String({
      description: "Optional brief waiting status shown to the user as your message.",
    }),
  ),
});

const afterOtherCalls = { [internalRunsAfterOtherCalls]: true };

export function createSessionsYieldTool(opts?: {
  orchestrator?: boolean;
  sessionId?: string;
  claimYield?: (
    intent?: SessionsYieldIntent,
  ) => SessionsYieldClaimResult | Promise<SessionsYieldClaimResult>;
  claimAcknowledgmentGate?: (
    waitingForChild: boolean,
  ) => "required" | "already_requested" | undefined;
  onYield?: SessionsYieldCallback;
}): AnyAgentTool {
  const tool: AnyAgentTool = {
    label: "Yield",
    name: "sessions_yield",
    catalogMode: "direct-only",
    async: false,
    ...afterOtherCalls,
    description:
      "End this turn only to await already-started child or wake-armed background-command exits (call in a subsequent tool batch, never alongside exec/sessions_spawn). If nothing can resume you, reply now; this tool keeps your turn open. Return completed work normally. Does not message other sessions." +
      (opts?.orchestrator
        ? ""
        : ' Omit waitFor when yielding for your own children. Set waitFor:"message" only for an active subagent task waiting for its requester, not a new human conversation in a kept child session.') +
      " For background tools, follow their continuation instructions. Automation turns end here; the scheduler delivers child output under the job delivery policy. Collector runs require explicit collection instead.",
    parameters: opts?.orchestrator ? OrchestratorYieldSchema : SessionsYieldToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const message = readToolStringParam(params, "message") || "Turn yielded.";
      const acknowledgment = readToolStringParam(params, "acknowledgment") || undefined;
      const waitFor = readToolStringParam(params, "waitFor");
      if (waitFor !== undefined && waitFor !== "message") {
        return jsonResult({ status: "error", error: 'waitFor must be "message" when provided.' });
      }
      if (!opts?.sessionId) {
        return jsonResult({ status: "error", error: "No session context" });
      }
      if (!opts?.onYield) {
        return jsonResult({ status: "error", error: "Yield not supported in this context" });
      }
      if (getAgentToolExecutionContext()?.hasUnobservedAsyncToolResults) {
        return jsonResult({
          status: "deferred",
          message:
            "Earlier async tool results from this response arrive with this result. Use them, then yield again only if external work still requires waiting.",
        });
      }
      const claim = await opts.claimYield?.(
        waitFor ? { waitFor, ...(acknowledgment ? { acknowledgment } : {}) } : undefined,
      );
      if (typeof claim === "object" && "exitedExecs" in claim) {
        return attachInternalToolResultAcknowledgement(
          jsonResult({
            status: "exec_exited",
            message: EXEC_EXITED_MESSAGE,
            results: claim.exitedExecs.map((exec) => ({ ...exec.details, output: exec.text })),
          }),
          () => {
            for (const exec of claim.exitedExecs) {
              exec.acknowledge();
            }
          },
        );
      }
      if (typeof claim === "object" && "error" in claim) {
        return jsonResult({ status: "error", error: claim.error });
      }
      if (claim !== true && typeof claim !== "object") {
        return jsonResult({
          status: "nothing_pending",
          message:
            waitFor === "message"
              ? `No active native task registered this message wait. ${NO_PENDING_CHILD_COMPLETION_MESSAGE}`
              : NO_PENDING_CHILD_COMPLETION_MESSAGE,
        });
      }
      const pendingChildren =
        typeof claim === "object" && "pendingChildren" in claim ? claim.pendingChildren : undefined;
      const resumingPendingChild = pendingChildren && hasResumingPendingChild(pendingChildren);
      const acknowledgmentGate =
        !acknowledgment && (!pendingChildren || resumingPendingChild)
          ? opts.claimAcknowledgmentGate?.(
              claim === true || ("execWakeArmed" in claim && claim.childCompletionClaimed === true),
            )
          : undefined;
      if (acknowledgmentGate === "required") {
        return jsonResult({
          status: "acknowledgment_required",
          note: ACKNOWLEDGMENT_REQUIRED_NOTE,
        });
      }
      if (pendingChildren) {
        if (
          (acknowledgment || acknowledgmentGate === "already_requested") &&
          resumingPendingChild
        ) {
          await opts.onYield(message, acknowledgment, undefined);
          return jsonResult({
            status: "yielded",
            ...(acknowledgment ? { acknowledgment } : {}),
            pendingChildren,
          });
        }
        return jsonResult({
          status: "already_pending",
          message: formatPendingChildrenMessage(pendingChildren),
          pendingChildren,
        });
      }
      const messageWaitRegistered =
        typeof claim === "object" && "messageWaitRegistered" in claim
          ? claim.messageWaitRegistered
          : undefined;
      const resumesInPlace = typeof claim === "object" && "resumesInPlace" in claim;
      const requesterExecWake = typeof claim === "object" && "execWakeArmed" in claim;
      const execWakeArmed = resumesInPlace || requesterExecWake;
      await (execWakeArmed
        ? opts.onYield(message, acknowledgment, messageWaitRegistered, {
            ...(resumesInPlace ? { resumesInPlace: true as const } : {}),
            execWakeArmed: true,
          })
        : opts.onYield(message, acknowledgment, messageWaitRegistered));
      return jsonResult({
        status: "yielded",
        ...(acknowledgment ? { acknowledgment } : {}),
        ...(typeof claim === "object" && "schedulerOwned" in claim
          ? {
              note: "Turn ended. The scheduler delivers child output under the job's delivery policy.",
            }
          : typeof claim === "object" && "questionRegistered" in claim
            ? { note: QUESTION_REGISTERED_NOTE }
            : waitFor === "message" && (claim === true || requesterExecWake)
              ? { note: WAIT_FOR_NOT_APPLIED_NOTE }
              : {}),
      });
    },
  };
  if (!opts?.onYield) {
    bindAgentToolExecutionLocation(tool, {
      kind: "gateway",
      unavailableReason: "this run has no yield owner",
    });
  }
  return tool;
}
