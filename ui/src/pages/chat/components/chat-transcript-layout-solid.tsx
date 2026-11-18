import { dynamic, render, type JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, runWithOwner, Show } from "solid-js";
import { PRESENTATION_CHANGED_EVENT, type PresentationBinding } from "../../../lib/presentation.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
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

type RowEntry = { key: string; index: number; retained: boolean };
const GAP: RowEntry = { key: "gap", index: -1, retained: false };

function mountedEntries(snapshot: TranscriptLayoutProps): RowEntry[] {
  const { rows, retainedIndex } = snapshot;
  const { start, end, tail } = snapshot.window;
  const entries: RowEntry[] = [];
  const add = (from: number, to: number) => {
    for (let index = from; index < to; index++) {
      entries.push({ key: `row:${rows[index]!.key}`, index, retained: false });
    }
  };
  const retain = (from: number, to: number) => {
    if (retainedIndex !== null && retainedIndex >= from && retainedIndex < to) {
      entries.push({
        key: `row:${rows[retainedIndex]!.key}`,
        index: retainedIndex,
        retained: true,
      });
    }
  };
  retain(0, start);
  add(start, end);
  retain(end, tail);
  if (end < tail) {
    entries.push(GAP);
  }
  add(tail, rows.length);
  return entries;
}

function TranscriptRowView(props: {
  entry: RowEntry;
  row: TranscriptRow | undefined;
  retainedOffset: number;
  getContent: TranscriptLayoutProps["getContent"];
}): JSX.Element {
  return (
    <div
      class={[
        "chat-virtual-row",
        {
          "chat-virtual-row--first": props.entry.index === 0,
          "chat-virtual-row--compact-activity": props.row?.compactActivity,
        },
      ]}
      style={
        props.entry.retained
          ? {
              position: "absolute",
              top: `${props.retainedOffset}px`,
              opacity: 0,
              "pointer-events": "none",
            }
          : { "min-height": props.row?.minHeight ? `${props.row.minHeight}px` : undefined }
      }
      data-index={String(props.entry.index)}
      data-retained={props.entry.retained ? "true" : undefined}
      data-virtual-row-key={props.row?.key}
      data-streaming-row={props.row?.streaming ? "true" : undefined}
    >
      <TranscriptRowKeyContext value={() => props.row?.key}>
        <RowContent value={props.getContent(props.entry.index)} />
      </TranscriptRowKeyContext>
    </div>
  );
}

function TranscriptRows(props: { snapshot: TranscriptLayoutProps; readable: () => boolean }) {
  const entries = createMemo<RowEntry[]>((previous) => {
    const known = new Map(previous?.map((entry) => [entry.key, entry]));
    return mountedEntries(props.snapshot).map((entry) => {
      const before = known.get(entry.key);
      return before?.index === entry.index && before.retained === entry.retained ? before : entry;
    });
  });
  const getContent = createMemo(() => props.snapshot.getContent);
  return (
    <>
      <Show when={props.snapshot.header}>
        {(header) => (
          <div
            style={{
              height: `${header().height}px`,
              "z-index": 1,
              ...(props.snapshot.window.start > 0
                ? {
                    position: "absolute",
                    bottom: `calc(100% + ${props.snapshot.window.above}px)`,
                    width: "100%",
                  }
                : { position: "relative" }),
            }}
          >
            {header().content}
          </div>
        )}
      </Show>
      <For each={entries()} keyed={(entry) => entry.key}>
        {(entry) => (
          <Show
            when={entry().index >= 0}
            fallback={
              <div data-transcript-gap style={{ height: `${props.snapshot.window.gap}px` }} />
            }
          >
            <TranscriptReadPresentation value={() => props.readable() && !entry().retained}>
              <TranscriptRowView
                entry={entry()}
                row={props.snapshot.rows[entry().index]}
                retainedOffset={props.snapshot.retainedOffset}
                getContent={getContent()}
              />
            </TranscriptReadPresentation>
          </Show>
        )}
      </For>
    </>
  );
}

export class ChatTranscriptRenderer {
  private contentSource?: {
    rows: readonly TranscriptRow[];
    renderer: unknown;
    getContent: (index: number) => TranscriptContent;
  };
  private element?: HTMLDivElement;
  private accepted?: TranscriptLayoutProps;
  private committed?: TranscriptLayoutProps;
  private lifecycle?: SolidRenderLifecycle<TranscriptLayoutProps>;
  private publishPresentation?: () => void;
  private publishPositioned?: (value: boolean) => void;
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
      this.contentSource = { rows, renderer, getContent: (index) => renderer(rows[index]!) };
    }
    return this.contentSource.getContent;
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
    if (this.element && this.accepted) {
      const positioned = !this.accepted.initialPositionPending();
      this.element.style.visibility = positioned ? "" : "hidden";
      this.publishPositioned?.(positioned);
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

  get committing(): boolean {
    return this.commitQueued;
  }

  commit(): void {
    if (!this.lifecycle || this.commitQueued || this.accepted === this.committed) {
      return;
    }
    this.commitQueued = true;
    this.lifecycle.afterCommit(
      () => queueMicrotask(() => this.contentCommitted()),
      () => {
        this.commitQueued = false;
      },
    );
  }

  private contentCommitted(): void {
    this.commitQueued = false;
    const current = this.lifecycle?.snapshot();
    if (!current || !this.element) {
      return;
    }
    if (current === this.accepted) {
      this.committed = current;
      this.syncInitialPosition();
      current.onCommit();
    }
    this.commit();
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
      element.className = "chat-thread-inner";
      element.style.visibility = next.initialPositionPending() ? "hidden" : "";
      this.element = element;
      this.disposeRoot = runWithOwner(null, () =>
        render(() => {
          const [presented, setPresented] = createSignal(this.isPresented(), { ownedWrite: true });
          this.publishPresentation = () => setPresented(this.isPresented());
          const active = () => presented() && this.isPresented();
          const [positioned, setPositioned] = createSignal(!next.initialPositionPending(), {
            ownedWrite: true,
          });
          this.publishPositioned = setPositioned;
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
                  <TranscriptRows snapshot={snapshot()} readable={() => active() && positioned()} />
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
    this.publishPositioned = undefined;
    this.lifecycle = undefined;
    this.accepted = undefined;
    this.contentSource = undefined;
    this.committed = undefined;
    this.commitQueued = false;
    this.layoutEffects.clear();
    this.element = undefined;
  }
}
