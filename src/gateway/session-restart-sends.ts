import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../agents/tool-display-call.js";
import { resolveSessionsSendRunId } from "../agents/tools/sessions-send-run-id.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isStateDatabaseAdmissionClosedError } from "../infra/sqlite-error-diagnostics.js";
import { OpenClawStateOwnershipError } from "../infra/sqlite-lifecycle-errors.js";
import { buildAgentMainSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.js";
import {
  readRecentSessionMessagesWithStatsAsync,
  readSessionMessagesAsync,
} from "./session-transcript-readers.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

const NOT_SENT =
  "The Gateway stopped before this message reached the other chat, so it was not sent. Send it again if it is still needed.";

export async function settleInterruptedSends(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  runId: string;
  completionOwnerSessionKey?: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { cfg, env, scope, runId } = params;
  const messages = (await readSessionMessagesAsync(scope, { mode: "recent", maxMessages: 50 }))
    .map((message) => asOptionalRecord(message))
    .filter((message) => message !== undefined);
  const turns = new Map<unknown, typeof messages>();
  for (const message of messages) {
    const turn = asOptionalRecord(message["__openclaw"])?.runId;
    turns.set(turn, [...(turns.get(turn) ?? []), message]);
  }
  for (const message of turns.get(runId) ?? []) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      const call = asOptionalRecord(block);
      const toolCallId = normalizeOptionalString(call?.id);
      const toolName = normalizeOptionalString(call?.name);
      const settled = messages
        .slice(messages.indexOf(message) + 1)
        .some((entry) => entry.role === "toolResult" && entry.toolCallId === toolCallId);
      if (call?.type !== "toolCall" || !toolCallId || !toolName || settled) {
        continue;
      }
      const send = unwrapToolCallForDisplay({ name: toolName, args: call.arguments });
      const args = asOptionalRecord(send.args);
      const agentId = normalizeOptionalString(args?.agentId);
      const key =
        normalizeOptionalString(args?.sessionKey) ??
        (agentId && !args?.label
          ? buildAgentMainSessionKey({ agentId, mainKey: cfg.session?.mainKey })
          : undefined);
      const sendRunId = resolveSessionsSendRunId(runId, toolCallId, args);
      if (send.name !== "sessions_send" || !key || !parseAgentSessionKey(key) || !sendRunId) {
        continue;
      }
      let sessionKey: string;
      let received: { state?: string } | undefined;
      try {
        const target = await resolveGatewaySessionStoreTargetInWorker({ cfg, env, key });
        sessionKey = target.canonicalKey;
        const entry = target.store[sessionKey];
        const sessionId = entry?.sessionId;
        if (
          !sessionId ||
          args?.mode === "notify" ||
          isCronRunSessionKey(sessionKey) ||
          sessionKey === params.completionOwnerSessionKey
        ) {
          continue;
        }
        const receiver = {
          agentId: target.agentId,
          sessionKey,
          sessionId,
          storePath: target.storePath,
        };
        received = await readSessionSubmittedInput(
          receiver,
          buildRunUserTurnIdempotencyKey(sendRunId),
          { includeSource: true },
        );
        if (!received) {
          const { messages: recent, totalMessages } = await readRecentSessionMessagesWithStatsAsync(
            receiver,
            { maxMessages: 50 },
          );
          const knownSince =
            recent.length >= totalMessages
              ? entry?.sessionStartedAt
              : asOptionalRecord(recent[0])?.timestamp;
          const { items, total } = await listSessionPendingInputs(receiver);
          const stored = JSON.stringify([recent, items]);
          const olderSend = [
            ...recent,
            ...items.filter((item) => item.state !== "cancelled").map((item) => item.message),
          ].some((candidate) => {
            const input = asOptionalRecord(candidate);
            const source = asOptionalRecord(input?.provenance);
            return (
              (source?.sourceSessionKey === scope.sessionKey ||
                (source?.kind === "external_user" && source.sourceTool === "sessions_send")) &&
              Number(input?.timestamp) >= Number(message.timestamp) &&
              !String(input?.idempotencyKey).startsWith("send-")
            );
          });
          if (
            !(Number(knownSince) <= Number(message.timestamp)) ||
            total > items.length ||
            olderSend ||
            stored.includes(sendRunId.split(".")[0]!) ||
            stored.includes(JSON.stringify(args?.message ?? "").slice(1, -1))
          ) {
            continue;
          }
        }
      } catch (error) {
        params.assertCurrent();
        if (
          isStateDatabaseAdmissionClosedError(error) ||
          error instanceof OpenClawStateOwnershipError
        ) {
          throw error;
        }
        continue;
      }
      const sent = Boolean(received && received.state !== "cancelled");
      const details = {
        runId: sendRunId,
        sessionKey,
        ...(sent
          ? {
              status: "accepted",
              targetDisposition: received?.state ? "steered" : "queued",
              delivery: { status: "skipped" },
            }
          : { status: "error", error: NOT_SENT, notSent: true }),
      };
      params.assertCurrent();
      await appendTranscriptMessage(scope, {
        config: cfg,
        message: {
          role: "toolResult",
          toolCallId,
          toolName,
          content: [{ type: "text", text: JSON.stringify(details) }],
          details,
          isError: !sent,
          timestamp: Date.now(),
          __openclaw: { runId },
        },
      });
    }
  }
}
