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
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolvePositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { resolveDefaultNextcloudTalkAccountId, resolveNextcloudTalkAccount } from "./accounts.js";
import { normalizeNextcloudTalkApprovalRoom } from "./approval-native.js";
import {
  registerNextcloudTalkApprovalReaction,
  unregisterNextcloudTalkApprovalReaction,
} from "./approval-reactions.js";
import { isNextcloudTalkReactionFeatureMissing } from "./bot-preflight.js";
import { findNextcloudTalkBotMessageId } from "./outbound-media.js";
import { getNextcloudTalkRuntime } from "./runtime.js";
import { sendMessageNextcloudTalk, sendReactionNextcloudTalk } from "./send.js";
import type { CoreConfig, NextcloudTalkApprovalDecision } from "./types.js";

const log = createSubsystemLogger("nextcloud-talk/approvals");
const PROMPT_LOOKUP_TIMEOUT_KEY = "nextcloud-talk.approval-prompt-lookup";
const DEFAULT_PROMPT_LOOKUP_TIMEOUT_MS = 10_000;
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
  return { text: content.manualFallbackPayload.text ?? "", reactionDecisions };
}

function buildReactionHint(decisions: readonly NextcloudTalkApprovalDecision[]): string {
  const hints = decisions.map(
    (decision) => `${DECISION_EMOJI[decision]} ${DECISION_HINT[decision]}`,
  );
  return `\n\nOr react with ${hints.join(", ")}.`;
}

function resolvePromptLookupTimeoutMs(cfg: OpenClawConfig): number {
  return resolvePositiveTimerTimeoutMs(
    cfg.timeouts?.[PROMPT_LOOKUP_TIMEOUT_KEY],
    DEFAULT_PROMPT_LOOKUP_TIMEOUT_MS,
  );
}

async function findPromptMessageId(
  params: ApprovalRoom & { cfg: CoreConfig; referenceId: string; timeoutMs: number },
) {
  const { timeoutMs } = params;
  const signal = AbortSignal.timeout(timeoutMs);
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
        timeoutMs,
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
  eventKinds: ["exec", "plugin"],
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
      const timeoutMs = resolvePromptLookupTimeoutMs(cfg);
      const decisions = pendingPayload.reactionDecisions;
      const offersReactions =
        decisions.length > 0 &&
        !(await isNextcloudTalkReactionFeatureMissing({
          account: resolveNextcloudTalkAccount({ cfg: coreConfig, accountId }),
          timeoutMs,
        }));
      const text = offersReactions
        ? pendingPayload.text + buildReactionHint(decisions)
        : pendingPayload.text;
      const chunks = getNextcloudTalkRuntime().channel.text.chunkMarkdownText(
        text,
        MESSAGE_CHUNK_LIMIT,
      );
      const prompt = chunks.pop() ?? text;
      for (const chunk of chunks) {
        await send(chunk);
      }
      if (!offersReactions) {
        await send(prompt);
        return { accountId, roomToken };
      }
      const referenceId = randomBytes(32).toString("hex");
      await send(prompt, referenceId);
      const messageId = await findPromptMessageId({
        cfg: coreConfig,
        accountId,
        roomToken,
        referenceId,
        timeoutMs,
      });
      if (!messageId) {
        if (Date.now() < view.expiresAtMs) {
          await send(
            "Reactions are unavailable for this approval. Use the /approve command.",
          ).catch((error: unknown) =>
            log.warn(`approval fallback notice failed: ${String(error)}`),
          );
        }
        return { accountId, roomToken };
      }
      const registered = await registerNextcloudTalkApprovalReaction(
        { accountId, roomToken, messageId },
        {
          approvalId: request.id,
          approvalKind: view.approvalKind,
          allowedDecisions: decisions,
          expiresAtMs: view.expiresAtMs,
          agentId: request.request.agentId ?? undefined,
          sessionKey: request.request.sessionKey ?? undefined,
        },
      );
      if (!registered) {
        return { accountId, roomToken };
      }
      await offerReactions({ cfg: coreConfig, accountId, roomToken, messageId, decisions });
      return { accountId, roomToken, messageId };
    },
    updateEntry: async ({ cfg, entry, payload }) => {
      await sendMessageNextcloudTalk(entry.roomToken, payload.text, {
        cfg: cfg as CoreConfig,
        accountId: entry.accountId,
      });
    },
  },
  interactions: {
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
