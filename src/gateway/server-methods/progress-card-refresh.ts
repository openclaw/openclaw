import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  type ProgressCard,
} from "../../../packages/gateway-protocol/src/index.js";
import { PROGRESS_CARD_REFRESH_SOURCE_TOOL } from "../../sessions/input-provenance.js";
import { formatForLog } from "../ws-log.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestHandlerOptions,
  RespondFn,
  SessionMutationAuthorization,
} from "./types.js";

const REFRESH_FAILED = "The agent could not refresh this card. Retry the refresh.";

const REFRESH_MESSAGE = [
  "Refresh this session’s progress card now using progress_card.",
  "Reconcile the latest conversation and current work: completed work, remaining steps, blockers, and next action. Replace stale scope and statuses; do not merely repeat the previous card or update its timestamp.",
  "Use only quick read-only checks if needed. State what is unverified rather than inventing progress. If nothing changed, confirm the current state with a fresh card write.",
  "This is a status request, not authorization to resume stopped or idle work, start new work, or change the task goal.",
  "Do not acknowledge this request or send a chat reply. The updated card is the response. After updating it, continue work only if it was already active.",
].join("\n");

export async function requestProgressCardRefresh(
  invocation: GatewayRequestHandlerOptions,
  target: { sessionKey: string; agentId: string },
  card: ProgressCard,
  idempotencyKey: string,
  readCard: (requestAuthority?: SessionMutationAuthorization) => Promise<ProgressCard | null>,
): Promise<void> {
  const releaseAuthorization = invocation.sessionMutationAuthorization?.retain?.();
  using _ = { [Symbol.dispose]: () => releaseAuthorization?.() };
  const runId = `progress-card-refresh:${sha256Hex(JSON.stringify([target.agentId, target.sessionKey, idempotencyKey]))}`;
  const receiptKey = `progressCard.refresh:${runId}`;
  const { logGateway } = invocation.context;
  const baseline = card.revision;
  let response: Parameters<RespondFn> | undefined;
  await handleTrustedInternalChatSend(
    {
      ...invocation,
      req: { ...invocation.req, method: "chat.send" },
      params: {
        sessionKey: target.sessionKey,
        agentId: target.agentId,
        message: REFRESH_MESSAGE,
        idempotencyKey: runId,
        queueMode: "steer",
        deliver: false,
        suppressCommandInterpretation: true,
        systemInputProvenance: {
          kind: "internal_system",
          sourceTool: PROGRESS_CARD_REFRESH_SOURCE_TOOL,
        },
      },
      respond: (...args) => {
        response ??= args;
      },
    },
    undefined,
    {
      transcript: { display: false },
      readCompletionError: async () => {
        try {
          const saved = await readCard();
          if (saved && saved.revision > baseline) {
            return undefined;
          }
        } catch (error) {
          logGateway.warn(`Failed to confirm progress-card refresh: ${formatForLog(error)}`);
        }
        return REFRESH_FAILED;
      },
      toolsAllow: [
        "progress_card",
        "read",
        "sessions_history",
        "sessions_list",
        "session_status",
        "memory_search",
        "memory_get",
      ],
      prepareAssistantTranscriptMessage: (message) => ({ ...message, display: false }),
    },
  );
  if (!response) {
    return;
  }
  const [ok, payload, error, meta] = response;
  const result = asOptionalRecord(payload);
  const receipt = asOptionalRecord(invocation.context.dedupe.get(receiptKey)?.payload);
  const revision = typeof receipt?.revision === "number" ? receipt.revision : card.revision;
  const currentCard =
    ok && result?.status === "completed" && card.revision <= revision
      ? await readCard(invocation.sessionMutationAuthorization)
      : card;
  readGatewayRequestMutationAuthority(invocation).assertCurrent();
  invocation.sessionMutationAuthorization?.assertCurrent();
  const details = asOptionalRecord(error?.details);
  const reason = details?.reason;
  const terminalFailure =
    reason === "chat-input-cancelled" ||
    reason === "chat-input-failed" ||
    (result?.status === "completed" && (currentCard?.revision ?? 0) <= revision) ||
    result?.status === "error" ||
    result?.status === "timeout" ||
    result?.status === "aborted";
  if (!ok || terminalFailure) {
    const failure = error ?? errorShape(ErrorCodes.UNAVAILABLE, REFRESH_FAILED);
    const terminalDetails = { ...details, code: "PROGRESS_CARD_REFRESH_TERMINAL" };
    invocation.respond(
      false,
      undefined,
      terminalFailure ? { ...failure, details: terminalDetails } : failure,
      meta,
    );
    return;
  }
  const accepted = { runId, status: "accepted", revision };
  invocation.context.dedupe.set(receiptKey, { ts: Date.now(), ok: true, payload: accepted });
  invocation.respond(true, accepted, undefined, meta);
}
