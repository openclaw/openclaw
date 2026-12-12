import { dynamic, render, type JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, runWithOwner, Show, useContext } from "solid-js";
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
import { TranscriptReadPresentation } from "./chat-transcript-read-presentation.ts";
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
  // Cut off unchanged rows before the content-kind branch and its child bindings.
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
  readPresented: (key: string) => boolean;
}) {
  const presented = useContext(ContentPresentation);
  const virtualRows = createMemo(() => {
    return props.snapshot.virtualizer.getVirtualItems();
  });
  const getContent = createMemo(() => props.snapshot.getContent);
  const geometry = createMemo(() => {
    const rows = virtualRows();
    const active = props.snapshot.activeRowKeys;
    const gaps = new Map<(typeof rows)[number]["key"], number>();
    let first: (typeof rows)[number] | undefined;
    let previous: (typeof rows)[number] | undefined;
    for (const row of rows) {
      if (previous && row.index > previous.index + 1) {
        gaps.set(row.key, row.start - previous.end);
      }
      if (active.has(String(row.key))) {
        first ??= row;
        previous = row;
      }
    }
    return { first, gaps };
  });
  const blockStart = () =>
    geometry().first?.start ?? props.snapshot.virtualizer.options.scrollMargin;
  const rowRef = (key: string) => {
    const measureRef = props.measureRowRefFor(key);
    return elementRef((element: HTMLDivElement) => {
      measureRef(element);
      return () => measureRef(undefined);
    });
  };
  return (
    <>
      {/* Live controls can retire before a gesture releases the accepted row model. */}
      <div style={{ height: `${props.snapshot.headerHeight}px`, "transition-property": "none" }}>
        {props.snapshot.header}
      </div>
      <div class="chat-virtual-sizer" ref={(element) => props.columnRef(element)}>
        <div
          class="chat-virtual-block"
          style={{
            // WebKit 26.4 omits ancestor transforms from top-layer CSS anchor coordinates.
            top: `${blockStart() - props.snapshot.virtualizer.options.scrollMargin}px`,
          }}
        >
          <For each={virtualRows()} keyed={(row) => row.key}>
            {(virtualRow) => {
              const index = createMemo(() => virtualRow().index);
              const row = createMemo(() => props.snapshot.rows[index()]);
              const content = createMemo(() => {
                // Content rows may replace their DOM without replacing the row model.
                const source = row()?.kind === "content" ? props.snapshot.getContent : getContent();
                return source(index());
              });
              const active = createMemo(() => props.snapshot.activeRowKeys.has(row()?.key ?? ""));
              const forecast = () => props.snapshot.forecastRowKeys?.has(row()?.key ?? "") === true;
              const preparing = createMemo(
                () => row()?.key === props.snapshot.preparingRowKey || forecast(),
              );
              const paintPreparing = createMemo(
                () => forecast() && !props.snapshot.unsettledRowKeys?.has(row()?.key ?? ""),
              );
              const before = () =>
                forecast() && virtualRow().index < (geometry().first?.index ?? 0);
              const streaming = createMemo(() => row()?.streaming === true);
              const gap = () => geometry().gaps.get(virtualRow().key) ?? 0;
              return (
                <>
                  <Show when={active() && gap() > 0}>
                    <div aria-hidden="true" style={{ height: `${gap()}px` }} />
                  </Show>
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
                      "min-height":
                        active() || preparing()
                          ? `${props.snapshot.layout.rowMinimum(index())}px`
                          : "0",
                      // Chromium keeps a parked box for timely forecast paint; WebKit
                      // releases it in CSS to avoid restyling hidden subtrees.
                      height: active() || preparing() ? undefined : "0",
                      position: active() ? undefined : "absolute",
                      // A forecast row before the flow hangs above the rows between, painted
                      // or not; one after it sits at its slot once painted.
                      top:
                        active() || (paintPreparing() && geometry().first)
                          ? undefined
                          : before()
                            ? "auto"
                            : paintPreparing()
                              ? `${virtualRow().start - blockStart()}px`
                              : "0",
                      bottom:
                        !active() && before()
                          ? `calc(100% + ${blockStart() - virtualRow().end}px)`
                          : undefined,
                      "margin-top":
                        !active() && paintPreparing() && gap() > 0 ? `${gap()}px` : undefined,
                      opacity: active() || paintPreparing() ? undefined : "0",
                      // Incoming forecast rows paint at their slots while native measurement
                      // runs; only admitted rows affect normal flow.
                      clip:
                        !active() && paintPreparing() && !before()
                          ? `rect(0, auto, ${virtualRow().size}px, auto)`
                          : undefined,
                      "content-visibility":
                        preparing() || streaming() ? "visible" : active() ? undefined : "hidden",
                    }}
                    data-index={String(virtualRow().index)}
                    data-row-size={streaming() ? undefined : String(virtualRow().size)}
                    data-virtual-row-key={row()?.key}
                    data-prepared-row={active() ? undefined : "true"}
                    data-preparing-row={preparing() ? "true" : undefined}
                    data-streaming-row={streaming() ? "true" : undefined}
                    inert={!active()}
                    aria-hidden={active() ? undefined : "true"}
                  >
                    <TranscriptRowKeyContext value={() => row()?.key}>
                      <ContentPresentation value={() => presented() && (active() || preparing())}>
                        <TranscriptReadPresentation
                          value={() => active() && props.readPresented(row()?.key ?? "")}
                        >
                          <RowContent value={content()} />
                        </TranscriptReadPresentation>
                      </ContentPresentation>
                    </TranscriptRowKeyContext>
                  </div>
                </>
              );
            }}
          </For>
        </div>
      </div>
    </>
  );
}

/** One Solid root per session, independent of the caller's render computation. */
export class ChatTranscriptRenderer {
  private contentSource?: {
    rows: readonly TranscriptRow[];
    renderer: unknown;
    getContent: (index: number) => TranscriptContent;
  };
  private prewarming?: ReturnType<PrewarmModule["createTranscriptRowPrewarmer"]>;
  private element?: HTMLDivElement;
  private column?: HTMLDivElement;
  private accepted?: TranscriptLayoutProps;
  private committed?: TranscriptLayoutProps;
  private lifecycle?: SolidRenderLifecycle<TranscriptLayoutProps>;
  private publishPresentation?: () => void;
  private publishPosition?: () => void;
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
    // Geometry commits reuse content; a replaced row or renderer still refreshes it.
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
      // Pending code yields the current preparation slice; visible rows still render normally.
      void prewarmImport.load().catch(() => {
        // Visible rendering remains available; the shared loader retries when online.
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
    // Moving a retained pane disconnects and reconnects within one task.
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
    if (this.element && this.accepted) {
      this.element.style.visibility = this.accepted.initialPositionPending() ? "hidden" : "";
      this.publishPosition?.();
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
      // The initial tail ladder can yield between rows. Position restoration
      // and other geometry effects keep their before-paint microtask timing.
      if (!yieldToBrowser) {
        // Nested row islands finish their commits before geometry is read.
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
        // Keep layout measurable, but do not paint the initial estimated range
        // before the session owner has placed it at the correct reading edge.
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
      element.style.visibility = next.initialPositionPending() ? "hidden" : "";
      this.element = element;
      // This retained transcript island outlives the computation that introduces its DOM.
      // Its session owner disposes the detached root, including while the pane is parked.
      this.disposeRoot = runWithOwner(null, () =>
        render(() => {
          const [presented, setPresented] = createSignal(this.isPresented(), { ownedWrite: true });
          this.publishPresentation = () => setPresented(this.isPresented());
          const active = () => presented() && this.isPresented();
          const [positionSettled, setPositionSettled] = createSignal(
            !next.initialPositionPending(),
            { ownedWrite: true },
          );
          this.publishPosition = () =>
            setPositionSettled(this.accepted?.initialPositionPending() === false);
          const readPresented = (key: string) =>
            active() &&
            positionSettled() &&
            this.element?.style.visibility === "" &&
            this.accepted?.initialPositionPending() === false &&
            this.accepted.activeRowKeys.has(key);
          const source = projectOwner(this, (owner) => {
            if (!owner.accepted) {
              throw new Error("Transcript render snapshot was read after disposal");
            }
            return owner.accepted;
          });
          const lifecycle = createSolidRenderLifecycle({
            host: this,
            // The plain owner state also fences callbacks before the signal flushes.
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
                    readPresented={readPresented}
                    measureRowRefFor={next.measureRowRefFor}
                    columnRef={(column) => {
                      this.column = column;
                    }}
                  />
                </ContentPresentation>
              </TranscriptMediaDisconnect>
            </TranscriptMessageElementsContext>
          );
          // Keep the session root independent while retaining its application capabilities.
          return (
            <Show when={snapshot().applicationContext} fallback={content()} keyed>
              {(application) => (
                <ApplicationProvider value={application}>{content()}</ApplicationProvider>
              )}
            </Show>
          );
        }, element),
      );
    } else {
      // Read the native offset before row mutations dirty layout. The later
      // commit still accepts any sizes discovered while mounting those rows.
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
    this.publishPresentation = undefined;
    this.publishPosition = undefined;
    this.lifecycle = undefined;
    this.accepted = undefined;
    this.contentSource = undefined;
    this.prewarming = undefined;
    this.committed = undefined;
    this.commitQueued = false;
    this.layoutEffects.clear();
    this.element = undefined;
    this.column = undefined;
  }
}
