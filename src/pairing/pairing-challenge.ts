import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { buildPairingReply } from "./pairing-messages.js";
import type { PairingRequestUpsertResult } from "./pairing-store.types.js";

const log = createSubsystemLogger("pairing");

type PairingMeta = Record<string, string | undefined>;

type PairingChallengeParams = {
  channel: string;
  accountId?: string;
  senderId: string;
  senderIdLine: string;
  meta?: PairingMeta;
  upsertPairingRequest: (params: {
    id: string;
    meta?: PairingMeta;
  }) => Promise<PairingRequestUpsertResult>;
  sendPairingReply: (text: string) => Promise<void>;
  buildReplyText?: (params: { code: string; senderIdLine: string }) => string;
  onCreated?: (params: { code: string }) => void;
  onReplyError?: (err: unknown) => void;
};

/**
 * Shared pairing challenge issuance for DM pairing policy pathways.
 * Ensures every channel follows the same create-if-missing + reply flow.
 */
export async function issuePairingChallenge(
  params: PairingChallengeParams,
): Promise<{ created: boolean; code?: string }> {
  const { code, created, refused } = await params.upsertPairingRequest({
    id: params.senderId,
    meta: params.meta,
  });
  const accountId = params.accountId ? normalizeAccountId(params.accountId) : undefined;
  if (!created) {
    if (refused === "queue-full") {
      log.warn("DM pairing request refused: queue-full", {
        channel: params.channel,
        accountId,
        senderId: params.senderId,
        reason: refused,
      });
      try {
        await params.sendPairingReply(
          "This bot is not taking new access requests right now. Try again later.",
        );
      } catch (err) {
        params.onReplyError?.(err);
      }
    }
    return { created: false };
  }
  params.onCreated?.({ code });
  async function runPairingRequestedHook(): Promise<void> {
    const hookRunner = getGlobalHookRunner();
    if (!hookRunner?.hasHooks("channel_pairing_requested")) {
      return;
    }
    await hookRunner.runChannelPairingRequested(
      {
        channel: params.channel,
        accountId,
        senderId: params.senderId,
        code,
        metadata: params.meta,
      },
      {
        channelId: params.channel,
        accountId,
        senderId: params.senderId,
      },
    );
  }
  // Notification/audit hooks must not delay the pairing-code reply.
  void runPairingRequestedHook().catch(() => undefined);
  const replyText =
    params.buildReplyText?.({ code, senderIdLine: params.senderIdLine }) ??
    buildPairingReply({
      channel: params.channel,
      idLine: params.senderIdLine,
      code,
    });
  try {
    await params.sendPairingReply(replyText);
  } catch (err) {
    params.onReplyError?.(err);
  }
  return { created: true, code };
}
