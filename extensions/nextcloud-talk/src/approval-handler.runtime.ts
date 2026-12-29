import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  buildChannelApprovalExpiredText,
  buildChannelApprovalResolvedText,
  createChannelApprovalNativeRuntimeAdapterAsync,
  resolvePreparedApprovalAccountId,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  buildApprovalReactionPendingContent,
  type ApprovalReactionPendingContent,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { resolveDefaultNextcloudTalkAccountId, resolveNextcloudTalkAccount } from "./accounts.js";
import { normalizeNextcloudTalkApprovalRoom } from "./approval-native.js";
import {
  registerNextcloudTalkApprovalReaction,
  trackNextcloudTalkApprovalBinding,
  unregisterNextcloudTalkApprovalReaction,
} from "./approval-reactions.js";
import { findNextcloudTalkBotMessageId } from "./outbound-media.js";
import { getNextcloudTalkRuntime } from "./runtime.js";
import { sendMessageNextcloudTalk, sendReactionNextcloudTalk } from "./send.js";
import type { CoreConfig, NextcloudTalkApprovalDecision } from "./types.js";

const log = createSubsystemLogger("nextcloud-talk/approvals");
const MESSAGE_LOOKUP_TIMEOUT_MS = 10_000;
const MESSAGE_LOOKUP_DELAYS_MS = [0, 500, 1_500];
const MESSAGE_CHUNK_LIMIT = 30_000;
const DECISION_EMOJI: Record<NextcloudTalkApprovalDecision, string> = {
  "allow-once": "✅",
  "allow-always": "♾️",
  deny: "❌",
};
const DECISION_HINT: Record<NextcloudTalkApprovalDecision, string> = {
  "allow-once": "to allow once",
  "allow-always": "to always allow",
  deny: "to deny",
};

type ApprovalRoom = { accountId: string; roomToken: string };
type PendingEntry = ApprovalRoom & { messageId?: string };
type PendingContent = {
  text: string;
  reactionDecisions: readonly NextcloudTalkApprovalDecision[];
};

function buildPendingContent(content: ApprovalReactionPendingContent): PendingContent {
  const allowed = content.reactionPayload.allowedDecisions;
  const reactionDecisions = (["allow-once", "allow-always", "deny"] as const).filter((decision) =>
    allowed.includes(decision),
  );
  const hints = reactionDecisions.map(
    (decision) => `${DECISION_EMOJI[decision]} ${DECISION_HINT[decision]}`,
  );
  const text = content.manualFallbackPayload.text ?? "";
  return {
    text: hints.length > 0 ? `${text}\n\nOr react with ${hints.join(", ")}.` : text,
    reactionDecisions,
  };
}

async function findPromptMessageId(
  params: ApprovalRoom & { cfg: CoreConfig; referenceId: string },
) {
  const signal = AbortSignal.timeout(MESSAGE_LOOKUP_TIMEOUT_MS);
  let lastError: unknown;
  for (const delayMs of MESSAGE_LOOKUP_DELAYS_MS) {
    try {
      if (delayMs > 0) {
        await sleep(delayMs, undefined, { signal });
      }
      const messageId = await findNextcloudTalkBotMessageId({
        account: resolveNextcloudTalkAccount(params),
        roomToken: params.roomToken,
        referenceId: params.referenceId,
        signal,
      });
      if (messageId) {
        return messageId;
      }
    } catch (error) {
      lastError = error;
      if (signal.aborted) {
        break;
      }
    }
  }
  if (lastError) {
    log.warn(`approval message lookup failed: ${String(lastError)}`);
  }
  return undefined;
}

// Talk has no buttons: the bot reacts first so approvers only tap an existing reaction.
// Inbound parsing drops reactions from bots, so these never settle an approval.
async function offerReactions(
  params: ApprovalRoom & {
    cfg: CoreConfig;
    messageId: string;
    decisions: readonly NextcloudTalkApprovalDecision[];
  },
): Promise<void> {
  const { cfg, accountId, roomToken, messageId, decisions } = params;
  for (const decision of decisions) {
    try {
      await sendReactionNextcloudTalk(roomToken, messageId, DECISION_EMOJI[decision], {
        cfg,
        accountId,
      });
    } catch (error) {
      log.warn(`approval reaction offer failed: ${String(error)}`);
    }
  }
}

async function unbindEntry({ accountId, roomToken, messageId }: PendingEntry): Promise<void> {
  if (messageId) {
    await unregisterNextcloudTalkApprovalReaction({ accountId, roomToken, messageId });
  }
}

export const nextcloudTalkApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  PendingContent,
  ApprovalRoom,
  PendingEntry,
  true,
  { text: string }
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: ({ context }) => Boolean(context),
    shouldHandle: ({ context }) => Boolean(context),
  },
  presentation: {
    buildPendingPayload: (params) =>
      buildPendingContent(buildApprovalReactionPendingContent(params)),
    buildResolvedResult: ({ request, resolved, view }) => ({
      kind: "update",
      payload: { text: buildChannelApprovalResolvedText({ request, resolved, view }) },
    }),
    buildExpiredResult: ({ request, view }) => ({
      kind: "update",
      payload: { text: buildChannelApprovalExpiredText({ request, view }) },
    }),
  },
  transport: {
    prepareTarget: ({ cfg, plannedTarget, accountId }) => {
      const roomToken = normalizeNextcloudTalkApprovalRoom(plannedTarget.target.to);
      if (!roomToken) {
        return null;
      }
      const target = {
        accountId: resolvePreparedApprovalAccountId({
          plannedAccountId: (plannedTarget.target as { accountId?: string | null }).accountId,
          contextAccountId: accountId,
          fallbackAccountId: resolveDefaultNextcloudTalkAccountId(cfg as CoreConfig),
        }),
        roomToken,
      };
      return { dedupeKey: JSON.stringify([target.accountId, roomToken]), target };
    },
    deliverPending: async ({ cfg, preparedTarget, pendingPayload, request, view }) => {
      const { accountId, roomToken } = preparedTarget;
      const coreConfig = cfg as CoreConfig;
      const send = (text: string, referenceId?: string) =>
        sendMessageNextcloudTalk(roomToken, text, { cfg: coreConfig, accountId, referenceId });
      const chunks = getNextcloudTalkRuntime().channel.text.chunkMarkdownText(
        pendingPayload.text,
        MESSAGE_CHUNK_LIMIT,
      );
      const prompt = chunks.pop() ?? pendingPayload.text;
      for (const chunk of chunks) {
        await send(chunk);
      }
      if (pendingPayload.reactionDecisions.length === 0) {
        await send(prompt);
        return { accountId, roomToken };
      }
      const referenceId = randomBytes(32).toString("hex");
      const messageId = await trackNextcloudTalkApprovalBinding(preparedTarget, async () => {
        await send(prompt, referenceId);
        const promptId = await findPromptMessageId({
          cfg: coreConfig,
          accountId,
          roomToken,
          referenceId,
        });
        if (promptId) {
          await registerNextcloudTalkApprovalReaction(
            { accountId, roomToken, messageId: promptId },
            {
              approvalId: request.id,
              approvalKind: view.approvalKind,
              allowedDecisions: pendingPayload.reactionDecisions,
              expiresAtMs: view.expiresAtMs,
            },
          );
        }
        return promptId;
      });
      if (!messageId) {
        await send("Reactions are unavailable for this approval. Use the /approve command.").catch(
          (error: unknown) => log.warn(`approval fallback notice failed: ${String(error)}`),
        );
      } else {
        await offerReactions({
          cfg: coreConfig,
          accountId,
          roomToken,
          messageId,
          decisions: pendingPayload.reactionDecisions,
        });
      }
      return { accountId, roomToken, ...(messageId ? { messageId } : {}) };
    },
    updateEntry: async ({ cfg, entry, payload }) => {
      await sendMessageNextcloudTalk(entry.roomToken, payload.text, {
        cfg: cfg as CoreConfig,
        accountId: entry.accountId,
      });
    },
  },
  interactions: {
    // deliverPending already registered the target; a binding makes the runtime unregister it.
    bindPending: async ({ entry }) => (entry.messageId ? true : null),
    unbindPending: ({ entry }) => unbindEntry(entry),
    cancelDelivered: ({ entry }) => unbindEntry(entry),
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      log.error(`failed to send approval request ${request.id}: ${String(error)}`);
    },
  },
});
