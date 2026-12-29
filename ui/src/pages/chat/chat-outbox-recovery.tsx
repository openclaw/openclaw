import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  For,
  lazy,
  onSettled,
  Show,
} from "solid-js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import type { DurableComposerRecoveryEntry } from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  loadDurableComposerStore,
  loadExistingComposerStore,
} from "../../lib/chat/composer-draft-store.ts";
import "../../styles/chat/outbox-recovery.css";
import {
  readChatOutboxRecovery,
  type ChatOutboxRecoveryEntry,
} from "../../lib/chat/outbox-recovery.ts";
import {
  storageTargetForGateway,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import type {
  RecoveryEntry,
  RecoveryHost,
  RecoveryMutation,
} from "./chat-outbox-recovery-contract.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatComposerEnglish);

const ChatOutboxRecoveryContent = lazy(() => import("./chat-outbox-recovery-content.tsx"), {
  export: "ChatOutboxRecoveryContent",
});

type RecoveryProps = {
  host: RecoveryHost | undefined;
  identity: string;
  onRestored?: () => void;
};

function isMirroredDraft(entry: ChatOutboxRecoveryEntry, draft: DurableComposerRecoveryEntry) {
  return (
    entry.id.startsWith("draft:") &&
    !entry.session.queue?.length &&
    entry.owner.gatewayOwner === draft.owner.gatewayOwner &&
    entry.owner.recoveryScope === draft.owner.recoveryScope &&
    draft.scopeKey === `chat:v3:${entry.sourceScopeKey}` &&
    draft.revision === entry.session.draftRevision &&
    draft.attachmentVersion !== undefined &&
    draft.attachmentVersion === entry.session.draftAttachmentVersion &&
    draft.text === (entry.session.draft ?? "")
  );
}

function createChatOutboxRecovery(props: RecoveryProps, element: () => HTMLElement) {
  const [entries, setEntries] = createSignal<ChatOutboxRecoveryEntry[]>([]);
  const [drafts, setDrafts] = createSignal<DurableComposerRecoveryEntry[]>([]);
  const [failure, setError] = createSignal("");
  const [busy, setBusy] = createOptimistic(false);
  const error = () => (busy() ? "" : failure());
  const rows = createMemo(() => [...entries(), ...drafts()]);
  let generation = 0;
  let refreshQueued = false;
  let active = true;
  let changeInFlight = false;
  const isConnected = () => active && element().isConnected;
  const readOwner = () => {
    const host = props.host;
    const recoveryScope = host && readOfflineStorageScope(host);
    return host && !host.selectedChatSessionIncognito && recoveryScope
      ? {
          gatewayOwner: storageTargetForGateway(host.settings.gatewayUrl).gatewayOwner,
          recoveryScope,
        }
      : null;
  };
  onSettled(() => {
    const unsubscribe = subscribeStoredChatOutboxChanges(() => {
      if (refreshQueued) {
        return;
      }
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        if (isConnected()) {
          void refresh();
        }
      });
    });
    const host = props.host;
    let messages = host?.chatMessages;
    const stopReceipts =
      host &&
      chatRunPresentation(host).subscribe(() => {
        if (messages === host.chatMessages) {
          return;
        }
        messages = host.chatMessages;
        if (entries().some((entry) => entry.session.queue?.some((item) => item.sendRunId))) {
          void refresh();
        }
      });
    void refresh();
    return () => {
      active = false;
      unsubscribe();
      stopReceipts?.();
    };
  });
  async function refresh() {
    if (!active) {
      return;
    }
    const request = ++generation;
    const host = props.host;
    const owner = readOwner();
    const identity = props.identity;
    const client = host?.client;
    const connectionEpoch = host?.connectionEpoch;
    const isCurrent = () =>
      request === generation &&
      isConnected() &&
      props.host === host &&
      props.identity === identity &&
      host?.client === client &&
      host?.connectionEpoch === connectionEpoch &&
      JSON.stringify(readOwner()) === JSON.stringify(owner);
    if (!owner) {
      setDrafts([]);
      setEntries([]);
      setError("");
      return;
    }
    let recovery: ReturnType<typeof readChatOutboxRecovery> | null = null;
    let storageFailed = false;
    let pendingSources = 2;
    const settleSource = () => {
      pendingSources -= 1;
      // Keep an existing warning until every independent source has answered.
      if (isCurrent() && (storageFailed || pendingSources === 0)) {
        setError(
          storageFailed
            ? t("chat.outboxRecoveryStorageFailed")
            : recovery?.blocked
              ? t("chat.outboxRecoveryFull")
              : "",
        );
      }
    };
    let blocked: Set<string> | undefined;
    const publishEntries = () =>
      setEntries(
        (recovery?.entries ?? []).filter(
          (entry) =>
            !entry.id.startsWith("draft:") ||
            (blocked && !blocked.has(`chat:v3:${entry.sourceScopeKey}`)),
        ),
      );
    try {
      recovery = host ? readChatOutboxRecovery(host) : null;
      publishEntries();
    } catch {
      storageFailed = true;
    }
    const preparingDrafts = (async () => {
      try {
        const store = await loadExistingComposerStore();
        const result = await store?.prepareDurableComposerRecovery(owner);
        if (!isCurrent()) {
          return;
        }
        if (result?.status === "storage-failed") {
          storageFailed = true;
        } else {
          const stored = result?.entries ?? [];
          const unavailable = new Set<string>();
          const mirrors = recovery?.entries.filter((entry) =>
            stored.some((draft) => isMirroredDraft(entry, draft)),
          );
          if (host && mirrors?.length) {
            const { discardChatOutboxRecovery } =
              await import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
            if (!isCurrent()) {
              return;
            }
            for (const mirror of mirrors) {
              if (discardChatOutboxRecovery(host, mirror, isCurrent) !== "discarded") {
                unavailable.add(`chat:v3:${mirror.sourceScopeKey}`);
                storageFailed = true;
              }
            }
            recovery = readChatOutboxRecovery(host);
          }
          blocked = unavailable;
          publishEntries();
          setDrafts(stored.filter((draft) => !unavailable.has(draft.scopeKey)));
        }
      } catch {
        storageFailed = true;
      } finally {
        settleSource();
      }
    })();
    try {
      if (
        host &&
        recovery?.entries.some((entry) => entry.session.queue?.some((item) => item.sendRunId))
      ) {
        // Receipt retirement must not wait for the optional recovery view to load.
        const { retireDeliveredChatOutboxRecovery } =
          await import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
        if (!isCurrent()) {
          return;
        }
        const result = retireDeliveredChatOutboxRecovery(host, recovery.entries);
        if (result !== "unchanged") {
          recovery = readChatOutboxRecovery(host);
        }
        storageFailed ||= result === "storage-failed";
        publishEntries();
      }
    } catch {
      storageFailed = true;
    } finally {
      settleSource();
    }
    await preparingDrafts;
  }

  const commitRecovery = action(function* (
    entry: RecoveryEntry,
    operation: "restore" | "discard",
    executeMutation: RecoveryMutation,
  ): ReturnType<RecoveryMutation> {
    const host = props.host;
    const owner = readOwner();
    if (!host || !owner || changeInFlight || !isConnected()) {
      return undefined;
    }
    const identity = props.identity;
    const client = host.client;
    const sessionId = host.currentSessionId;
    const connectionEpoch = host.connectionEpoch;
    const restoring = operation === "restore";
    const isCurrent = () =>
      isConnected() &&
      props.host === host &&
      props.identity === identity &&
      host.client === client &&
      (!restoring || host.currentSessionId === sessionId) &&
      host.connectionEpoch === connectionEpoch &&
      JSON.stringify(readOwner()) === JSON.stringify(owner) &&
      (!restoring ||
        (!host.chatMessage &&
          !host.chatGoalDraftMode &&
          !host.chatReplyTarget &&
          !host.chatAttachments.length &&
          !host.chatQueue.length));
    changeInFlight = true;
    setBusy(true);
    setError("");
    try {
      // Keep admission and action lifetime here even when recovery controls load later.
      return yield* executeMutation({
        entry,
        operation,
        host,
        owner,
        isCurrent,
        setError,
        loadDraftStore: loadDurableComposerStore,
      });
    } catch {
      if (active && (restoring || isCurrent())) {
        setError(t("chat.outboxRecoveryStorageFailed"));
      }
    } finally {
      changeInFlight = false;
    }
    return undefined;
  });
  async function changeRecovery(
    entry: RecoveryEntry,
    operation: "restore" | "discard",
    executeMutation: RecoveryMutation,
  ) {
    const host = props.host;
    const identity = props.identity;
    try {
      const result = await commitRecovery(entry, operation, executeMutation);
      if (!result || !isConnected() || props.host !== host || props.identity !== identity) {
        return;
      }
      if (result === "restored") {
        props.onRestored?.();
      }
      await refresh();
    } catch {
      if (isConnected() && props.host === host && props.identity === identity) {
        setError(t("chat.outboxRecoveryStorageFailed"));
      }
    }
  }
  return { rows, error, busy, canRecover: () => readOwner() !== null, changeRecovery };
}

export function PaneOutboxRecovery(props: {
  state: RecoveryHost;
  identity: string;
  onRestored: () => void;
}) {
  let element!: HTMLElement;
  const scope = createMemo(
    () => ({ host: props.state, identity: props.identity, onRestored: () => props.onRestored() }),
    {
      equals: (previous, next) =>
        previous.host === next.host && previous.identity === next.identity,
    },
  );
  return (
    <openclaw-chat-outbox-recovery
      ref={(node) => {
        element = node;
      }}
    >
      <For each={[scope()]}>
        {(current) => {
          const recovery = createChatOutboxRecovery(current, () => element);
          return (
            <Show when={recovery.rows().length || recovery.error()}>
              <div class="chat-outbox-recovery">
                <Show when={recovery.error()}>
                  <div class="chat-outbox-recovery__error" role="alert" title={recovery.error()}>
                    {recovery.error()}
                  </div>
                </Show>
                <Show when={recovery.rows().length > 0}>
                  <ChatLazyBoundary>
                    <ChatOutboxRecoveryContent
                      rows={recovery.rows()}
                      host={current.host}
                      busy={recovery.busy()}
                      canRecover={recovery.canRecover()}
                      onChange={recovery.changeRecovery}
                    />
                  </ChatLazyBoundary>
                </Show>
              </div>
            </Show>
          );
        }}
      </For>
    </openclaw-chat-outbox-recovery>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-chat-outbox-recovery": HTMLAttributes<HTMLElement>;
    }
  }
}
