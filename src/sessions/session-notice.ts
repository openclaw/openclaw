import { extractDeliveryInfo } from "../config/sessions/delivery-info.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { withSessionEntriesFromStoresInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isDeliveryRecoveryOwnedRetry,
  isRetryableDeliveryNotSentError,
  resolveDeliveryNotSentRetryability,
} from "../infra/delivery-recovery.shared.js";
import { isOutboundDeliveryError } from "../infra/outbound/deliver-types.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import type { MessagePresentation } from "../interactive/payload.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { isPluginInlineViewVersion } from "../shared/plugin-inline-view.js";
import type { PluginNotice } from "../shared/plugin-notice.js";
import { PLUGIN_NOTICE_KIND } from "../shared/transcript-only-openclaw-assistant.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { chatRef, type ChatRef } from "./chat-ref.js";

export type SessionGeneration = Readonly<
  Pick<ChatRef, "agentId" | "storePath" | "sessionKey"> & {
    sessionId: string;
    lifecycleRevision: string | null;
  }
>;

const SESSION_NOTICE_COMPLETION_RETENTION = {
  idPrefix: "plugin-notice:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const;

export type SessionNotice = {
  type: string;
  text: string;
  data: Record<string, unknown>;
  viewVersion?: number;
  presentation?: MessagePresentation;
};

export type PostSessionNoticeParams = {
  generation: SessionGeneration;
  notice: SessionNotice;
  idempotencyKey: string;
  systemEvent?: string;
  deliver?: { skipChannels?: readonly string[] };
};

export type PostSessionNoticeResult =
  | { status: "posted"; delivered: boolean }
  | { status: "skipped"; reason: "session-changed" }
  | { status: "failed"; stage: "delivery" | "transcript"; error: string };

export async function captureSessionGeneration(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  storePath?: string;
}): Promise<SessionGeneration | undefined> {
  const { agentId, sessionKey } = params;
  const storePath =
    params.storePath ?? resolveSessionStorePathCore(params.config.session?.store, { agentId });
  return await readCurrentEntry({ agentId, storePath, sessionKey }, (entry) =>
    entry?.sessionId
      ? {
          agentId,
          storePath,
          sessionKey,
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision ?? null,
        }
      : undefined,
  );
}

async function readCurrentEntry<T>(
  target: Pick<SessionGeneration, "agentId" | "storePath" | "sessionKey">,
  consume: (entry: InternalSessionEntry | undefined) => T,
): Promise<T> {
  return await withSessionEntriesFromStoresInWorker(
    [
      {
        agentId: target.agentId,
        storePath: target.storePath,
        sessionKeys: [target.sessionKey],
        projection: "exact",
        snapshotFields: [],
      },
    ],
    ([read]) =>
      consume(read?.result.entries.find((row) => row.sessionKey === target.sessionKey)?.entry),
    { ordered: true },
  );
}

export async function postSessionNotice(
  params: PostSessionNoticeParams & {
    config: OpenClawConfig;
    pluginId: string;
    pluginOwner?: { assertCurrent?: () => void };
    ownerPost?: { onRetryableNoSend: () => void; onChannelRejected: () => void };
    onlyTo?: { channel?: string; to?: string; accountId?: string; threadId?: string | number };
  },
): Promise<PostSessionNoticeResult> {
  const { config, generation, notice, idempotencyKey } = params;
  if (notice.viewVersion !== undefined && !isPluginInlineViewVersion(notice.viewVersion)) {
    throw new Error("Plugin notice viewVersion must be an integer from 1 to 65535.");
  }
  let revoked: { error: unknown } | undefined;
  const assertCurrent = () => {
    try {
      params.pluginOwner?.assertCurrent?.();
    } catch (error) {
      revoked ??= { error };
      throw error;
    }
  };
  const rethrowRevocation = () => {
    if (revoked) {
      throw revoked.error;
    }
  };
  let retryableNoSend = true;
  try {
    const { agentId, sessionKey } = generation;
    const route = params.deliver
      ? await extractDeliveryInfo(sessionKey, { cfg: config })
      : undefined;
    const current = await readCurrentEntry(generation, (entry) => {
      if (
        entry?.sessionId !== generation.sessionId ||
        (entry.lifecycleRevision ?? null) !== generation.lifecycleRevision
      ) {
        return undefined;
      }
      assertCurrent();
      if (params.systemEvent) {
        const key = resolveSystemEventQueueKey(sessionKey, agentId);
        retryableNoSend = false;
        enqueueSystemEvent(params.systemEvent, { sessionKey: key });
      }
      return entry;
    });
    if (!current) {
      return { status: "skipped", reason: "session-changed" };
    }
    const target = route?.deliveryContext;
    const channel = target?.channel ? normalizeMessageChannel(target.channel) : undefined;
    const planned =
      channel &&
      target?.to &&
      isDeliverableMessageChannel(channel) &&
      !params.deliver?.skipChannels?.includes(channel) &&
      (!params.onlyTo ||
        (normalizeMessageChannel(params.onlyTo.channel) === channel &&
          params.onlyTo.to === target.to &&
          normalizeAccountId(params.onlyTo.accountId) === normalizeAccountId(target.accountId) &&
          String(params.onlyTo.threadId ?? "") ===
            String(route?.threadId ?? target.threadId ?? "")))
        ? {
            channel,
            to: target.to,
            accountId: target.accountId,
            threadId: route?.threadId ?? target.threadId,
          }
        : undefined;
    const delivery =
      planned &&
      (await import("./send-policy.js")).resolveSendPolicy({
        cfg: config,
        entry: current,
        sessionKey,
        channel: planned.channel,
      }) !== "deny"
        ? planned
        : undefined;
    let channelRejected = false;
    if (delivery) {
      assertCurrent();
      try {
        const { sendDurableMessageBatchCore, durableMessageBatchMayHaveReachedRecipient } =
          await import("../channels/message/runtime.js");
        const request = {
          cfg: config,
          ...delivery,
          payloads: [
            notice.presentation
              ? { text: notice.text, presentation: notice.presentation }
              : { text: notice.text },
          ],
          session: buildOutboundSessionContext({ cfg: config, sessionKey, agentId }),
          transcriptDisplayOnly: params.ownerPost ? true : undefined,
          deliveryIntentId: `${SESSION_NOTICE_COMPLETION_RETENTION.idPrefix}${params.pluginId}:${idempotencyKey}`,
          reusePendingDeliveryIntent: true,
          completionRetention: SESSION_NOTICE_COMPLETION_RETENTION,
          ...(params.pluginOwner
            ? { deliveryCompletion: { kind: "plugin-notice" as const, pluginId: params.pluginId } }
            : {}),
          bestEffort: true,
          assertDirectAdapterHandoff: assertCurrent,
        } satisfies Parameters<typeof sendDurableMessageBatchCore>[0];
        const sessionGeneration = chatRef(generation);
        const unsentBeforeDelivery = retryableNoSend;
        retryableNoSend = false;
        const send = await sendDurableMessageBatchCore(
          request,
          undefined,
          undefined,
          sessionGeneration,
        );
        if (
          params.ownerPost &&
          unsentBeforeDelivery &&
          !durableMessageBatchMayHaveReachedRecipient(send)
        ) {
          if (send.status === "suppressed") {
            // Reusing a pending or completed intent can return no visible result.
            retryableNoSend = send.reason !== "no_visible_result";
          } else if (send.status === "failed" && !isDeliveryRecoveryOwnedRetry(send.error)) {
            // Only the owner notice can finish privately after a permanent refusal.
            // A recovery worker with custody might still deliver the channel message.
            channelRejected =
              isOutboundDeliveryError(send.error) &&
              send.error.queueCustody === "released" &&
              resolveDeliveryNotSentRetryability(send.error) === false;
            retryableNoSend = channelRejected || isRetryableDeliveryNotSentError(send.error);
            if (channelRejected) {
              params.ownerPost.onChannelRejected();
            }
          }
        }
        if ((send.status === "failed" || send.status === "partial_failed") && !channelRejected) {
          throw send.error;
        }
      } catch (error) {
        rethrowRevocation();
        return { status: "failed", stage: "delivery", error: String(error) };
      }
    }
    const marker: PluginNotice = {
      kind: PLUGIN_NOTICE_KIND,
      pluginId: params.pluginId,
      type: notice.type,
      data: notice.data,
      ...(notice.viewVersion === undefined ? {} : { viewVersion: notice.viewVersion }),
    };
    assertCurrent();
    try {
      const { appendAssistantMessageToSessionTranscript } =
        await import("../config/sessions/transcript.runtime.js");
      const unsentBeforeAppend = retryableNoSend;
      const appended = await appendAssistantMessageToSessionTranscript({
        agentId,
        sessionKey,
        storePath: generation.storePath,
        expectedSessionId: generation.sessionId,
        expectedLifecycleRevision: generation.lifecycleRevision,
        text: notice.text,
        idempotencyKey,
        deliveryMirror: marker,
        config,
        assertCurrent,
        onCommitAttempt: () => {
          retryableNoSend = false;
        },
      });
      retryableNoSend = unsentBeforeAppend && !appended.ok && appended.code === "session-rebound";
      rethrowRevocation();
      if (!appended.ok) {
        return { status: "failed", stage: "transcript", error: appended.reason };
      }
    } catch (error) {
      rethrowRevocation();
      return { status: "failed", stage: "transcript", error: String(error) };
    }
    return { status: "posted", delivered: Boolean(delivery) && !channelRejected };
  } finally {
    if (retryableNoSend) {
      params.ownerPost?.onRetryableNoSend();
    }
  }
}
