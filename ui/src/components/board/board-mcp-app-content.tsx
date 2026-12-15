import type { JSX as SolidJSX } from "@solidjs/web";
import { createEffect, createSignal, Errored, Loading, onSettled, Show } from "solid-js";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../app/stale-chunk-reload.ts";
import { registerBoardDocumentEnglish } from "../../i18n/locales/en-board-document.ts";
import { registerBoardEnglish } from "../../i18n/locales/en-board.ts";
import type { BoardWidget } from "../../lib/board/types.ts";
import type { BoardWidgetAppViewState } from "../../lib/board/view-types.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { McpAppView } from "../mcp-app-view-lazy.ts";
import { LazyViewError } from "../solid/lazy-view-error.tsx";

registerEnglishCatalog(registerBoardDocumentEnglish);

registerEnglishCatalog(registerBoardEnglish);

type ReadyAppView = Extract<BoardWidgetAppViewState, { status: "ready" }>;

function McpAppLoadError(props: { error: unknown; active: boolean; reset: () => void }) {
  let connected = true;
  onSettled(() => () => {
    connected = false;
  });
  const retry = async () => {
    const reloading =
      isStaleChunkImportError(props.error) &&
      (await retryStaleChunkReloadWhenReachable({ canReload: () => connected && props.active }));
    if (connected && props.active && !reloading) {
      props.reset();
    }
  };
  return (
    <LazyViewError
      error={props.error}
      stale={isStaleChunkImportError(props.error)}
      subtitle={t("board.widget.kindMcp")}
      onRetry={() => void retry()}
    />
  );
}

export function BoardMcpAppContent(props: {
  accessNotice: SolidJSX.Element;
  active: boolean;
  appView?: BoardWidgetAppViewState;
  busy: boolean;
  loading: boolean;
  nearVisible: boolean;
  sessionKey: string;
  widget: BoardWidget;
  expired: () => void;
  remove: () => void;
  retry: () => void;
  retired?: () => void;
  viewRef: (element: HTMLElementTagNameMap["mcp-app-view"] | undefined) => void;
}) {
  let element: HTMLElementTagNameMap["mcp-app-view"] | undefined;
  let pane!: HTMLDivElement;
  let retryButton: HTMLButtonElement | undefined;
  let generation = 0;
  const [presented, setPresented] = createSignal<ReadyAppView | "stale" | undefined>(undefined, {
    ownedWrite: true,
  });
  const presentedView = () => {
    const value = presented();
    return value === "stale" ? undefined : value;
  };
  createEffect(
    () => {
      const view = props.appView;
      if (
        view?.status === "ready" &&
        view.expiresAtMs > Date.now() &&
        (!props.active || props.nearVisible)
      ) {
        return view;
      }
      return props.nearVisible && view?.status === "stale" ? "stale" : undefined;
    },
    (next) => {
      const current = ++generation;
      if (next && next !== "stale") {
        if (props.active && retryButton?.matches(":focus")) {
          pane.focus({ preventScroll: true });
        }
        setPresented(next);
        element?.restartAfterTeardown();
        return;
      }
      const retirement = element?.teardown();
      if (retirement) {
        void retirement.then(() => {
          if (current === generation) {
            setPresented(next);
            props.retired?.();
          } else {
            element?.restartAfterTeardown();
          }
        });
      } else {
        setPresented(next);
        props.retired?.();
      }
    },
  );
  onSettled(() => {
    // Preserve preloading before the lease arrives; Errored owns a failed read when rendered.
    void McpAppView.preload().catch(() => undefined);
    return () => {
      generation += 1;
      props.viewRef(undefined);
    };
  });
  const McpAppLoading = () => (
    <div class="board-widget__app-loading" data-test-id="board-mcp-app-loading">
      {t("board.widget.appLoading")}
    </div>
  );
  return (
    <div
      ref={(node) => {
        pane = node;
      }}
      class="board-widget__mcp-app"
      role="group"
      aria-label={props.widget.title || props.widget.name}
      tabindex={-1}
    >
      {props.accessNotice}
      <Show
        when={presentedView()}
        fallback={
          <Show when={presented() === "stale"} fallback={<McpAppLoading />}>
            <div class="board-widget__stale" data-test-id="board-mcp-app-stale">
              <strong>{t("board.widget.appStaleTitle")}</strong>
              <span>{t("board.widget.appStaleDetail")}</span>
              <div class="board-widget__grant-actions">
                <button
                  class="btn btn--small btn--primary"
                  type="button"
                  ref={(node) => {
                    retryButton = node;
                  }}
                  aria-disabled={props.loading ? "true" : undefined}
                  onClick={() => {
                    if (!props.loading) {
                      props.retry();
                    }
                  }}
                >
                  {t("board.widget.retry")}
                </button>
                <button
                  class="btn btn--small"
                  type="button"
                  disabled={props.busy}
                  onClick={() => props.remove()}
                >
                  {t("board.widget.remove")}
                </button>
              </div>
            </div>
          </Show>
        }
      >
        {(ready) => (
          <Errored
            fallback={(error, reset) => (
              <McpAppLoadError error={error()} active={props.active} reset={reset} />
            )}
          >
            <Loading fallback={<McpAppLoading />}>
              <McpAppView
                ref={(node) => {
                  element = node;
                  props.viewRef(node);
                }}
                class="board-widget__mcp-app-view"
                sessionKey={props.sessionKey}
                viewId={ready().viewId}
                fillContainer={true}
                surface="board"
                title={props.widget.title || props.widget.name}
                onOpenclaw-mcp-app-view-expired={() => props.expired()}
              />
            </Loading>
          </Errored>
        )}
      </Show>
    </div>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "mcp-app-view": HTMLAttributes<HTMLElementTagNameMap["mcp-app-view"]> &
        Properties<HTMLElementTagNameMap["mcp-app-view"]> & {
          "prop:onHeightChange"?: HTMLElementTagNameMap["mcp-app-view"]["onHeightChange"];
        };
    }
  }
}
