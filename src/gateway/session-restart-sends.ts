import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../agents/tool-display-call.js";
import { resolveSessionsSendRunId } from "../agents/tools/sessions-send-run-id.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildAgentMainSessionKey } from "../routing/session-key.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

const NOT_SENT =
  "The Gateway stopped before this message reached the other chat, so it was not sent. Send it again if it is still needed.";

export async function settleInterruptedSends(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  runId: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { cfg, env, scope, runId } = params;
  const messages = (await readSessionMessagesAsync(scope, { mode: "recent", maxMessages: 50 }))
    .map((message) => asOptionalRecord(message))
    .filter((message) => message !== undefined);
  const settled = new Set(
    messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])),
  );
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      asOptionalRecord(message.__openclaw)?.runId !== runId ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    for (const block of message.content) {
      const call = asOptionalRecord(block);
      const toolCallId = normalizeOptionalString(call?.id);
      const toolName = normalizeOptionalString(call?.name);
      if (call?.type !== "toolCall" || !toolCallId || !toolName || settled.has(toolCallId)) {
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
      const sendRunId = resolveSessionsSendRunId(runId, toolCallId);
      if (send.name !== "sessions_send" || !key || !sendRunId) {
        continue;
      }
      const target = await resolveGatewaySessionStoreTargetInWorker({ cfg, env, key });
      const sessionKey = target.canonicalKey;
      const sessionId = target.store[sessionKey]?.sessionId;
      const received =
        sessionId &&
        (await readSessionSubmittedInput(
          { agentId: target.agentId, sessionKey, sessionId, storePath: target.storePath },
          buildRunUserTurnIdempotencyKey(sendRunId),
          { includeSource: true },
        ));
      const sent = Boolean(received && received.state !== "cancelled");
      const details = {
        runId: sendRunId,
        sessionKey,
        ...(sent
          ? { status: "accepted", targetDisposition: "queued", delivery: { status: "skipped" } }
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
        },
      });
    }
  }
}
