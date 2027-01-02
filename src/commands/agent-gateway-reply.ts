import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readAcceptedRunWarning } from "../../packages/gateway-client/src/agent-run-warning.js";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  hasCompletionMessageSessionSpawn,
  type AcceptedSessionSpawn,
} from "../agents/accepted-session-spawn.js";
import type { EmbeddedAgentRunMeta } from "../agents/embedded-agent-runner/types.js";
import { formatCliJsonFailure, recordCliGatewayRunFailure } from "../cli/failure-output.js";
import { createCliProgress, type ProgressReporter } from "../cli/progress.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";

type AgentReplyPayloads = Array<{
  text?: string;
  mediaUrl?: string | null;
  mediaUrls?: string[];
  presentation?: unknown;
}>;

export type GatewayAgentResponse = {
  runId?: string;
  status?: string;
  summary?: string;
  error?: string;
  reason?: string;
  stopReason?: string;
  pendingInputId?: string;
  result?: {
    payloads?: AgentReplyPayloads;
    deliveryStatus?: unknown;
    meta?: EmbeddedAgentRunMeta;
    acceptedSessionSpawns?: readonly AcceptedSessionSpawn[];
  };
  deliveryStatus?: unknown;
};

function formatInFlightGatewayAgentMessage(response: GatewayAgentResponse): string {
  return response.runId
    ? `Agent run ${response.runId} is already in flight; not starting a duplicate run.`
    : "Agent run is already in flight; not starting a duplicate run.";
}

export function readAcceptedRunContext(payload: unknown) {
  const accepted = asOptionalRecord(payload);
  if (accepted?.status !== "accepted" && accepted?.status !== "in_flight") {
    return undefined;
  }
  return {
    runId: normalizeOptionalString(accepted.runId),
    sessionKey: normalizeOptionalString(accepted.sessionKey),
    sessionId: normalizeOptionalString(accepted.sessionId),
    agentId: normalizeOptionalString(accepted.agentId),
  };
}

export function formatGatewayAgentJsonEnvelope(reply: GatewayAgentResponse): object {
  const deliveryStatus = reply.result?.deliveryStatus;
  return deliveryStatus === undefined ? reply : { ...reply, deliveryStatus };
}

function printDeliveryFailure(
  reply: GatewayAgentResponse,
  channel: string | undefined,
  runtime: RuntimeEnv,
) {
  const delivery = asOptionalRecord(reply.result?.deliveryStatus);
  const outcome =
    delivery?.status === "failed"
      ? "not delivered"
      : delivery?.status === "partial_failed"
        ? "only partly delivered"
        : undefined;
  const reason =
    normalizeOptionalString(delivery?.errorMessage) ??
    (delivery?.attempted === false
      ? "no valid channel or recipient. Check --reply-channel and --reply-to."
      : (normalizeOptionalString(delivery?.reason) ?? "unknown error"));
  if (!outcome || reply.result?.payloads?.at(-1)?.text === reason) {
    return;
  }
  const target = channel ? ` to ${channel}` : "";
  runtime.error?.(sanitizeTerminalText(`Reply ${outcome}${target}: ${reason}`));
}

export async function printGatewayAgentReply(
  reply: GatewayAgentResponse,
  opts: { json?: boolean; channel?: string },
  runtime: RuntimeEnv,
): Promise<void> {
  if (opts.json) {
    writeRuntimeJson(runtime, formatGatewayAgentJsonEnvelope(reply));
    return;
  }
  const payloads = reply.result?.payloads ?? [];
  if (reply.result?.meta?.requestShaping?.thinkingClamp) {
    runtime.log(reply.result.meta.requestShaping.thinkingClamp);
  }
  if (reply.reason === "input_withdrawn_before_turn") {
    runtime.error?.(reply.summary);
    return;
  }
  if (reply.status === "in_flight") {
    runtime.error?.(formatInFlightGatewayAgentMessage(reply));
    return;
  }
  if (payloads.length === 0) {
    const acknowledgment = reply.result?.meta?.yieldAcknowledgment?.trim();
    if (reply.status !== "ok") {
      runtime.log(reply.error || reply.summary || "No reply from agent.");
    } else if (acknowledgment) {
      runtime.log(acknowledgment);
    }
  } else {
    await printAgentReplyPayloads(payloads, runtime);
  }
  printDeliveryFailure(reply, opts.channel, runtime);
}

export async function printAgentReplyPayloads(payloads: AgentReplyPayloads, runtime: RuntimeEnv) {
  for (const payload of payloads) {
    const { resolveSendableOutboundReplyParts } = await import("openclaw/plugin-sdk/reply-payload");
    const { formatOutboundPayloadLog } = await import("../infra/outbound/payloads.js");
    const { normalizeMessagePresentation } = await import("../interactive/payload.js");
    const parts = resolveSendableOutboundReplyParts({
      text: payload.text,
      mediaUrls: payload.mediaUrls,
      mediaUrl: typeof payload.mediaUrl === "string" ? payload.mediaUrl : undefined,
    });
    const out = formatOutboundPayloadLog({
      ...parts,
      presentation: normalizeMessagePresentation(payload.presentation),
    }).trimEnd();
    if (out) {
      runtime.log(out);
    }
  }
}

type YieldFollowUp =
  | { kind: "reply"; payloads?: AgentReplyPayloads }
  | { kind: "failed"; reason: string }
  | { kind: "stopped" }
  | { kind: "timeout" }
  | { kind: "disconnected" };

const RESUME_WAIT_SLICE_MS = 10 * 60_000;

function resumedRunPayloads(run: Record<string, unknown>): AgentReplyPayloads | undefined {
  if (Array.isArray(run.payloads) && run.payloads.length > 0) {
    return run.payloads;
  }
  const reply = asOptionalRecord(run.terminalReply);
  if (reply?.disposition === "visible" && typeof reply.text === "string") {
    return [{ text: reply.text }];
  }
  return reply ? [] : undefined;
}

const noResumedReply = (where: string) =>
  `No reply came back to this command. If the agent answered, the reply is in ${where}.`;

function messageText(message: unknown): string | undefined {
  return (
    extractTextFromChatContent(asOptionalRecord(message)?.content, {
      joinWith: "\n",
      normalizeText: (text) => text.trim(),
    }) ?? undefined
  );
}

export function createYieldFollower(params: {
  json?: boolean;
  timeoutSeconds?: number;
  runtime: RuntimeEnv;
}) {
  const { json, timeoutSeconds, runtime } = params;
  const buffered: Record<string, unknown>[] = [];
  const chatFinals = new Map<string, string>();
  let observe: ((event: Record<string, unknown>) => void) | undefined;
  let outcome: YieldFollowUp | undefined;
  let settledRunId: string | undefined;
  let envelope: object | undefined;
  let gatewayRunId: string | undefined;
  let awaitingResume = false;
  return {
    get following() {
      return envelope !== undefined;
    },
    get stoppedEarly() {
      return outcome !== undefined && outcome.kind !== "reply";
    },
    onEvent(event: EventFrame, acceptedRunId?: string) {
      const warning = readAcceptedRunWarning(event, acceptedRunId);
      if (warning !== undefined) {
        runtime.error(sanitizeTerminalText(warning));
        return;
      }
      const payload = asOptionalRecord(event.payload);
      if (!payload) {
        return;
      }
      if (event.event === "chat") {
        const text = !json && payload.state === "final" ? messageText(payload.message) : undefined;
        if (text) {
          chatFinals.set(String(payload.runId), text);
        }
        if (payload.state !== "aborted") {
          return;
        }
      } else if (event.event !== "agent" || payload.stream !== "lifecycle") {
        return;
      }
      if (observe) {
        observe(payload);
      } else {
        buffered.push(payload);
      }
    },
    async follow(input: {
      turn: {
        meta?: { yielded?: boolean };
        acceptedSessionSpawns?: readonly AcceptedSessionSpawn[];
      };
      envelope: object;
      gatewayRunId?: string;
      sessionKey: string | undefined;
      connection: AbortSignal;
      readRun: (params: { runId: string; timeoutMs?: number; resumed?: true }) => Promise<unknown>;
      printTurnReply?: () => Promise<void>;
      progress?: ProgressReporter;
      outstandingChildRunIds?: readonly string[];
    }): Promise<boolean> {
      const spawns = input.turn.acceptedSessionSpawns;
      const yielded = input.turn.meta?.yielded === true;
      const awaitsChildren =
        (yielded && hasCompletionMessageSessionSpawn(spawns)) ||
        Boolean(input.outstandingChildRunIds?.length);
      const asked = new Set<string>();
      let resumeRunId = input.gatewayRunId;
      let readError: string | undefined;
      const readResumed = async (timeoutMs: number) => {
        if (!resumeRunId) {
          return undefined;
        }
        asked.add(resumeRunId);
        try {
          return asOptionalRecord(
            await input.readRun({ runId: resumeRunId, resumed: true, timeoutMs }),
          );
        } catch (error) {
          readError = error instanceof Error ? error.message : String(error);
          return undefined;
        }
      };
      const probe = input.sessionKey && yielded ? await readResumed(0) : undefined;
      const resumes =
        (typeof probe?.runId === "string" &&
          (probe.status === "timeout" || !asked.has(probe.runId))) ||
        (readError !== undefined && !readError.includes("unexpected property 'resumed'"));
      if (!input.sessionKey || (!awaitsChildren && !resumes)) {
        buffered.length = 0;
        return false;
      }
      const children = new Set(
        resumes
          ? []
          : [
              ...(spawns ?? [])
                .filter((spawn) => spawn.expectsCompletionMessage)
                .map((s) => s.runId),
              ...(input.outstandingChildRunIds ?? []),
            ],
      );
      envelope = input.envelope;
      gatewayRunId = input.gatewayRunId;
      awaitingResume = resumes;
      input.progress?.done();
      if (!json) {
        await input.printTurnReply?.();
      }
      const waiting = createCliProgress({
        label: resumes
          ? "Waiting for the agent to resume…"
          : `Waiting on ${children.size === 1 ? "1 subagent" : `${children.size} subagents`}…`,
        indeterminate: true,
        enabled: !json,
      });
      const done = Promise.withResolvers<YieldFollowUp>();
      let yieldedRunId = gatewayRunId;
      const resolve = (result: YieldFollowUp) => {
        outcome = !outcome || outcome.kind === "reply" ? result : outcome;
        done.resolve(result);
      };
      const resolveFailure = (run: Record<string, unknown> | undefined) => {
        const status = run?.status;
        if (status === "error" || (status === "timeout" && run?.endedAt !== undefined)) {
          const reason = run?.error;
          resolve({
            kind: "failed",
            reason:
              typeof reason === "string" && reason
                ? reason
                : `the follow-up ${status === "error" ? "failed" : "was aborted or timed out"}`,
          });
          return true;
        }
        return false;
      };
      if (resumes) {
        void (async () => {
          let run: Record<string, unknown> | undefined = probe;
          let resumedOnce = false;
          for (;;) {
            if (!run || outcome) {
              break;
            }
            const runId = String(run.runId);
            if (run.status === "timeout" && run.endedAt === undefined) {
              if (!asked.has(runId)) {
                resumeRunId = runId;
                resumedOnce = true;
              }
              run = await readResumed(RESUME_WAIT_SLICE_MS);
            } else if (
              run.status === "ok" &&
              !asked.has(runId) &&
              (run.yielded === true || !Array.isArray(run.payloads))
            ) {
              resumeRunId = runId;
              resumedOnce = true;
              run = await readResumed(RESUME_WAIT_SLICE_MS);
            } else if (run.status === "error" && run.stopReason === "rpc") {
              done.resolve({ kind: "stopped" });
              return;
            } else if (asked.has(runId) && (!resumedOnce || run.yielded === true)) {
              resolve({ kind: "reply" });
              return;
            } else {
              if (!resolveFailure(run)) {
                resolve({ kind: "reply", payloads: resumedRunPayloads(run) });
              }
              return;
            }
          }
          if (!run) {
            resolve(
              input.connection.aborted
                ? { kind: "disconnected" }
                : {
                    kind: "failed",
                    reason: `the Gateway could not report it (${sanitizeTerminalText(readError ?? "no answer")}). If the agent answers, the reply will be in session ${input.sessionKey}`,
                  },
            );
          }
        })();
      }
      const settle = async (runId: string, phase: unknown) => {
        const run = asOptionalRecord(await input.readRun({ runId }).catch(() => undefined));
        const status = run?.status;
        if (status === "ok" && run?.yielded === true) {
          return;
        }
        settledRunId = runId;
        if (status === "ok") {
          resolve({
            kind: "reply",
            payloads: Array.isArray(run?.payloads) ? run.payloads : undefined,
          });
          return;
        }
        if (resolveFailure(run)) {
          return;
        }
        resolve(
          phase === "error"
            ? { kind: "failed", reason: "the follow-up failed" }
            : { kind: "reply" },
        );
      };
      let childEnded = false;
      const followUp = new Set<string>();
      observe = (event) => {
        const runId = String(event.runId);
        if (event.state === "aborted") {
          if (event.sessionKey === input.sessionKey && yieldedRunId) {
            void input
              .readRun({ runId: yieldedRunId, timeoutMs: 0 })
              .catch(() => undefined)
              .then((result) => {
                const job = asOptionalRecord(result);
                if (
                  job?.status === "error" &&
                  job.stopReason === "rpc" &&
                  job.endedAt !== undefined
                ) {
                  done.resolve({ kind: "stopped" });
                }
              });
          }
          return;
        }
        const data = asOptionalRecord(event.data);
        const phase = data?.phase;
        const ended = phase === "end" || phase === "error";
        if (children.has(runId) && ended) {
          childEnded = true;
        } else if (
          phase === "start" &&
          childEnded &&
          followUp.size === 0 &&
          event.sessionKey === input.sessionKey
        ) {
          followUp.add(runId);
        } else if (
          phase === "error" &&
          followUp.size === 0 &&
          event.sessionKey === input.sessionKey &&
          Array.isArray(data?.subagentCompletionRunIds) &&
          data.subagentCompletionRunIds.some((id) => children.has(id))
        ) {
          void settle(runId, phase);
        } else if (ended && followUp.delete(runId)) {
          if (data?.yielded === true) {
            yieldedRunId = runId;
          }
          void settle(runId, phase);
        }
      };
      for (const event of buffered.splice(0)) {
        observe(event);
      }
      if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
        const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
        deadline.addEventListener("abort", () => done.resolve({ kind: "timeout" }), { once: true });
      }
      input.connection.addEventListener("abort", () => done.resolve({ kind: "disconnected" }), {
        once: true,
      });
      if (input.connection.aborted) {
        done.resolve({ kind: "disconnected" });
      }
      try {
        outcome = await done.promise;
      } finally {
        waiting.done();
      }
      return true;
    },
    finish(sessionKey: string | undefined, cancelledChildren?: readonly string[]) {
      const where = sessionKey ? `session ${sessionKey}` : "the session";
      if ((!outcome || outcome.kind === "reply") && !cancelledChildren?.length) {
        if (!json) {
          const text = settledRunId ? chatFinals.get(settledRunId) : undefined;
          if (!text) {
            if (awaitingResume && !outcome?.payloads) {
              runtime.error?.(noResumedReply(where));
            }
            return outcome?.payloads;
          }
          runtime.log(text);
          return undefined;
        }
        const payloads = outcome?.payloads;
        writeRuntimeJson(
          runtime,
          payloads ? { ...envelope, followUpPayloads: payloads } : (envelope ?? {}),
        );
        if (!payloads) {
          runtime.error?.(
            awaitingResume
              ? noResumedReply(where)
              : `The follow-up finished, but its reply could not be read. It is in ${where}.`,
          );
        }
        return undefined;
      }
      const message =
        outcome?.kind === "stopped"
          ? `The run in ${where} was stopped. No follow-up reply will arrive.`
          : outcome?.kind === "failed"
            ? `The follow-up reply failed: ${outcome.reason}`
            : cancelledChildren
              ? "The run stopped before its subagents finished."
              : awaitingResume
                ? `Stopped waiting${outcome?.kind === "timeout" ? ` after ${timeoutSeconds}s` : ""}. The agent's reply will still be added to ${where} when it resumes.`
                : outcome?.kind === "timeout"
                  ? `Stopped waiting after ${timeoutSeconds}s. The subagents' result will be added to ${where}.`
                  : `Stopped waiting for the subagents. Their result will still be added to ${where}.`;
      if (json) {
        const failure = new Error(message);
        recordCliGatewayRunFailure(failure, gatewayRunId);
        writeRuntimeJson(runtime, formatCliJsonFailure(failure));
      }
      runtime.error?.(message);
      process.exitCode =
        !cancelledChildren && (outcome?.kind === "timeout" || outcome?.kind === "disconnected")
          ? 75
          : 1;
      return undefined;
    },
  };
}
