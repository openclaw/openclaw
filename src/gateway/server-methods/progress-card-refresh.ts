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

/** Reuse chat admission/steering with the original principal, never an elevated synthetic client. */
export async function requestProgressCardRefresh(
  invocation: GatewayRequestHandlerOptions,
  target: { sessionKey: string; agentId: string },
  card: ProgressCard,
  idempotencyKey: string,
  readCard: (requestAuthority?: SessionMutationAuthorization) => Promise<ProgressCard | null>,
): Promise<void> {
  // Chat admission takes the request's reference; refresh still checks authority after it returns.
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
      parentSourceOnly: false,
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
      // Active steering inherits the current turn’s tools; a standalone refresh cannot resume work.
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
  // A lost ACK can be retried after the new card is already written. Keep
  // the original baseline in the existing bounded Gateway dedupe owner.
  const receipt = asOptionalRecord(invocation.context.dedupe.get(receiptKey)?.payload);
  const revision = typeof receipt?.revision === "number" ? receipt.revision : card.revision;
  // Completion can overtake this retry's initial card read during chat admission.
  const currentCard =
    ok && result?.status === "completed" && card.revision <= revision
      ? await readCard(invocation.sessionMutationAuthorization)
      : card;
  readGatewayRequestMutationAuthority(invocation).assertCurrent();
  invocation.sessionMutationAuthorization?.assertCurrent();
  const terminalFailure =
    (result?.status === "completed" && (currentCard?.revision ?? 0) <= revision) ||
    result?.status === "error" ||
    result?.status === "timeout" ||
    result?.status === "aborted";
  if (!ok || terminalFailure) {
    invocation.respond(
      false,
      undefined,
      (terminalFailure ? undefined : error) ??
        errorShape(
          ErrorCodes.UNAVAILABLE,
          REFRESH_FAILED,
          terminalFailure ? { details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" } } : undefined,
        ),
      meta,
    );
    return;
  }
  const accepted = { runId, status: "accepted", revision };
  invocation.context.dedupe.set(receiptKey, { ts: Date.now(), ok: true, payload: accepted });
  invocation.respond(true, accepted, undefined, meta);
}
