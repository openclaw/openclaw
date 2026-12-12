import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/**
 * A model-authored send whose prepared payload is only the private silent-reply token.
 * The decision is made on the payload the selected channel prepared, after its own
 * field precedence and ignored arguments, so it matches what the transport would post.
 */
export const SILENT_REPLY_SEND_REFUSAL = {
  status: "suppressed",
  reason: "no_reply_control_token",
  message:
    "Refused to send NO_REPLY: it is a private silent-reply control token, not channel content. End the turn with NO_REPLY as the entire final answer instead of sending it.",
} as const;

type RefusalScope = { refused: boolean };

// Plugin transports reach core delivery through the SDK's lazy runtime chunk; share one store.
const refusalScope = resolveGlobalSingleton(
  Symbol.for("openclaw.outbound.silentReplySendRefusal"),
  () => new AsyncLocalStorage<RefusalScope>(),
);

/** Channel data is opaque to core, so any of it counts as content the channel will send. */
export function isSilentReplyOnlyPayload(payload: ReplyPayload): boolean {
  return (
    isSilentReplyText(payload.text) && !hasReplyPayloadContent({ ...payload, text: undefined })
  );
}

/** Runs one message-tool send; outbound preparation inside it refuses token-only payloads. */
export async function runSilentReplyRefusingSend<T>(
  run: () => Promise<T>,
): Promise<{ value: T; refused: boolean }> {
  const scope: RefusalScope = { refused: false };
  const value = await refusalScope.run(scope, run);
  return { value, refused: scope.refused };
}

/** Outbound preparation asks this for each channel-prepared payload of the current send. */
export function refuseSilentReplyOnlyPayload(payload: ReplyPayload): boolean {
  const scope = refusalScope.getStore();
  if (!scope || !isSilentReplyOnlyPayload(payload)) {
    return false;
  }
  scope.refused = true;
  return true;
}

/** Recognizes the refusal after it crosses a Gateway `message.action` result. */
export function isSilentReplySendRefusal(payload: unknown): boolean {
  const record = asOptionalRecord(payload);
  return (
    record?.status === SILENT_REPLY_SEND_REFUSAL.status &&
    record.reason === SILENT_REPLY_SEND_REFUSAL.reason
  );
}
