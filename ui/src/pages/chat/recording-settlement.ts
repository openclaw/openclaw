import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { registerControlUiReloadGuard } from "../../app/document-reload-guard.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { recordedClip } from "../../lib/chat/outbox-store-codec.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { showToast } from "../../lib/toast.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { matchesRecording, recordingKey, recordingRequest } from "./recording-binding.ts";

const pending = new WeakMap<object, Map<string, Promise<boolean>>>();
export function settleRecording(host: ChatHost, item: ChatQueueItem, error?: unknown) {
  const client = host.client,
    run = item.sendRunId;
  if (!client || !host.connected || !run) {
    return Promise.resolve(false);
  }
  const owner = chatOutboxOwner(host);
  const jobs = pending.get(owner) ?? new Map<string, Promise<boolean>>();
  pending.set(owner, jobs);
  const prior = jobs.get(run);
  if (prior) {
    return prior;
  }
  const current = captureChatConnectionOwner(host);
  const work = async () => {
    const clip = recordedClip(item);
    const original = clip && recordingRequest(clip, run, host);
    let status = "local-only";
    if (original && host.hello?.features?.methods?.includes("chat.recording.recover")) {
      try {
        status = (await client.request<{ status: string }>("chat.recording.recover", original))
          .status;
      } catch {
        if (!current() || !host.connected) {
          return false;
        }
      }
    }
    if (!current() || owner !== chatOutboxOwner(host)) {
      return false;
    }
    const row = owner.locate(host, item.id)?.item;
    if (!row || row.sendRunId !== run || row.recordingResult) {
      return true;
    }
    if (status === "accepted" || status === "queued") {
      if (removeQueuedMessage(host, item.id) === "rejected") {
        return owner.retainLocalRecording(host, item);
      }
      if (clip) {
        releaseClip(host, clip.id);
      }
      if (host.currentSessionId === item.sessionId) {
        await loadChatHistory(host, { fresh: true });
      }
      return true;
    }
    const rejected =
      !clip?.recordingBinding &&
      !clip?.recordingRevision?.startsWith("rc1.") &&
      item.sendAttempts === 1 &&
      error instanceof GatewayRequestError &&
      error.gatewayCode === "INVALID_REQUEST" &&
      !error.retryable;
    const retry =
      status === "not-sent" &&
      clip?.recordingBinding &&
      matchesRecording(host, clip.recordingBinding);
    return (
      Boolean(
        updateQueuedMessage(host, item.id, (entry) => ({
          ...entry,
          recordingResult: retry
            ? "refused"
            : owner.hasVolatile(host, item.id)
              ? "unsaved"
              : rejected
                ? "rejected"
                : "local",
          sendState: "failed",
          sendError: undefined,
          waitingForInjection: undefined,
          offlineTarget: undefined,
          queueMode: undefined,
        })),
      ) || owner.retainLocalRecording(host, item)
    );
  };
  const job = Promise.resolve()
    .then(work)
    .finally(() => jobs.delete(run));
  jobs.set(run, job);
  return job;
}
const unsaved = new Map<string, () => void>();
export function protectUnsaved(host: { chatAttachments?: ChatAttachment[] }, clip: { id: string }) {
  if (unsaved.has(clip.id) || !host.chatAttachments?.some((a) => a.id === clip.id)) {
    return;
  }
  const warn = () => showToast({ severity: "error", message: t("chat.queue.unsavedRecording") });
  const stop = registerControlUiReloadGuard(() => false, warn);
  const unload = listen(window, "beforeunload", (e) => {
    e.preventDefault();
    e.returnValue = "";
  });
  const release = () => {
    stop();
    unload();
    unsaved.delete(clip.id);
  };
  unsaved.set(clip.id, release);
  host.chatAttachments = host.chatAttachments.map((a) =>
    a.id === clip.id ? { ...a, unsavedRecording: release } : a,
  );
}
export function releaseClip(host: ChatHost, id: string) {
  unsaved.get(id)?.();
  if (host.chatAttachments.some((a) => a.id === id)) {
    host.chatAttachments = host.chatAttachments.filter((a) => a.id !== id);
    host.composerDraftChanged?.();
  }
}
export async function retryRecording(host: ChatHost, item: ChatQueueItem) {
  const owner = chatOutboxOwner(host);
  const clip = recordedClip(item);
  const binding = clip?.recordingBinding;
  const original = clip && recordingRequest(clip, item.sendRunId, host);
  const latest = owner.locate(host, item.id);
  if (
    !latest ||
    latest.item.sendRunId !== item.sendRunId ||
    latest.item.recordingResult !== "refused" ||
    !binding ||
    !original
  ) {
    return;
  }
  const attempt = original.recordingAttempt.attempt + 1;
  const next = recordingKey(binding, attempt);
  if (!next || attempt > 9999 || !matchesRecording(host, binding)) {
    updateQueuedMessage(host, item.id, (row) => ({
      ...row,
      recordingResult: latest.durable ? "local" : "unsaved",
    }));
    return;
  }
  const queued = updateQueuedMessage(host, item.id, (row) => ({
    ...row,
    sendRunId: next.idempotencyKey,
    recordingResult: undefined,
    sendAttempts: 0,
    sendRequestStartedAtMs: undefined,
    sendState: "waiting-idle",
  }));
  if (queued) {
    await deliverChatQueueItem(host, queued, {
      storageMode: latest.durable ? "durable" : "memory",
      routingSessionKey: binding.sessionKey,
      userInitiated: true,
      expectedLeafEntryId: binding.expectedLeafEntryId,
    });
  }
}
