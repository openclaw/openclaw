import { dynamic, render, type JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, runWithOwner, Show } from "solid-js";
import type { MarkdownPrewarmMode } from "../../../components/markdown.ts";
import { createIdleImport } from "../../../lib/idle-import.ts";
import { PRESENTATION_CHANGED_EVENT, type PresentationBinding } from "../../../lib/presentation.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import type { AfterCommitEffect } from "../render-lifecycle.ts";
import {
  createSolidRenderLifecycle,
  type SolidRenderLifecycle,
} from "../solid-render-lifecycle.ts";
import { yieldChatTask } from "../yield-chat-task.ts";
import { createTranscriptPluginCards, TranscriptPluginCards } from "./chat-clawhub-card-updates.ts";
import { ChatConversationLoading } from "./chat-conversation-loading.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import {
  TranscriptRowKeyContext,
  type TranscriptContent,
  type TranscriptLayoutProps,
  type TranscriptRow,
} from "./chat-transcript-layout.ts";
import { TranscriptMediaDisconnect } from "./chat-transcript-media-lifecycle.ts";
import { transcriptArraysEqual } from "./chat-transcript-memo.ts";
import { TranscriptMessageElementsContext } from "./chat-transcript-message-elements.ts";
import { GuardedTranscriptItem } from "./chat-transcript-render-guard.ts";
import { nativeRows, type NativeTranscriptView } from "./chat-transcript-rows.ts";

type PrewarmModule = typeof import("./chat-transcript-row-prewarm.ts");
let prewarmModule: PrewarmModule | null | undefined;
const prewarmImport = createIdleImport(
  () => import("./chat-transcript-row-prewarm.ts"),
  (loaded) => {
    prewarmModule = loaded;
  },
);

function NativeRow(props: { value: NativeTranscriptView }): JSX.Element {
  const Row = dynamic(() => nativeRows[props.value.kind]);
  return (
    <Show
      when={props.value.kind === "group"}
      fallback={
        <ChatLazyBoundary
          fallback={
            <div class="chat-group" role="status">
              {t("common.loading")}
            </div>
          }
        >
          <Row {...props.value} />
        </ChatLazyBoundary>
      }
    >
      <Row {...props.value} />
    </Show>
  );
}

function RowContent(props: { value: TranscriptContent }): JSX.Element {
  const current = createMemo(() => props.value, {
    equals: (before, next) =>
      before instanceof GuardedTranscriptItem && next instanceof GuardedTranscriptItem
        ? transcriptArraysEqual(before.dependencies, next.dependencies)
        : Object.is(before, next),
  });
  const native = () => {
    const value = current();
    return value instanceof GuardedTranscriptItem ? value.native : undefined;
  };
  const fallback = () => {
    const value = current();
    return value instanceof GuardedTranscriptItem ? null : value;
  };
  return (
    <Show when={native()} fallback={fallback()}>
      {(view) => <NativeRow value={view()} />}
    </Show>
  );
}

function TranscriptRows(props: {
  snapshot: TranscriptLayoutProps;
  measureRowRefFor: TranscriptLayoutProps["measureRowRefFor"];
  columnRef: (element: HTMLDivElement) => void;
  layerRef: (element: HTMLDivElement) => void;
}) {
  const virtualRows = createMemo(() => {
    return props.snapshot.virtualizer.getVirtualItems();
  });
  const getContent = createMemo(() => props.snapshot.getContent);
  const block = createMemo(() => {
    const rows = virtualRows();
    const { range } = props.snapshot.virtualizer;
    let first = Math.max(0, range ? rows.findIndex((row) => row.index >= range.startIndex) : 0);
    let last = first;
    while (first > 0 && rows[first - 1]!.index === rows[first]!.index - 1) {
      first--;
    }
    while (last < rows.length - 1 && rows[last + 1]!.index === rows[last]!.index + 1) {
      last++;
    }
    return { first: rows[first], last: rows[last] };
  });
  const blockStart = () => block().first?.start ?? props.snapshot.virtualizer.options.scrollMargin;
  const rowRef = (key: string) => {
    const measureRef = props.measureRowRefFor(key);
    return elementRef((element: HTMLDivElement) => {
      measureRef(element);
      return () => measureRef(undefined);
    });
  };
  return (
    <>
      {}
      <div
        class="chat-virtual-header"
        style={{
          flex: "none",
          height: `${props.snapshot.headerHeight}px`,
          position: "relative",
          "transition-property": "none",
          "z-index": 1,
        }}
      >
        {props.snapshot.header}
      </div>
      <div
        class="chat-virtual-sizer"
        style={{ flex: 1 }}
        ref={(element) => props.columnRef(element)}
      >
        <div class="chat-virtual-clip" style={{ inset: "-64px 0 0" }}>
          <div
            class="chat-virtual-track"
            style={{
              display: "flex",
              "flex-flow": "column",
              inset: "calc(128px - 100%) 0 calc(64px - 100%)",
              position: "absolute",
            }}
          >
            <div class="chat-virtual-layer" ref={(element) => props.layerRef(element)}>
              <div
                class="chat-virtual-block"
                style={{
                  top: `${blockStart() - props.snapshot.virtualizer.options.scrollMargin}px`,
                }}
              >
                <For each={virtualRows()} keyed={(row) => row.key}>
                  {(virtualRow) => {
                    const index = createMemo(() => virtualRow().index);
                    const row = createMemo(() => props.snapshot.rows[index()]);
                    const content = createMemo(() => {
                      const source =
                        row()?.kind === "content" ? props.snapshot.getContent : getContent();
                      return source(index());
                    });
                    const streaming = createMemo(() => row()?.streaming === true);
                    const inBlock = createMemo(() => {
                      const { first, last } = block();
                      const position = virtualRow().index;
                      return !first || (position >= first.index && position <= last!.index);
                    });
                    return (
                      <div
                        ref={[rowRef(String(virtualRow().key))]}
                        class={[
                          "chat-virtual-row",
                          {
                            "chat-virtual-row--first": virtualRow().index === 0,
                            "chat-virtual-row--compact-activity": row()?.compactActivity,
                          },
                        ]}
                        style={{
                          "min-height": `var(--chat-virtual-row-minimum, ${props.snapshot.layout.rowMinimum(index())}px)`,
                          position: inBlock() ? undefined : "absolute",
                          top: inBlock() ? undefined : `${virtualRow().start - blockStart()}px`,
                        }}
                        data-index={String(virtualRow().index)}
                        data-row-size={streaming() ? undefined : String(virtualRow().size)}
                        data-virtual-row-key={row()?.key}
                        data-streaming-row={streaming() ? "true" : undefined}
                      >
                        <TranscriptRowKeyContext value={() => row()?.key}>
                          <RowContent value={content()} />
                        </TranscriptRowKeyContext>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export class ChatTranscriptRenderer {
  private contentSource?: {
    rows: readonly TranscriptRow[];
    renderer: unknown;
    getContent: (index: number) => TranscriptContent;
  };
  private prewarming?: ReturnType<PrewarmModule["createTranscriptRowPrewarmer"]>;
  private element?: HTMLDivElement;
  private column?: HTMLDivElement;
  private layer?: HTMLDivElement;
  private accepted?: TranscriptLayoutProps;
  private committed?: TranscriptLayoutProps;
  private lifecycle?: SolidRenderLifecycle<TranscriptLayoutProps>;
  private finishPositioning?: () => void;
  private publishPresentation?: () => void;
  private disposeRoot?: () => void;
  private binding?: PresentationBinding;
  private stopPresentation?: () => void;
  private commitQueued = false;
  private readonly layoutEffects = new Set<() => void>();
  private readonly mediaDisconnect = new Set<() => void>();
  private publish?: () => void;
  private readonly presentationChanged = () => this.publishPresentation?.();

  contentFor<T>(
    rows: readonly TranscriptRow<T>[],
    renderer: (row: TranscriptRow<T>) => TranscriptContent,
  ) {
    if (this.contentSource?.rows !== rows || this.contentSource.renderer !== renderer) {
      this.prewarming = undefined;
      this.contentSource = { rows, renderer, getContent: (index) => renderer(rows[index]!) };
    }
    return this.contentSource.getContent;
  }

  prewarmRow(index: number, mode: MarkdownPrewarmMode = "cold-fragment"): boolean | undefined {
    const source = this.contentSource;
    const row = source?.rows[index];
    if (!source || !row || prewarmModule === null) {
      return false;
    }
    if (!prewarmModule) {
      void prewarmImport.load().catch(() => {
        prewarmModule = null;
      });
      return undefined;
    }
    this.prewarming ??= prewarmModule.createTranscriptRowPrewarmer();
    return this.prewarming(row, source.getContent(index), mode);
  }

  get columnElement(): HTMLDivElement | undefined {
    return this.column;
  }

  get layerElement(): HTMLDivElement | undefined {
    return this.layer;
  }

  subscribe(listener: () => void): () => void {
    this.publish = listener;
    return () => {
      this.publish = undefined;
    };
  }

  isPresented(): boolean {
    const presented = this.accepted?.presented ?? false;
    return (
      this.element?.isConnected === true &&
      (typeof presented === "boolean" ? presented : presented.isPresented())
    );
  }

  connect(): void {
    this.publishPresentation?.();
  }

  disconnect(isConnected: () => boolean): void {
    for (const retire of this.mediaDisconnect) {
      retire();
    }
    queueMicrotask(() => {
      if (!isConnected()) {
        this.dispose();
      }
    });
  }

  afterCommit(effect: AfterCommitEffect, onCancel?: () => void): () => void {
    if (!this.lifecycle) {
      onCancel?.();
      return () => {};
    }
    return this.lifecycle.afterCommit(effect, onCancel);
  }

  syncInitialPosition(): void {
    if (this.element && this.accepted && !this.accepted.initialPositionPending()) {
      this.element.style.visibility = "";
      this.finishPositioning?.();
      this.finishPositioning = undefined;
    }
  }

  queueAfterCommit(effect: () => void, yieldToBrowser = false): void {
    if (!this.lifecycle || this.layoutEffects.has(effect)) {
      return;
    }
    this.layoutEffects.add(effect);
    const release = () => {
      this.layoutEffects.delete(effect);
    };
    this.lifecycle.afterCommit((done) => {
      if (!yieldToBrowser) {
        queueMicrotask(() => {
          release();
          if (this.isPresented()) {
            effect();
          }
        });
        return undefined;
      }
      let pending = true;
      void yieldChatTask().then(() => {
        if (!pending) {
          return;
        }
        pending = false;
        release();
        if (this.isPresented()) {
          effect();
        }
        done();
      });
      return () => {
        if (pending) {
          pending = false;
          release();
        }
      };
    }, release);
  }

  commit(): void {
    if (!this.lifecycle || this.commitQueued || this.accepted === this.committed) {
      return;
    }
    this.commitQueued = true;
    this.lifecycle.afterCommit(
      () => {
        this.commitQueued = false;
        const current = this.lifecycle?.snapshot();
        if (!current || !this.element) {
          return;
        }
        this.committed = current;
        this.syncInitialPosition();
        current.layout.commitRange(
          this.element,
          current.virtualizer.getTotalSize() + current.headerHeight,
        );
        current.onCommit();
      },
      () => {
        this.commitQueued = false;
      },
    );
  }

  render(next: TranscriptLayoutProps): HTMLDivElement {
    this.accepted = next;
    const binding = typeof next.presented === "boolean" ? undefined : next.presented;
    if (binding?.owner !== this.binding?.owner) {
      this.stopPresentation?.();
      this.stopPresentation = binding
        ? listen(binding.owner, PRESENTATION_CHANGED_EVENT, this.presentationChanged)
        : undefined;
    }
    this.binding = binding;
    if (!this.element) {
      const element = document.createElement("div");
      element.className = "chat-thread-inner chat-thread-inner--virtual";
      element.style.display = "flex";
      element.style.flexFlow = "column";
      const pending = next.initialPositionPending();
      element.style.visibility = pending ? "hidden" : "";
      this.element = element;
      this.disposeRoot = runWithOwner(null, () =>
        render(() => {
          const [positioning, setPositioning] = createSignal(pending, {
            ownedWrite: true,
          });
          this.finishPositioning = () => setPositioning(false);
          const [presented, setPresented] = createSignal(this.isPresented(), { ownedWrite: true });
          this.publishPresentation = () => setPresented(this.isPresented());
          const active = () => presented() && this.isPresented();
          const source = projectOwner(this, (owner) => {
            if (!owner.accepted) {
              throw new Error("Transcript render snapshot was read after disposal");
            }
            return owner.accepted;
          });
          const lifecycle = createSolidRenderLifecycle({
            host: this,
            presented: active,
            read: source.read,
          });
          this.lifecycle = lifecycle;
          const snapshot = createMemo(lifecycle.snapshot);
          const capture = (event: Event) => snapshot().captureInteractionResize(event);
          onSettled(() => listen(element, "click", capture, true));
          const content = () => (
            <TranscriptMessageElementsContext value={next.messageElements}>
              <TranscriptMediaDisconnect value={this.mediaDisconnect}>
                <ContentPresentation value={active}>
                  <TranscriptRows
                    snapshot={snapshot()}
                    measureRowRefFor={next.measureRowRefFor}
                    columnRef={(column) => {
                      this.column = column;
                    }}
                    layerRef={(layer) => {
                      this.layer = layer;
                    }}
                  />
                  <Show when={positioning()}>
                    <div class="chat-transcript-positioning">
                      <ChatConversationLoading route />
                    </div>
                  </Show>
                </ContentPresentation>
              </TranscriptMediaDisconnect>
            </TranscriptMessageElementsContext>
          );
          return (
            <Show when={snapshot().applicationContext} fallback={content()} keyed>
              {(application) => {
                const cards = createTranscriptPluginCards(application.gateway);
                return (
                  <ApplicationProvider value={application}>
                    <TranscriptPluginCards value={cards}>{content()}</TranscriptPluginCards>
                  </ApplicationProvider>
                );
              }}
            </Show>
          );
        }, element),
      );
    } else {
      next.layout.commitRange(this.element, next.virtualizer.getTotalSize() + next.headerHeight);
      this.publishPresentation?.();
      this.publish?.();
    }
    this.commit();
    next.scrollElementRef(this.element);
    return this.element;
  }

  dispose(): void {
    this.stopPresentation?.();
    this.stopPresentation = undefined;
    this.binding = undefined;
    this.disposeRoot?.();
    this.disposeRoot = undefined;
    this.finishPositioning = undefined;
    this.publishPresentation = undefined;
    this.lifecycle = undefined;
    this.accepted = undefined;
    this.contentSource = undefined;
    this.prewarming = undefined;
    this.committed = undefined;
    this.commitQueued = false;
    this.layoutEffects.clear();
    this.element = undefined;
    this.column = undefined;
    this.layer = undefined;
  }
}
