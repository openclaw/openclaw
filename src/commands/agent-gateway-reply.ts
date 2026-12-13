// Prints a Gateway agent reply. A turn that yields to its subagents ends before its
// answer exists, so the CLI waits for the session's follow-up (the Gateway route and --local).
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

export type GatewayAgentResponse = {
  runId?: string;
  status?: string;
  summary?: string;
  reason?: string;
  pendingInputId?: string;
  result?: {
    payloads?: Array<{
      text?: string;
      mediaUrl?: string | null;
      mediaUrls?: string[];
      presentation?: unknown;
    }>;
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
  if (accepted?.status !== "accepted") {
    return undefined;
  }
  return {
    runId: normalizeOptionalString(accepted.runId),
    sessionKey: normalizeOptionalString(accepted.sessionKey),
    agentId: normalizeOptionalString(accepted.agentId),
  };
}

/** The Gateway route's `--json` document for a turn: the `agent` response. */
export function formatGatewayAgentJsonEnvelope(reply: GatewayAgentResponse): object {
  const deliveryStatus = reply.result?.deliveryStatus;
  return deliveryStatus === undefined ? reply : { ...reply, deliveryStatus };
}

export async function printGatewayAgentReply(
  reply: GatewayAgentResponse,
  opts: { json?: boolean },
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
    // A yielded turn's own acknowledgment is its reply until the follow-up answers.
    const acknowledgment = reply.result?.meta?.yieldAcknowledgment?.trim();
    if (reply.status !== "ok") {
      runtime.log(reply.summary ? reply.summary : "No reply from agent.");
    } else if (acknowledgment) {
      runtime.log(acknowledgment);
    }
    return;
  }
  for (const payload of payloads) {
    // Lazy: plain CLI startup must not load outbound formatting.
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

/** How the follow-up ended. A `reply` without `payloads` completed, but its result was unread. */
type YieldFollowUp =
  | { kind: "reply"; payloads?: unknown[] }
  | { kind: "failed"; reason: string }
  | { kind: "stopped" }
  | { kind: "timeout" }
  | { kind: "disconnected" };

function messageText(message: unknown): string | undefined {
  return (
    extractTextFromChatContent(asOptionalRecord(message)?.content, {
      joinWith: "\n",
      normalizeText: (text) => text.trim(),
    }) ?? undefined
  );
}

/**
 * Waits for a yielded turn's follow-up. The Gateway connection (an unscoped session-event
 * audience; see server-broadcast.transport.test.ts) and `--local`'s in-process event bus feed it
 * `agent` lifecycle events from the first frame: no subscription, no gap before the yield.
 * The follow-up is the first run that starts in the session after one of the turn's children
 * ends, and ends with its own lifecycle `end`/`error`; its outcome and final payloads then come
 * from `agent.wait` for that exact run id. A follow-up that yields again is followed on.
 * Accepted edge: another turn (heartbeat, inbound message) starting in that idle window is taken
 * for the follow-up; exact matching needs the settle run's identity, which `agent` does not carry.
 * Text mode prints the follow-up's `chat` final text, which precedes the `agent.wait` reply.
 */
export function createYieldFollower(params: {
  json?: boolean;
  /** Explicit --timeout only; without it the wait ends with the follow-up, Ctrl-C or disconnect. */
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
  return {
    /** True once a yielded turn's follow-up is being waited for. */
    get following() {
      return envelope !== undefined;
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
    /**
     * Resolves once the follow-up settles, the wait times out or the connection closes.
     * Returns false, without waiting, for a turn that did not yield to a completing child.
     */
    async follow(input: {
      turn: {
        meta?: { yielded?: boolean };
        acceptedSessionSpawns?: readonly AcceptedSessionSpawn[];
      };
      /** The route's `--json` document for the yielded turn. */
      envelope: object;
      /** The Gateway's run id for the failure envelope; `--local` has none. */
      gatewayRunId?: string;
      sessionKey: string | undefined;
      connection: AbortSignal;
      /** The follow-up run's `agent.wait` result, read by its exact run id. */
      readRun: (params: { runId: string; timeoutMs?: 0 }) => Promise<unknown>;
      /** Text mode prints the turn's own reply before the wait. */
      printTurnReply?: () => Promise<void>;
      progress?: ProgressReporter;
    }): Promise<boolean> {
      const spawns = input.turn.acceptedSessionSpawns;
      if (
        !input.sessionKey ||
        input.turn.meta?.yielded !== true ||
        !hasCompletionMessageSessionSpawn(spawns)
      ) {
        buffered.length = 0;
        return false;
      }
      const children = new Set(
        spawns?.filter((spawn) => spawn.expectsCompletionMessage).map((spawn) => spawn.runId),
      );
      envelope = input.envelope;
      gatewayRunId = input.gatewayRunId;
      // A live spinner redraws over lines printed beneath it; stop it before the reply.
      input.progress?.done();
      // --json prints one document after the wait, so the turn's reply waits for finish().
      if (!json) {
        await input.printTurnReply?.();
      }
      const waiting = createCliProgress({
        label: `Waiting on ${children.size === 1 ? "1 subagent" : `${children.size} subagents`}…`,
        indeterminate: true,
        enabled: !json,
      });
      const done = Promise.withResolvers<YieldFollowUp>();
      let yieldedRunId = gatewayRunId;
      const settle = async (runId: string, phase: unknown) => {
        // agent.wait's existing fields plus `payloads` (absent from a Gateway without it).
        const run = asOptionalRecord(await input.readRun({ runId }).catch(() => undefined));
        const status = run?.status;
        if (status === "ok" && run?.yielded === true) {
          return;
        }
        settledRunId = runId;
        if (status === "ok") {
          done.resolve({
            kind: "reply",
            payloads: Array.isArray(run?.payloads) ? run.payloads : undefined,
          });
          return;
        }
        // A run's own timeout or abort carries its end time; a bare `timeout` is the wait's.
        if (status === "error" || (status === "timeout" && run?.endedAt !== undefined)) {
          const reason = run?.error;
          done.resolve({
            kind: "failed",
            reason:
              typeof reason === "string" && reason
                ? reason
                : `the follow-up ${status === "error" ? "failed" : "was aborted or timed out"}`,
          });
          return;
        }
        done.resolve(
          phase === "error"
            ? { kind: "failed", reason: "the follow-up failed" }
            : { kind: "reply" },
        );
      };
      let childEnded = false;
      // The follow-up being waited on: at most one run, matched like `children`.
      const followUp = new Set<string>();
      observe = (event) => {
        const runId = String(event.runId);
        if (event.state === "aborted") {
          // The frame belongs to the chat, not necessarily this command. Only its own
          // committed job outcome can end the wait; an unrelated Stop is just a wake.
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
      // Only an explicit --timeout bounds the wait; omitted or `0` leaves it to the follow-up.
      if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
        const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
        deadline.addEventListener("abort", () => done.resolve({ kind: "timeout" }), { once: true });
      }
      input.connection.addEventListener("abort", () => done.resolve({ kind: "disconnected" }), {
        once: true,
      });
      // The connection can close while the turn's own reply prints.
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
    /**
     * After a follow() that waited. --json writes one document: the turn's envelope plus
     * `followUpPayloads` (the `result.payloads` shape), or the standard failure envelope.
     */
    finish(sessionKey: string | undefined): void {
      const where = sessionKey ? `session ${sessionKey}` : "the session";
      if (!outcome || outcome.kind === "reply") {
        if (!json) {
          const text = settledRunId ? chatFinals.get(settledRunId) : undefined;
          if (text) {
            runtime.log(text);
          }
          return;
        }
        const payloads = outcome?.payloads;
        writeRuntimeJson(
          runtime,
          payloads ? { ...envelope, followUpPayloads: payloads } : (envelope ?? {}),
        );
        if (!payloads) {
          runtime.error?.(
            `The follow-up finished, but its reply could not be read. It is in ${where}.`,
          );
        }
        return;
      }
      const message =
        outcome.kind === "stopped"
          ? `The run in ${where} was stopped. No follow-up reply will arrive.`
          : outcome.kind === "failed"
            ? `The follow-up reply failed: ${outcome.reason}`
            : outcome.kind === "timeout"
              ? `Stopped waiting after ${timeoutSeconds}s. The subagents' result will be added to ${where}.`
              : `Stopped waiting for the subagents. Their result will still be added to ${where}.`;
      if (json) {
        const failure = new Error(message);
        recordCliGatewayRunFailure(failure, gatewayRunId);
        writeRuntimeJson(runtime, formatCliJsonFailure(failure));
      }
      runtime.error?.(message);
      // The subagents' work continues; 75 (EX_TEMPFAIL) tells scripts to check the session later.
      process.exitCode = outcome.kind === "timeout" || outcome.kind === "disconnected" ? 75 : 1;
    },
  };
}
