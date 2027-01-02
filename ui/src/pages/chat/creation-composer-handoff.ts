import { t } from "../../i18n/index.ts";
import { chatQueueOrderKey } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { CreationComposerTransfer } from "../new-session/creation-composer.ts";
import { setChatError } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { formatChatQueueAdmissionError } from "./chat-send-support.ts";
import {
  captureOutboxPayloadOwner,
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";

type CreatedComposerQueue = Pick<
  CreationComposerTransfer,
  "sessionKey" | "sessionId" | "initialRejected" | "isCurrent" | "complete" | "onInvalidate"
> & { inputs: ChatQueueItem[] };

const stagedTransfers = new WeakMap<
  CreatedComposerQueue,
  { owner: ReturnType<typeof chatOutboxOwner>; host: ChatHost }
>();
const transferAdmissions = new WeakMap<CreatedComposerQueue, Promise<boolean>>();

export function admitCreatedComposerQueue(
  host: ChatHost,
  transfer: CreatedComposerQueue,
): Promise<boolean> {
  const previous = transferAdmissions.get(transfer);
  let complete = false;
  const admission = (
    previous
      ? previous.then(
          (settled) => settled || performCreatedComposerAdmission(host, transfer),
          () => performCreatedComposerAdmission(host, transfer),
        )
      : performCreatedComposerAdmission(host, transfer)
  )
    .then((settled) => {
      complete = settled;
      return settled;
    })
    .finally(() => {
      if (!complete && transferAdmissions.get(transfer) === admission) {
        transferAdmissions.delete(transfer);
      }
    });
  transferAdmissions.set(transfer, admission);
  return admission;
}

async function performCreatedComposerAdmission(
  host: ChatHost,
  transfer: CreatedComposerQueue,
): Promise<boolean> {
  if (!transfer.inputs.length) {
    transfer.complete();
    return true;
  }
  const submitting = transfer.inputs.some((input) => input.sendState === "submitting");
  if (
    !areUiSessionKeysEquivalent(host.sessionKey, transfer.sessionKey) ||
    !transfer.isCurrent() ||
    !host.client ||
    (!submitting && (!host.connected || !host.client.recoveryScopeReady))
  ) {
    return false;
  }
  const sessionKey = transfer.sessionKey;
  const owner = chatOutboxOwner(host);
  const captured = captureChatOutboxAdmission(host, sessionKey);
  if (!captured.owner) {
    return false;
  }
  const ownsPayloads = captureOutboxPayloadOwner(host, captured.scope);
  const client = host.client;
  const current = () =>
    transfer.isCurrent() &&
    areUiSessionKeysEquivalent(host.sessionKey, sessionKey) &&
    (submitting || (host.connected && host.client === client && client.recoveryScopeReady)) &&
    ownsPayloads() &&
    stagedTransfers.get(transfer)?.host === host;
  const stagedOwner = stagedTransfers.get(transfer);
  if (stagedOwner && stagedOwner.owner !== owner) {
    return false;
  }
  if (!stagedOwner) {
    let unsubscribe = () => {};
    owner.admissions.hold(
      captured.scope,
      transfer.inputs.map((input) => input.id),
      () => {
        unsubscribe();
        transfer.complete();
      },
    );
    unsubscribe = transfer.onInvalidate(() => {
      for (const input of transfer.inputs) {
        owner.admissions.release(input.id);
      }
    });
    const sender = resolveCurrentUserIdentity(host.hello, client?.instanceId, host.selfUser);
    const existing = owner.snapshot(host, captured.scope);
    const firstOrder =
      existing.length && !transfer.initialRejected
        ? Math.min(...existing.map(chatQueueOrderKey)) - transfer.inputs.length
        : undefined;
    transfer.inputs.forEach((input, index) =>
      owner.keep(
        host,
        captured.scope,
        {
          ...input,
          ...captured.scope,
          routingSessionKey: resolveUiConversationIdentity(host, sessionKey, captured.scope.agentId)
            .sessionKey,
          ...(firstOrder !== undefined ? { orderKey: firstOrder + index } : {}),
          sessionId: transfer.sessionId,
          sendRunId: submitting ? undefined : generateUUID(),
          sendAttempts: 0,
          sendState: submitting ? "submitting" : "held",
          ...(sender ? { sender } : {}),
          sendError: transfer.initialRejected ? t("newSession.followUpsPaused") : undefined,
        },
        true,
      ),
    );
    stagedTransfers.set(transfer, { owner, host });
  } else {
    stagedOwner.host = host;
  }
  const staged = transfer.inputs.flatMap((input) => {
    const item = owner.locate(host, input.id)?.item;
    return item ? [item] : [];
  });
  try {
    const [{ deliverChatQueueItem }, { resumeStoredChatOutboxes }] = await Promise.all([
      import("./chat-send-delivery.ts"),
      import("./chat-send-actions.ts"),
    ]);
    const admitted: ChatQueueItem[] = [];
    let failure: string | undefined;
    for (const item of staged) {
      if (!current()) {
        return false;
      }
      const before = owner.locate(host, item.id);
      if (!before || !sameQueuedDeliveryVersion(before.item, item)) {
        continue;
      }
      if (before.durable) {
        admitted.push(before.item);
        continue;
      }
      try {
        const payload = await prepareOutboxPayload(host, item);
        const retained = current() ? owner.locate(host, item.id)?.item : undefined;
        if (!current() || !retained || !sameQueuedDeliveryVersion(retained, item)) {
          if (payload.status === "ready") {
            retireOutboxPayload(payload.update);
          }
          if (!current()) {
            return false;
          }
          continue;
        }
        if (payload.status === "failed") {
          const error = outboxPayloadError(payload.reason);
          if (!submitting) {
            failure = error;
          }
          owner.change(
            host,
            item.id,
            (entry) => ({
              ...entry,
              sendState: submitting ? "failed" : entry.sendState,
              sendError: error,
            }),
            true,
          );
          continue;
        }
        const prepared = {
          ...item,
          ...payload.update,
          ...(submitting
            ? {
                sendRunId: item.sendRunId ?? generateUUID(),
                sendState: reconnectSafeQueuedSendState(host),
              }
            : {}),
        };
        const result = owner.admit(host, captured, prepared);
        if (result === "admitted") {
          admitted.push(prepared);
          continue;
        }
        if (submitting && result !== "unverified" && !prepared.attachments?.length) {
          admitted.push(owner.keep(host, captured.scope, prepared, true));
          owner.admissions.release(item.id);
          continue;
        }
        failure = formatChatQueueAdmissionError(result, false);
        if (submitting) {
          if (result !== "unverified") {
            owner.keep(
              host,
              captured.scope,
              { ...prepared, sendState: "failed", sendError: failure },
              true,
            );
          }
        } else if (result === "unverified") {
          owner.change(host, item.id, (entry) => ({ ...entry, sendError: failure }));
        } else {
          retireOutboxPayload(prepared);
          owner.change(
            host,
            item.id,
            (entry) => ({ ...entry, attachmentPayload: undefined, sendError: failure }),
            true,
          );
        }
      } catch (error) {
        if (submitting) {
          throw error;
        }
        failure = formatUiError(error);
        if (current()) {
          owner.change(host, item.id, (entry) => ({ ...entry, sendError: failure }), true);
        }
      }
    }
    if (!current()) {
      return false;
    }
    if (failure) {
      setChatError(host, failure);
    } else if (submitting) {
      for (const item of admitted) {
        host.autoRetryRunId = item.sendRunId;
        await deliverChatQueueItem(host, item, {
          routingSessionKey: transfer.sessionKey,
          storageMode: owner.hasVolatile(host, item.id) ? "memory" : "durable",
          userInitiated: true,
        });
      }
    } else if (!transfer.initialRejected) {
      const updates = admitted
        .filter((item) => owner.locate(host, item.id))
        .map(({ id }) => ({
          id,
          update: (item: ChatQueueItem): ChatQueueItem => ({
            ...item,
            sendState: "waiting-idle",
            sendError: undefined,
          }),
        }));
      if (updates.length && !owner.update(host, updates)) {
        setChatError(host, t("newSession.followUpsAdmissionFailed"));
      } else {
        void resumeStoredChatOutboxes(host);
      }
    }
    return true;
  } finally {
    if (submitting) {
      for (const item of staged) {
        owner.change(host, item.id, (entry) =>
          entry.sendState === "submitting" ? { ...entry, sendState: "held" } : entry,
        );
        if (owner.locate(host, item.id)?.item.sendState !== "failed") {
          owner.admissions.release(item.id);
        }
      }
    }
  }
}
