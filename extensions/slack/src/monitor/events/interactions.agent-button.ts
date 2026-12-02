import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { SlackMessageHandler } from "../message-handler.js";
import type { SlackBlockActionContext } from "./interactions.block-actions.context.js";

/**
 * Delivers an agent-authored button tap that no plugin handled as the tapper's reply in
 * that conversation. Slack's message owner admits it as their typed text would be,
 * addressed to the bot. `onAdmitted` runs once the owner has admitted the tap, before
 * the turn starts.
 *
 * Resolves true when the message owner refused the tap without telling the tapper, and
 * undefined when the tap could not be delivered.
 */
export async function deliverSlackAgentButtonTap(params: {
  action: SlackBlockActionContext;
  text: string;
  senderAuthentication: "verified" | "asserted";
  handleSlackMessage: SlackMessageHandler;
  onAdmitted: () => Promise<void>;
}): Promise<boolean | undefined> {
  const { ctx, eventScope, parsed } = params.action;
  if (!parsed.channelId || !parsed.messageTs) {
    return undefined;
  }
  try {
    return await params.handleSlackMessage(
      {
        type: "message",
        channel: parsed.channelId,
        user: parsed.userId,
        text: params.text,
        // The button's message anchors every reply, thread and reaction; the tap's own
        // event time (action_ts) is its identity, so a redelivered action dedupes.
        ts: parsed.messageTs,
        event_ts: normalizeOptionalString(parsed.typedActionWithText.action_ts),
        ...(parsed.threadTs ? { thread_ts: parsed.threadTs } : {}),
      },
      {
        source: "block_action",
        wasMentioned: true,
        senderAuthentication: params.senderAuthentication,
        eventScope,
        awaitDispatch: true,
        // An interaction is not a durable ingress row, so adoption has nothing to settle
        // and the owner keeps its own cancellation. It calls onSessionRouted after its gate
        // admits the message and before the turn runs: the button changes right away.
        turnAdoptionLifecycle: {
          admission: "exclusive",
          onAdopted: () => {},
          onDeferred: () => {},
          onAbandoned: () => {},
          onSessionRouted: params.onAdmitted,
        },
      },
    );
  } catch (error) {
    ctx.runtime.error?.(`slack:interaction agent button failed: ${formatErrorMessage(error)}`);
    return undefined;
  }
}
