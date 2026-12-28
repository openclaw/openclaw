import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import {
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { visibleStoredSessionMatches } from "../../lib/sessions/navigation.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { isInitialChatHistoryUnavailable } from "./chat-history-state.ts";
import type { Reservation } from "./chat-outbox-admissions.ts";
import type { QueuedChatSendResult } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { readQueuedMessageById } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

const submissionActionIds = new WeakMap<Event, string>();
type PendingAdmission = {
  key: string;
  signatures: Set<string>;
  isCurrent(): boolean;
};
const pendingAdmissions = new WeakMap<ChatHost, Set<PendingAdmission>>();

type Admission = ReturnType<ReturnType<typeof chatOutboxOwner>["admissions"]["reserve"]>;
type SubmitReservation = Reservation & {
  ownsDraft?: (pane: ChatHost) => boolean;
};

export type ChatSubmitGuard = {
  reservation?: Exclude<Admission, false> & SubmitReservation;
  releaseAttachments(): void;
  preserveComposerAttachments(target: ChatHost): void;
  canRetireAttachment(attachment: ChatAttachment): boolean;
};

function yieldChatSubmitToInput(): Promise<void> {
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    const stopListening = listen(channel.port1, "message", () => {
      stopListening();
      channel.port1.close();
      channel.port2.close();
      resolve();
    });
    channel.port1.start();
    channel.port2.postMessage(undefined);
  });
}

export async function withChatSubmitHandoff(
  host: ChatHost,
  queued: ChatQueueItem,
  options: {
    yieldToInput: boolean;
    isCurrent: () => boolean;
    allowActiveRunSend: boolean;
    pendingSettings?: Promise<boolean>;
    onHandoff?: () => void;
  },
  deliver: (item: ChatQueueItem) => Promise<QueuedChatSendResult>,
): Promise<QueuedChatSendResult> {
  const startsImmediately =
    options.yieldToInput &&
    options.isCurrent() &&
    host.connected &&
    host.client &&
    !host.chatLoading &&
    !isInitialChatHistoryUnavailable(host) &&
    !options.pendingSettings &&
    queued.sendState === "waiting-idle" &&
    (queued.queueMode ||
      (options.allowActiveRunSend && !queued.intent) ||
      (!isChatBusy(host) &&
        !hasDirectSessionRun(host) &&
        host.chatQueue.find((item) => item.sendState !== "failed" || item.localCommandName)?.id ===
          queued.id));
  const submission =
    options.yieldToInput && host.connected && options.isCurrent()
      ? chatOutboxOwner(host).beginSubmission(host, queued.id, {
          inline: Boolean(startsImmediately),
          isCurrent: () => host.connected && options.isCurrent(),
        })
      : undefined;
  try {
    let current = queued;
    if (options.yieldToInput && !options.pendingSettings) {
      await yieldChatSubmitToInput();
      const pending =
        options.isCurrent() && visibleStoredSessionMatches(host, queued.sessionKey!, queued.agentId)
          ? readQueuedMessageById(host, queued.id)
          : null;
      if (
        !pending ||
        !sameQueuedDeliveryVersion(queued, {
          ...pending,
          sendState: pending.sendState === "submitting" ? "waiting-idle" : pending.sendState,
          orderKey: queued.orderKey,
        })
      ) {
        return "pending";
      }
      current = pending;
    }
    const delivery = deliver(current);
    options.onHandoff?.();
    return await delivery;
  } finally {
    submission?.release();
  }
}

export async function withChatSubmitGuard<T>(
  host: ChatHost,
  key: string,
  options: {
    action?: Event;
    attachments?: readonly ChatAttachment[];
    kind?: "payload" | "text";
    runId?: string;
    scope: StoredChatOutboxScope;
    isCurrent(): boolean;
  },
  run: (guard: ChatSubmitGuard) => Promise<T>,
): Promise<T | undefined> {
  let guardKey = key;
  const { action, scope } = options;
  if (action) {
    const actionId = submissionActionIds.get(action) ?? generateUUID();
    submissionActionIds.set(action, actionId);
    guardKey = `${key}\0${actionId}`;
  }
  const guards = (host.chatSubmitGuards ??= new Set<string>());
  let pending = pendingAdmissions.get(host);
  if (
    guards.has(guardKey) ||
    (options.kind !== "text" &&
      options.attachments?.length &&
      [...(pending ?? [])].some((claim) => claim.key === key && claim.isCurrent()))
  ) {
    return undefined;
  }
  const scopeKey = storedChatOutboxScopeKey(scope);
  const admission: PendingAdmission = {
    key,
    signatures: new Set(
      options.attachments?.map((attachment) => chatAttachmentDraftSignature("", [attachment])),
    ),
    isCurrent: () =>
      options.isCurrent() &&
      storedChatOutboxScopeKey(resolveUiConversationIdentity(host, host.sessionKey)) === scopeKey,
  };
  const reservation =
    options.kind && options.runId
      ? chatOutboxOwner(host).admissions.reserve(
          scope,
          options.runId,
          options.kind,
          options.kind === "payload" && admission.signatures.size
            ? (entry: SubmitReservation) => entry.ownsDraft?.(host)
            : undefined,
        )
      : undefined;
  if (reservation === false) {
    return undefined;
  }
  guards.add(guardKey);
  if (admission.signatures.size) {
    pending ??= new Set();
    pending.add(admission);
    pendingAdmissions.set(host, pending);
  }
  const releaseAttachments = () => {
    if (!pending?.delete(admission)) {
      return;
    }
    if (!pending.size) {
      pendingAdmissions.delete(host);
    }
  };
  const guard: ChatSubmitGuard = {
    reservation,
    releaseAttachments,
    preserveComposerAttachments: (target) => {
      for (const claim of pendingAdmissions.get(target) ?? []) {
        if (claim !== admission && claim.isCurrent()) {
          for (const signature of admission.signatures) {
            claim.signatures.delete(signature);
          }
        }
      }
    },
    canRetireAttachment: (attachment) => {
      const signature = chatAttachmentDraftSignature("", [attachment]);
      return (
        admission.isCurrent() &&
        admission.signatures.has(signature) &&
        ![...(pendingAdmissions.get(host) ?? [])].some(
          (claim) => claim.isCurrent() && claim.signatures.has(signature),
        )
      );
    },
  };
  try {
    return await run(guard);
  } finally {
    if (!guard.reservation?.verify) {
      guard.reservation?.release();
    }
    releaseAttachments();
    guards.delete(guardKey);
  }
}
