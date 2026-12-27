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
import { loadExistingComposerStore } from "../../lib/chat/composer-draft-store.ts";
import "../../styles/chat/outbox-recovery.css";
import {
  readOutboxRecoverySource,
  type ChatOutboxRecoveryEntry,
} from "../../lib/chat/outbox-recovery.ts";
import {
  storageTargetForGateway,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import type { RecoveryHost, RecoveryMutation } from "./chat-outbox-recovery-contract.ts";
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

function hasReceipts(entries: ChatOutboxRecoveryEntry[]) {
  return entries.some((entry) => entry.session.queue?.some((item) => item.sendRunId));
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
        if (hasReceipts(entries())) {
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
    if (!host || !owner) {
      setDrafts([]);
      setEntries([]);
      setError("");
      return;
    }
    let blocked = false;
    let storageFailed = false;
    let pendingSources = 2;
    const settleSource = () => {
      pendingSources -= 1;
      // Keep an existing warning until every independent source has answered.
      if (isCurrent() && (storageFailed || pendingSources === 0)) {
        setError(
          storageFailed
            ? t("chat.outboxRecoveryStorageFailed")
            : blocked
              ? t("chat.outboxRecoveryFull")
              : "",
        );
      }
    };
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
          setDrafts(result?.entries ?? []);
        }
      } catch {
        storageFailed = true;
      } finally {
        settleSource();
      }
    })();
    try {
      const source = readOutboxRecoverySource(host);
      blocked = source.blocked;
      if (source.legacy || Object.keys(source.recovery).length) {
        const { readChatOutboxRecovery } =
          await import("../../lib/chat/outbox-recovery.runtime.ts");
        if (!isCurrent()) {
          return;
        }
        const recovery = readChatOutboxRecovery(host, source);
        setEntries(recovery.entries);
        if (hasReceipts(recovery.entries)) {
          const { retireDeliveredChatOutboxRecovery } =
            await import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
          if (!isCurrent()) {
            return;
          }
          const result = retireDeliveredChatOutboxRecovery(host, recovery.entries);
          if (result !== "unchanged") {
            const next = readChatOutboxRecovery(host);
            blocked = next.blocked;
            setEntries(next.entries);
          }
          storageFailed ||= result === "storage-failed";
        }
      } else {
        setEntries([]);
      }
    } catch {
      storageFailed = true;
    } finally {
      settleSource();
    }
    await preparingDrafts;
  }

  const commit = action(function* (work: RecoveryMutation): ReturnType<RecoveryMutation> {
    const host = props.host;
    const owner = readOwner();
    if (!host || !owner || changeInFlight || !isConnected()) {
      return undefined;
    }
    changeInFlight = true;
    setBusy(true);
    setError("");
    try {
      return yield* work(host, owner);
    } finally {
      changeInFlight = false;
    }
  });
  const controls = {
    props,
    commit,
    isConnected,
    isActive: () => active,
    readOwner,
    setError,
    refresh,
  };
  return { rows, error, busy, canRecover: () => readOwner() !== null, controls };
}

export type RecoveryControls = ReturnType<typeof createChatOutboxRecovery>["controls"];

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
                      controls={recovery.controls}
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
