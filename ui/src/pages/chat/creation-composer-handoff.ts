import { t } from "../../i18n/index.ts";
import { chatQueueOrderKey } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { CreationComposerTransfer } from "../new-session/creation-composer.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

export type CreatedComposerQueue = Pick<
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
    const { admitCreatedComposerInputs } = await import("./chat-pane-handoff.runtime.ts");
    return await admitCreatedComposerInputs({
      host,
      owner,
      captured,
      current,
      transfer,
      staged,
      submitting,
    });
  } finally {
    if (submitting) {
      for (const item of staged) {
        owner.change(host, item.id, (entry) =>
          entry.sendState === "submitting" ? { ...entry, sendState: "held" } : entry,
        );
        owner.admissions.release(item.id);
      }
    }
  }
}
