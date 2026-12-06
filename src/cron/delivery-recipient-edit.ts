import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { deliveryRoutesShareConversation } from "../channels/conversation-resolution.js";
import { resolveBaseConversationId } from "../channels/plugins/session-conversation.js";
import { normalizeTargetForProvider } from "../infra/outbound/target-normalization.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import { resolveAnnounceChannel } from "./announce-channel.js";
import { resolveCronDeliverySessionKey } from "./session-target.js";
import type { CronJobPatch, CronStoredJob } from "./types.js";

export type CronEditSessionRoute = {
  agentId: string;
  sessionKey?: string;
  hasConversationCompletion: boolean;
};

/** Prepare an explicit topic clear only when an edited recipient names a different chat. */
export async function prepareCronDeliveryRecipientEdit(
  job: CronStoredJob,
  patch: CronJobPatch,
  defaultAgentId: string | undefined,
  lastChannel: (scope: CronEditSessionRoute) => Promise<string | undefined>,
): Promise<CronJobPatch> {
  const before = job.delivery;
  const edit = patch.delivery;
  const to = normalizeOptionalString(edit?.to);
  if (
    !before?.to ||
    before.threadId == null ||
    !edit ||
    !to ||
    to === before.to ||
    "threadId" in edit
  ) {
    return patch;
  }
  const channelOf = async (channel: string, update?: CronJobPatch) => {
    if (channel !== "last") {
      return channel;
    }
    const owner = { ...job, ...update };
    const agentId = tryResolveCronJobEffectiveAgentId(owner, defaultAgentId);
    if (!agentId) {
      return undefined;
    }
    return lastChannel({
      agentId,
      sessionKey: resolveCronDeliverySessionKey(owner),
      hasConversationCompletion: Boolean(
        job.sourceConversation ||
        (owner.sessionTarget === "current" &&
          (update?.payload?.kind ?? job.payload.kind) === "agentTurn"),
      ),
    });
  };
  const [oldChannel, newChannel] = await Promise.all([
    channelOf(resolveAnnounceChannel(before)),
    channelOf(
      resolveAnnounceChannel({
        channel: "channel" in edit ? (edit.channel ?? undefined) : before.channel,
        to,
      }),
      patch,
    ),
  ]);
  if (oldChannel === newChannel) {
    const left = resolveBaseConversationId(oldChannel, before.to);
    const right = resolveBaseConversationId(newChannel, to);
    if (
      left === right ||
      (newChannel &&
        (deliveryRoutesShareConversation({
          channel: newChannel,
          left: { to: left },
          right: { to: right },
        }) ??
          normalizeTargetForProvider(newChannel, left) ===
            normalizeTargetForProvider(newChannel, right)))
    ) {
      return patch;
    }
  }
  return { ...patch, delivery: { ...edit, threadId: null } };
}
