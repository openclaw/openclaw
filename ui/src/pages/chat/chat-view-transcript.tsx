import { createMemo, createSignal, For, merge, Show } from "solid-js";
import {
  readRunFailureNotice,
  type RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { loadChatPendingInputs } from "./chat-pending-inputs.ts";
import type { ChatProps, ChatViewFrame } from "./chat-view-frame.ts";
import { CompactAttachmentCard } from "./components/chat-attachment-card-header.tsx";
import { MessageImages } from "./components/chat-message-deferred.tsx";
import { ChatNotice } from "./components/chat-notice-view.tsx";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import { ChatThread } from "./components/chat-thread-view.tsx";

export type ChatTranscriptInput = {
  props: ChatProps;
  frame: ChatViewFrame;
  bindTranscriptViewport: (element: HTMLDivElement) => () => void;
};

export function ChatTranscriptCompanion(
  input: ChatTranscriptInput & { receipt?: RunFailureNotice },
) {
  const item = createMemo(() => {
    const saved = input.receipt;
    const error = input.frame.threadProps.fallbackRunError;
    const source = saved ?? error;
    if (!source) {
      return undefined;
    }
    return {
      kind: "notice" as const,
      key: saved ? `run-failure:${saved.runId}` : `fallback-run-error:${error?.runId ?? "local"}`,
      timestamp: 0,
      text: source.summary,
      runError: saved,
      fallbackRunError: error,
    };
  });
  return (
    <Show when={item()}>
      {(notice) => (
        <div class="chat-conversation-notices">
          <ChatNotice
            item={notice()}
            modelCatalog={input.frame.threadProps.modelCatalog}
            recovery={input.frame.threadProps}
          />
        </div>
      )}
    </Show>
  );
}

const SAVED_INPUT_HISTORY_HEIGHT_PX = 44;

export function ChatTranscript(input: ChatTranscriptInput) {
  const filtering = createMemo(() =>
    projectOwner(
      getTranscriptState(input.props.paneId).search,
      (owner) => owner.snapshot.open && Boolean(owner.snapshot.matches),
      Object.is,
    ),
  );
  const pinnedReceipt = createMemo(() => {
    const receipt = filtering().read() ? input.frame.failureReceipt() : undefined;
    return receipt && !input.frame.threadProps.failureRetirement?.(receipt.runId)
      ? receipt
      : undefined;
  });
  const thread = createMemo(() => {
    const props = input.frame.threadProps;
    const receipt = pinnedReceipt();
    if (!receipt) {
      return props;
    }
    const results = merge(props, {
      messages: props.messages.filter(
        (message) => readRunFailureNotice(message)?.runId !== receipt.runId,
      ),
    });
    return results;
  });
  const savedInputNavigation = <ChatSavedInputNavigation {...input} />;
  const hasSavedInputNavigation = () =>
    input.frame.pendingInputs &&
    (input.frame.pendingInputs.page.nextBefore !== undefined ||
      input.frame.pendingInputs.before !== undefined);
  return (
    <>
      <Show when={filtering().read()}>
        <ChatTranscriptCompanion {...input} receipt={pinnedReceipt()} />
      </Show>
      <ChatThread
        props={thread()}
        transcript={input.props.transcript}
        bindViewport={input.bindTranscriptViewport}
        historySupplement={
          hasSavedInputNavigation()
            ? {
                content: savedInputNavigation,
                height: SAVED_INPUT_HISTORY_HEIGHT_PX,
              }
            : undefined
        }
      >
        <Show when={input.props.catalogPreviewImage} keyed>
          {(image) => (
            <figure class="chat-thread-inner" aria-label={image.name}>
              <MessageImages
                images={[
                  {
                    url: `data:image/png;base64,${image.data}`,
                    fileName: image.name,
                    mimeType: image.mimeType,
                  },
                ]}
                options={{
                  onRequestOpenImage: input.frame.threadProps.onRequestOpenImage,
                  onOpenImage: input.frame.threadProps.onOpenImage,
                }}
              />
            </figure>
          )}
        </Show>
        <For each={input.props.catalogAttachments}>
          {(file) => {
            const [pending, setPending] = createSignal(false);
            const download = async () => {
              setPending(true);
              try {
                await input.props.onDownloadCatalogAttachment?.(file);
              } finally {
                setPending(false);
              }
            };
            return (
              <div class="chat-thread-inner">
                <CompactAttachmentCard
                  kind="document"
                  label={file.name}
                  mimeType={file.mimeType}
                  sizeBytes={file.sizeBytes}
                  downloadPending={pending()}
                  onDownload={() => void download()}
                />
              </div>
            );
          }}
        </For>
      </ChatThread>
    </>
  );
}

function ChatSavedInputNavigation(input: ChatTranscriptInput) {
  const pendingInputs = () => input.frame.pendingInputs;
  const pendingButton = (page: "earlier" | "latest") => (
    <button
      class="btn btn--sm"
      type="button"
      disabled={pendingInputs()?.loading}
      onClick={() => {
        if (input.props.historyState) {
          void loadChatPendingInputs(
            input.props.historyState,
            page === "earlier" ? pendingInputs()?.page.nextBefore : undefined,
          );
        }
      }}
    >
      {t(`chat.pendingInputs.${page}`)}
    </button>
  );
  return (
    <div class="chat-pending-inputs chat-pending-inputs--history">
      <Show when={pendingInputs()?.page.nextBefore !== undefined}>{pendingButton("earlier")}</Show>
      <Show when={pendingInputs()?.before !== undefined}>{pendingButton("latest")}</Show>
    </div>
  );
}
