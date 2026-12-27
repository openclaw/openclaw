import { createMemo, For } from "solid-js";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { registerChatOutboxRecoveryEnglish } from "../../i18n/locales/en-chat-outbox-recovery.ts";
import { loadDurableComposerStore } from "../../lib/chat/composer-draft-store.ts";
import type { discardChatOutboxRecovery } from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import {
  parseStoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store.ts";
import { formatDateTimeMs } from "../../lib/format.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import type {
  RecoveryEntry,
  RecoveryHost,
  RecoveryMutation,
} from "./chat-outbox-recovery-contract.ts";
import type { RecoveryActions } from "./chat-outbox-recovery.tsx";

registerEnglishCatalog(registerChatOutboxRecoveryEnglish);

type RecoveryContentProps = {
  rows: RecoveryEntry[];
  host: RecoveryHost | undefined;
  busy: boolean;
  canRecover: boolean;
  actions: RecoveryActions;
};

async function changeRecovery(
  pane: RecoveryActions,
  entry: RecoveryEntry,
  operation: "restore" | "discard",
) {
  const { host, identity } = pane.props;
  const currentView = () =>
    pane.isConnected() && pane.props.host === host && pane.props.identity === identity;
  try {
    const result = await pane.commit(function* (target, owner) {
      const { client, connectionEpoch, currentSessionId } = target;
      const restoring = operation === "restore";
      const isCurrent = () =>
        currentView() &&
        target === host &&
        target.client === client &&
        target.connectionEpoch === connectionEpoch &&
        JSON.stringify(pane.readOwner()) === JSON.stringify(owner) &&
        (!restoring ||
          (target.currentSessionId === currentSessionId &&
            !target.chatMessage &&
            !target.chatGoalDraftMode &&
            !target.chatReplyTarget &&
            !target.chatAttachments.length &&
            !target.chatQueue.length));
      try {
        return yield* executeRecoveryMutation(
          entry,
          operation,
          target,
          owner,
          isCurrent,
          pane.setError,
        );
      } catch {
        if (pane.isActive() && (restoring || isCurrent())) {
          pane.setError(t("chat.outboxRecoveryStorageFailed"));
        }
        return undefined;
      }
    });
    if (result && currentView()) {
      if (result === "restored") {
        pane.props.onRestored?.();
      }
      await pane.refresh();
    }
  } catch {
    if (currentView()) {
      pane.setError(t("chat.outboxRecoveryStorageFailed"));
    }
  }
}

function* executeRecoveryMutation(
  entry: RecoveryEntry,
  operation: "restore" | "discard",
  host: RecoveryHost,
  owner: Parameters<RecoveryMutation>[1],
  isCurrent: () => boolean,
  setError: (error: string) => void,
): ReturnType<RecoveryMutation> {
  const restoring = operation === "restore";
  if (!restoring) {
    const confirmed: boolean = yield Promise.resolve().then(() =>
      isCurrent()
        ? showConfirmDialog({
            title: t("chat.outboxRecoveryDeleteTitle"),
            message: t("chat.outboxRecoveryDeleteConfirm"),
            details: details(entry),
            confirmLabel: t("chat.outboxRecoveryDelete"),
            danger: true,
          })
        : false,
    );
    if (!confirmed || !isCurrent()) {
      return undefined;
    }
    let result: ReturnType<typeof discardChatOutboxRecovery>;
    if ("id" in entry) {
      const {
        discardChatOutboxRecovery,
      }: typeof import("../../lib/chat/outbox-recovery-mutations.runtime.ts") =
        yield import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
      if (!isCurrent()) {
        return undefined;
      }
      result = discardChatOutboxRecovery(host, entry, isCurrent);
    } else {
      const store: Awaited<ReturnType<typeof loadDurableComposerStore>> =
        yield loadDurableComposerStore();
      const discarded: Awaited<ReturnType<typeof store.discardDurableComposerRecovery>> =
        yield store.discardDurableComposerRecovery(owner, entry, isCurrent);
      result = discarded.status;
    }
    if (!isCurrent()) {
      return undefined;
    }
    if (result === "discarded") {
      return "discarded" as const;
    }
    setError(
      t(
        result === "conflict"
          ? "chat.outboxRecoveryDeleteConflict"
          : "chat.outboxRecoveryStorageFailed",
      ),
    );
    return undefined;
  }
  const {
    captureChatOutboxRecoveryDestination,
    restoreChatOutboxRecovery,
  }: typeof import("../../lib/chat/outbox-recovery-mutations.runtime.ts") =
    yield import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
  if (!isCurrent()) {
    setError(t("chat.outboxRecoveryConflict"));
    return undefined;
  }
  const scope = { sessionKey: host.sessionKey };
  const destination = captureChatOutboxRecoveryDestination(host, scope);
  if (!destination) {
    setError(t("chat.outboxRecoveryConflict"));
    return undefined;
  }
  const durableScope = { ...owner, scopeKey: `chat:v3:${destination.storeSessionKey}` };
  const store: Awaited<ReturnType<typeof loadDurableComposerStore>> =
    yield loadDurableComposerStore();
  const before: Awaited<ReturnType<typeof store.readDurableComposerDraft>> =
    yield store.readDurableComposerDraft(durableScope);
  if (before.status === "storage-failed") {
    setError(t("chat.outboxRecoveryStorageFailed"));
    return undefined;
  }
  if (before.status === "found" || !isCurrent()) {
    setError(t("chat.outboxRecoveryConflict"));
    return undefined;
  }
  const confirmed: boolean = yield Promise.resolve().then(() =>
    isCurrent()
      ? showConfirmDialog({
          title: t("chat.outboxRecoveryReviewTitle"),
          message: t("chat.outboxRecoveryConfirm", {
            chat: chatName(host, destination.liveScope.sessionKey),
          }),
          details: details(entry),
          confirmLabel: t("chat.outboxRecoveryRestore"),
        })
      : false,
  );
  if (!confirmed || !isCurrent()) {
    return undefined;
  }
  const currentDraft: Awaited<ReturnType<typeof store.readDurableComposerDraft>> =
    yield store.readDurableComposerDraft(durableScope);
  if (!isCurrent() || JSON.stringify(currentDraft) !== JSON.stringify(before)) {
    setError(t("chat.outboxRecoveryConflict"));
    return undefined;
  }
  let result:
    | ReturnType<typeof restoreChatOutboxRecovery>
    | Awaited<ReturnType<typeof store.restoreDurableComposerRecovery>>["status"];
  if ("id" in entry) {
    result = restoreChatOutboxRecovery(host, entry, destination, before.revision ?? 0);
  } else {
    const restored: Awaited<ReturnType<typeof store.restoreDurableComposerRecovery>> =
      yield store.restoreDurableComposerRecovery(
        durableScope,
        entry,
        before.revision ?? 0,
        before.writeId,
        () =>
          isCurrent() &&
          JSON.stringify(captureChatOutboxRecoveryDestination(host, scope)) ===
            JSON.stringify(destination),
        destination.revision,
      );
    result = restored.status;
  }
  if (result === "restored" || result === "persisted") {
    return "restored" as const;
  }
  setError(
    t(
      result === "destination-mismatch"
        ? "chat.outboxRecoveryDestinationMismatch"
        : result === "destination-unavailable"
          ? "chat.outboxRecoveryDestinationUnavailable"
          : result === "conflict"
            ? "chat.outboxRecoveryConflict"
            : "chat.outboxRecoveryStorageFailed",
    ),
  );
  return undefined;
}

function chatName(host: RecoveryHost, sessionKey: string) {
  const row = host.sessionsResult?.sessions.find((session) => session.key === sessionKey);
  return resolveSessionDisplayName(sessionKey, row);
}

function preview(entry: RecoveryEntry) {
  const text =
    "id" in entry
      ? entry.session.draft || entry.session.queue?.find((item) => item.text.trim())?.text
      : entry.text;
  if (text?.trim()) {
    return text.trim();
  }
  const attachments =
    "id" in entry
      ? (entry.session.queue ?? [])
          .flatMap((item) => item.attachments ?? [])
          .map((a) => a.fileName ?? a.mimeType)
      : entry.attachmentNames;
  if (attachments.length) {
    return t("chat.outboxRecoveryAttachments", { files: attachments.join(", ") });
  }
  const { goalMode: goal, replyTarget: reply } = "id" in entry ? entry.session : entry;
  if (goal) {
    return t("chat.outboxRecoveryGoal");
  }
  if (reply) {
    return t("chat.outboxRecoveryReply", { text: reply.text });
  }
  return t("chat.outboxRecoveryQueued");
}
function details(entry: RecoveryEntry) {
  const session = "id" in entry ? entry.session : null;
  const text = "id" in entry ? entry.session.draft : entry.text;
  const { goalMode: goal, replyTarget: reply } = "id" in entry ? entry.session : entry;
  const attachmentNames = "id" in entry ? [] : entry.attachmentNames;
  return [
    text?.trim(),
    goal ? t("chat.outboxRecoveryGoal") : "",
    reply ? t("chat.outboxRecoveryReply", { text: reply.text }) : "",
    attachmentNames.length
      ? t("chat.outboxRecoveryAttachments", { files: attachmentNames.join(", ") })
      : "",
    ...(session?.queue ?? []).flatMap((item) => [
      item.text.trim(),
      item.attachments?.length
        ? t("chat.outboxRecoveryAttachments", {
            files: item.attachments
              .map((attachment) => attachment.fileName ?? attachment.mimeType)
              .join(", "),
          })
        : "",
      item.attachmentStorageError ? t("chat.outboxRecoveryAttachmentMissing") : "",
    ]),
  ]
    .filter(Boolean)
    .join("\n\n");
}
function RecoveryRow(props: {
  entry: RecoveryEntry;
  host: RecoveryHost | undefined;
  busy: boolean;
  canRecover: boolean;
  actions: RecoveryActions;
}) {
  const view = createMemo(() => {
    const entry = props.entry;
    const scope = parseStoredChatOutboxScope("id" in entry ? entry.sourceScopeKey : entry.scopeKey);
    const currentScope = props.host
      ? resolveStoredUiConversationIdentity(props.host, props.host.sessionKey)
      : undefined;
    const source =
      scope &&
      !["global", "main"].includes(scope.sessionKey) &&
      (!currentScope || storedChatOutboxScopeKey(scope) !== storedChatOutboxScopeKey(currentScope))
        ? props.host?.sessionsResult?.sessions.find((row) => row.key === scope.sessionKey)
        : undefined;
    const updatedAt = "id" in entry ? entry.session.updatedAt : entry.updatedAt;
    const queued = "id" in entry && Boolean(entry.session.queue?.length);
    return {
      source,
      updatedAt,
      queued,
      sourceLabel: source ? resolveSessionDisplayName(source.key, source) : "",
    };
  });
  return (
    <div
      class="chat-outbox-recovery-row"
      title={
        view().updatedAt > 0
          ? t("chat.outboxRecoveryUpdated", {
              time: formatDateTimeMs(view().updatedAt, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })
          : ""
      }
    >
      <span class="chat-outbox-recovery__kind">
        {t(view().queued ? "chat.outboxRecoveryQueued" : "chat.outboxRecoveryDraft")}
      </span>
      <span class="chat-outbox-recovery__preview">{preview(props.entry)}</span>
      {view().source ? (
        <span class="chat-outbox-recovery__source">
          {t("chat.outboxRecoverySource", {
            chat: view().sourceLabel,
          })}
        </span>
      ) : null}
      <div class="chat-outbox-recovery__actions">
        <button
          class="btn btn--sm"
          disabled={props.busy || !props.canRecover}
          onClick={() => void changeRecovery(props.actions, props.entry, "restore")}
        >
          {t("chat.outboxRecoveryRestore")}
        </button>
        <button
          class="btn btn--sm"
          disabled={props.busy || !props.canRecover}
          onClick={() => void changeRecovery(props.actions, props.entry, "discard")}
        >
          {t("chat.outboxRecoveryDelete")}
        </button>
      </div>
    </div>
  );
}
export function ChatOutboxRecoveryContent(props: RecoveryContentProps) {
  return (
    <For
      each={props.rows}
      keyed={(entry) => ("id" in entry ? `outbox:${entry.id}` : `draft:${entry.scopeKey}`)}
    >
      {(entry) => (
        <RecoveryRow
          entry={entry()}
          host={props.host}
          busy={props.busy}
          canRecover={props.canRecover}
          actions={props.actions}
        />
      )}
    </For>
  );
}
