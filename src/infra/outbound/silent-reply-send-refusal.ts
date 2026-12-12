import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createLazyRuntimeSurface } from "../../shared/lazy-runtime.js";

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

/** Open from the send's hand-off to its own delivery until that delivery's preparation claims it. */
type RefusalScope = { open: boolean; refused: boolean };

// Plugin transports reach core delivery through the SDK's lazy runtime chunk; share one store.
const refusalScope = resolveGlobalSingleton(
  Symbol.for("openclaw.outbound.silentReplySendRefusal"),
  () => new AsyncLocalStorage<RefusalScope>(),
);

/**
 * Whether the payload's text is the token and the rest of it delivers nothing. Core delivery
 * passes the channel's own judgment of the rest; elsewhere channel data is opaque to core, so any
 * of it counts as content.
 */
export function isSilentReplyOnlyPayload(
  payload: ReplyPayload,
  deliversWithoutText: (payload: ReplyPayload) => boolean = hasReplyPayloadContent,
): boolean {
  return isSilentReplyText(payload.text) && !deliversWithoutText({ ...payload, text: "" });
}

/** Runs one message-tool send; its own outbound preparation refuses token-only payloads. */
export async function runSilentReplyRefusingSend<T>(
  run: () => Promise<T>,
): Promise<{ value: T; refused: boolean }> {
  const scope: RefusalScope = { open: false, refused: false };
  try {
    const value = await refusalScope.run(scope, run);
    return { value, refused: scope.refused };
  } finally {
    // Background work the send started may outlive it; it prepares without this policy.
    scope.open = false;
  }
}

/**
 * The message-tool send is about to enter its own delivery, after any channel payload preparation,
 * so a send started from a plugin callback before this point cannot claim the refusal.
 */
export function armSilentReplyRefusal(): void {
  const scope = refusalScope.getStore();
  if (scope) {
    scope.open = true;
  }
}

/** Runs a send that is not a message-tool send's own core delivery outside its refusal. */
export function runOutsideSilentReplyRefusal<T>(run: () => T): T {
  return refusalScope.exit(run);
}

/**
 * The first outbound preparation after the send is armed is that send's own batch and claims the
 * refusal. Hooks, transports and other sends started while it delivers find it claimed.
 */
export function claimSilentReplyRefusal():
  | ((payload: ReplyPayload, deliversWithoutText: (payload: ReplyPayload) => boolean) => boolean)
  | undefined {
  const scope = refusalScope.getStore();
  if (!scope?.open) {
    return undefined;
  }
  scope.open = false;
  return (payload, deliversWithoutText) => {
    if (!isSilentReplyOnlyPayload(payload, deliversWithoutText)) {
      return false;
    }
    scope.refused = true;
    return true;
  };
}

const loadCoreMessageToolParams = createLazyRuntimeSurface(
  () => import("../../agents/tools/message-tool-schema.js"),
  ({ MessageToolSchema }): ReadonlySet<string> =>
    new Set(Object.keys(MessageToolSchema.properties)),
);

// The message tool's text arguments. A channel's own handler may read any of them, not the one
// core chose: Feishu reads `text` before `message`.
const SEND_TEXT_ARGS = ["message", "text", "content", "SendMessage", "caption"] as const;

/**
 * For a send that the channel's own action handler takes, before it posts. The handler reads the
 * action arguments, so the send goes through when any text argument holds more than the token, or
 * when an object argument outside the core message-tool schema, such as Discord components, may be
 * content it renders.
 */
export async function isSilentReplyOnlyDirectSend(params: {
  args: Record<string, unknown>;
  payload: ReplyPayload;
  buffer?: string;
}): Promise<boolean> {
  if (
    params.buffer ||
    !isSilentReplyOnlyPayload(params.payload) ||
    SEND_TEXT_ARGS.some((key) => {
      const value = params.args[key];
      return typeof value === "string" && value.trim() !== "" && !isSilentReplyText(value);
    })
  ) {
    return false;
  }
  const coreParams = await loadCoreMessageToolParams();
  return !Object.entries(params.args).some(
    ([key, value]) =>
      !coreParams.has(key) &&
      typeof value === "object" &&
      value !== null &&
      Object.keys(value).length > 0,
  );
}

/** Recognizes the refusal after it crosses a Gateway `message.action` result. */
export function isSilentReplySendRefusal(payload: unknown): boolean {
  const record = asOptionalRecord(payload);
  return (
    record?.status === SILENT_REPLY_SEND_REFUSAL.status &&
    record.reason === SILENT_REPLY_SEND_REFUSAL.reason
  );
}
