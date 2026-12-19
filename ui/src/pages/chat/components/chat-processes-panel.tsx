import {
  Errored,
  For,
  Loading,
  Show,
  createMemo,
  createSignal,
  createStore,
  latest,
  onSettled,
} from "solid-js";
import type { SessionProcessSummary } from "../../../../../packages/gateway-protocol/src/schema/session-processes.js";
import { ElapsedTime } from "../../../components/elapsed-time.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { PanelEmptyState } from "../../../components/solid/panel-empty-state.tsx";
import { PanelLoadingSkeleton } from "../../../components/solid/panel-loading-skeleton.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../../lib/solid-bridge.ts";
import { ProcessesPanelData } from "../processes-panel-data.ts";
import type { ChatProcessShowRequest } from "./chat-details-types.ts";
import { createProcessesPresentation } from "./chat-processes-presentation.ts";
import {
  syncSessionPanelInputs,
  useSessionPanel,
  type SessionPanelProps,
} from "./chat-session-panel.tsx";
import "../../../styles/session-panel-rail.css";
import "./chat-session-panels.css";
import "./chat-processes-panel.css";

type ChatProcessesPanelProps = SessionPanelProps & {
  mobile: boolean;
  showRequest?: () => ChatProcessShowRequest | undefined;
  onBackToDetails?: (instanceId: string, source: HTMLButtonElement) => void;
  onScrollPortRef?: (element: HTMLElement) => void | (() => void);
};
export type ChatProcessesPanel = SolidBridgeElement<ChatProcessesPanelProps>;

export const ChatProcessesPanel = defineSolidBridge<ChatProcessesPanelProps>(
  "openclaw-chat-processes-panel",
  (props, host) => {
    const [finishedOpen, setFinishedOpen] = createSignal(false);
    let list!: HTMLDivElement;

    let appliedRequest: ChatProcessesPanelProps["showRequest"];
    let pending: ChatProcessShowRequest | undefined;
    let source: { chat: string; agentId: string; key: string } | undefined;
    const listScrollState = useScrollState();
    const panel = useSessionPanel(
      host,
      () => {
        const { sessionKey, agentId, presented, showRequest } = host;
        if (source && (source.chat !== sessionKey || source.agentId !== agentId)) {
          source = undefined;
          pending = undefined;
        }
        if (showRequest && showRequest !== appliedRequest) {
          appliedRequest = showRequest;
          pending = showRequest();
          source = pending?.sourceSessionKey
            ? { chat: sessionKey, agentId, key: pending.sourceSessionKey }
            : undefined;
        }
        return { sessionKey: source?.key ?? sessionKey, agentId, presented };
      },
      ProcessesPanelData,
      (identityChanged) => {
        if (identityChanged) {
          setNavigation((draft) => {
            Object.assign(draft, emptyNavigation());
          });
          if (list) {
            list.scrollTop = 0;
          }
        }
        const target = pending;
        pending = undefined;
        if (target) {
          setNavigation((draft) => {
            draft.selected = target.instanceId;
            draft.fromDetails = target.fromDetails;
            draft.returnInstance = null;
          });
        }
      },
    );
    const presentation = createProcessesPresentation(panel);
    const data = () => panel().snapshot;
    const rows = () => (data().readError ? [] : data().rows);
    const visibleError = (loading: boolean) =>
      data().readError ? (loading ? null : data().readError) : data().error;
    const emptyNavigation = (): {
      listTop: number;
      selected: string | null;
      fromDetails: boolean;
      returnInstance: string | null;
      openers: Map<string, HTMLButtonElement>;
      outputPositions: Map<string, { left: number; top: number }>;
    } => ({
      listTop: 0,
      selected: null,
      fromDetails: false,
      returnInstance: null,
      openers: new Map<string, HTMLButtonElement>(),
      outputPositions: new Map<string, { left: number; top: number }>(),
    });
    const denied = createMemo(() => Boolean(data().error && !rows().length));
    const [navigation, setNavigation] = createStore<ReturnType<typeof emptyNavigation>>((draft) => {
      if (denied()) {
        Object.assign(draft, emptyNavigation());
      }
    }, emptyNavigation());
    const selected = () => navigation.selected;
    const open = (row: SessionProcessSummary) => {
      setNavigation((draft) => {
        draft.listTop = list.scrollTop;
        draft.returnInstance = row.instanceId;
        draft.selected = row.instanceId;
        draft.fromDetails = false;
      });
    };
    const selectedRow = createMemo(() => rows().find((row) => row.instanceId === selected()));
    const running = createMemo(() => rows().filter((row) => row.status === "running"));
    const finished = createMemo(() => rows().filter((row) => row.status !== "running"));
    const status = (row: SessionProcessSummary) => {
      const exitCode =
        row.exitCode == null
          ? undefined
          : t("chat.processesPanel.exitCode", { code: String(row.exitCode) });
      if (row.status === "completed" && row.exitCode !== 0 && exitCode) {
        return { state: "exited", label: exitCode, exitCode: undefined };
      }
      return {
        state: row.status,
        label: t(
          data().stopping.has(row.instanceId)
            ? "chat.processesPanel.stopping"
            : `chat.processesPanel.status.${row.status}`,
        ),
        exitCode,
      };
    };
    const elapsed = (row: SessionProcessSummary) =>
      (row.status === "running" || row.endedAt !== undefined) && (
        <ElapsedTime startMs={row.startedAt} endMs={row.endedAt ?? null} />
      );
    const StopButton = (stopProps: { row: SessionProcessSummary; detail?: boolean }) => {
      const stop = presentation.createStop(() => stopProps.row);
      return (
        <Show when={stopProps.row.status === "running" && stopProps.row.canStop}>
          <button
            class={[
              "chat-processes__stop",
              {
                "session-panel-rail__button session-panel-rail__button--labelled":
                  stopProps.detail && !props.mobile,
              },
            ]}
            type="button"
            aria-label={t("chat.processesPanel.stop", { name: stopProps.row.name })}
            disabled={stop.stopping()}
            onClick={() => void stop.stop()}
          >
            {stopProps.detail && !props.mobile ? (
              <span class="chat-processes__stop-mark" aria-hidden="true" />
            ) : (
              <Icon name="square" />
            )}
            {t(stop.stopping() ? "chat.processesPanel.stopping" : "chat.runControls.stop")}
          </button>
        </Show>
      );
    };
    const restoreRetryFocus = (target: HTMLElement) => {
      if (host.presented && host.ownerDocument.activeElement === host) {
        target.focus({ preventScroll: true });
      }
    };
    const RetryNotice = (noticeProps: {
      message: string;
      retry: (button: HTMLButtonElement) => void;
      restoreFocus: boolean;
    }) => {
      let button!: HTMLButtonElement;
      onSettled(() => {
        if (noticeProps.restoreFocus) {
          restoreRetryFocus(button);
        }
      });
      return (
        <div class="chat-processes__error" role="alert">
          {noticeProps.message}
          <button
            class="btn btn--sm"
            type="button"
            ref={(element) => {
              button = element;
            }}
            onClick={(event) => noticeProps.retry(event.currentTarget)}
          >
            {t("common.retry")}
          </button>
        </div>
      );
    };
    const error = (
      loading: boolean,
      retry: (button: HTMLButtonElement) => void,
      restoreFocus = false,
    ) => (
      <Show when={visibleError(loading)}>
        {(message) => <RetryNotice message={message()} retry={retry} restoreFocus={restoreFocus} />}
      </Show>
    );
    const RowName = (nameProps: { name: string }) => {
      const nameScrollState = useScrollState(true, false);
      return (
        <span class="chat-processes__name" ref={nameScrollState}>
          {nameProps.name}
        </span>
      );
    };
    const rowView = (row: () => SessionProcessSummary) => {
      const display = createMemo(() => status(row()));
      onSettled(() => {
        const id = row().instanceId;
        const initialOpeners = navigation.openers;
        return () => initialOpeners.delete(id);
      });
      return (
        <div
          class="chat-processes__item"
          role="listitem"
          data-process-id={row().processId}
          data-status={display().state}
        >
          <Show
            when={props.mobile}
            fallback={
              <div class="chat-processes__desktop-row">
                <span class="chat-processes__terminal" aria-hidden="true">
                  <Icon name="terminal" />
                  {row().status === "running" && <span class="chat-processes__spinner" />}
                </span>
                <button
                  class="chat-processes__open"
                  type="button"
                  title={row().name}
                  aria-label={row().name}
                  ref={(element) => {
                    navigation.openers.set(row().instanceId, element);
                  }}
                  onClick={() => open(row())}
                >
                  <RowName name={row().name} />
                  {row().status === "running" && (
                    <span class="chat-processes__activity">
                      <span
                        class={{
                          "text-shimmer": !data().stopping.has(row().instanceId),
                        }}
                      >
                        {data().stopping.has(row().instanceId)
                          ? display().label
                          : t("chat.processesPanel.runningFor")}
                      </span>{" "}
                      {elapsed(row())}
                    </span>
                  )}
                </button>
                {row().status !== "running" && (
                  <span class="chat-processes__finished-meta">
                    {display().state !== "completed" && (
                      <span class={{ "chat-processes__failure": row().status === "failed" }}>
                        {display().label}
                      </span>
                    )}
                    {elapsed(row())}
                  </span>
                )}
                <StopButton row={row()} />
                {row().status === "running" && !row().canStop && (
                  <span class="chat-processes__unavailable">
                    {t("chat.processesPanel.cannotStop")}
                  </span>
                )}
                <span class="chat-processes__chevron" aria-hidden="true">
                  <Icon name="chevronRight" />
                </span>
              </div>
            }
          >
            <div class="chat-processes__mobile-row">
              <span class="chat-processes__terminal" role="img" aria-label={display().label}>
                <Icon name="terminal" />
                {row().status === "running" && <span class="chat-processes__spinner" />}
                {display().state === "completed" && (
                  <Icon class="chat-processes__check" name="check" />
                )}
              </span>
              <button
                class="chat-processes__open"
                type="button"
                aria-label={row().name}
                ref={(element) => {
                  navigation.openers.set(row().instanceId, element);
                }}
                onClick={() => open(row())}
              >
                <RowName name={row().name} />
                <span class="chat-processes__metadata">
                  <span class={{ "chat-processes__failure": row().status === "failed" }}>
                    {display().label}
                    {display().exitCode && ` · ${display().exitCode}`}
                  </span>
                  <span>{elapsed(row())}</span>
                </span>
              </button>
              <StopButton row={row()} />
              <span class="chat-processes__chevron" aria-hidden="true">
                <Icon name="chevronRight" />
              </span>
            </div>
          </Show>
        </div>
      );
    };
    const outputNotes = (row: SessionProcessSummary) => (
      <>
        <p class="chat-processes__note">{t("chat.processesPanel.retention")}</p>
        {row.truncated && (
          <p class="chat-processes__note">{t("chat.processesPanel.outputTruncated")}</p>
        )}
      </>
    );
    const Detail = (detailProps: { loading: boolean; retry: () => void }) => {
      let output!: HTMLDivElement;
      let back!: HTMLButtonElement;
      const savePosition = () => {
        const id = selected();
        if (id && output) {
          navigation.outputPositions.set(id, { left: output.scrollLeft, top: output.scrollTop });
        }
      };
      onSettled(() => {
        back.focus({ preventScroll: true });
      });
      const outputInfo = (row: SessionProcessSummary) => {
        const display = status(row);
        const reason =
          row.exitReason === "exit" ||
          (row.status === "killed" && row.exitReason === "manual-cancel")
            ? undefined
            : row.exitReason;
        return (
          <div class="chat-processes__output-info">
            {props.mobile && (
              <strong class="chat-processes__identity" title={row.name}>
                <bdi>{row.name}</bdi>
              </strong>
            )}
            <div class="chat-processes__metadata" data-status={display.state}>
              <span class="chat-processes__status">{display.label}</span>
              <span>{elapsed(row)}</span>
              {display.exitCode && <span>{display.exitCode}</span>}
              {props.mobile && reason && <span>{reason}</span>}
            </div>
            {!props.mobile && reason && <p class="chat-processes__note">{reason}</p>}
          </div>
        );
      };
      const Output = (outputProps: { row: SessionProcessSummary }) => {
        const scrollState = useScrollState();
        onSettled(() => {
          const position = navigation.outputPositions.get(outputProps.row.instanceId);
          if (position) {
            output.scrollLeft = position.left;
            output.scrollTop = position.top;
          }
        });
        return (
          <div
            class="chat-processes__output"
            tabindex={0}
            aria-label={t("chat.processesPanel.output")}
            ref={[
              (element) => {
                output = element;
                scrollState(element);
              },
              elementRef(props.onScrollPortRef),
            ]}
            onScroll={savePosition}
          >
            {props.mobile && outputInfo(outputProps.row)}
            {props.mobile && <h3>{t("chat.processesPanel.output")}</h3>}
            <Show
              when={outputProps.row.tail || props.mobile}
              fallback={
                <div class="chat-processes__output-empty">
                  <PanelEmptyState
                    presentation="desktop"
                    icon={<Icon name="terminal" />}
                    heading={t("chat.processesPanel.noOutputTitle")}
                    description=""
                  />
                </div>
              }
            >
              <pre>{outputProps.row.tail || t("chat.processesPanel.noOutput")}</pre>
            </Show>
            {props.mobile ? (
              <footer class="chat-processes__output-notice">{outputNotes(outputProps.row)}</footer>
            ) : (
              outputNotes(outputProps.row)
            )}
          </div>
        );
      };
      return (
        <div class="chat-processes__detail">
          <header
            class={["chat-processes__detail-header", { "session-panel-rail": !props.mobile }]}
            data-presentation={props.mobile ? undefined : "desktop"}
          >
            <span
              class={[
                "chat-processes__rail-control",
                { "session-panel-rail__group": !props.mobile },
              ]}
            >
              <button
                class={["chat-processes__back", { "session-panel-rail__button": !props.mobile }]}
                type="button"
                ref={(element) => {
                  back = element;
                }}
                aria-label={t(
                  navigation.fromDetails
                    ? "chat.processesPanel.backToDetails"
                    : "chat.processesPanel.back",
                )}
                title={
                  props.mobile
                    ? undefined
                    : t(
                        navigation.fromDetails
                          ? "chat.processesPanel.backToDetails"
                          : "chat.processesPanel.back",
                      )
                }
                onClick={(event) => {
                  savePosition();
                  const instanceId = selected();
                  const fromDetails = navigation.fromDetails;
                  setNavigation((draft) => {
                    draft.selected = null;
                    draft.fromDetails = false;
                  });
                  if (fromDetails && instanceId) {
                    props.onBackToDetails?.(instanceId, event.currentTarget);
                    return;
                  }
                  if (source) {
                    source = undefined;
                    syncSessionPanelInputs(host);
                  }
                  onSettled(() => {
                    list.scrollTop = navigation.listTop;
                    const opener = navigation.returnInstance
                      ? navigation.openers.get(navigation.returnInstance)
                      : undefined;
                    (opener?.isConnected ? opener : list).focus({ preventScroll: true });
                    setNavigation((draft) => {
                      draft.returnInstance = null;
                    });
                  });
                }}
              >
                <Icon name="chevronLeft" />
                {props.mobile &&
                  t(
                    navigation.fromDetails
                      ? "chat.processesPanel.backToDetails"
                      : "chat.processesPanel.back",
                  )}
              </button>
            </span>
            {!props.mobile && (
              <strong class="chat-processes__detail-name" title={selectedRow()?.name}>
                <bdi>{selectedRow()?.name}</bdi>
              </strong>
            )}
            <Show when={selectedRow()}>
              {(row) => (
                <>
                  {row().status === "running" && row().canStop && (
                    <span
                      class={[
                        "chat-processes__rail-control",
                        { "session-panel-rail__group": !props.mobile },
                      ]}
                    >
                      <StopButton row={row()} detail />
                    </span>
                  )}
                  {!props.mobile && row().status === "running" && !row().canStop && (
                    <span class="chat-processes__unavailable">
                      {t("chat.processesPanel.cannotStop")}
                    </span>
                  )}
                </>
              )}
            </Show>
          </header>
          {error(detailProps.loading, detailProps.retry)}
          <Show
            when={selectedRow()}
            fallback={
              <Show
                when={detailProps.loading && !data().hasResult}
                fallback={
                  <div class="chat-processes__empty" role="status">
                    {t(
                      data().hasResult
                        ? data().truncated
                          ? "chat.processesPanel.omitted"
                          : "chat.processesPanel.expired"
                        : "chat.processesPanel.disconnected",
                    )}
                  </div>
                }
              >
                <PanelLoadingSkeleton variant="terminal" label={t("common.loading")} compact />
              </Show>
            }
          >
            {(row) => (
              <>
                {!props.mobile && outputInfo(row())}
                <Output row={row()} />
              </>
            )}
          </Show>
        </div>
      );
    };
    const bindList = () => {
      onSettled(() => {
        if (!list.hidden) {
          restoreRetryFocus(list);
        }
      });
      return (element: HTMLDivElement) => {
        list = element;
        listScrollState(element);
      };
    };
    const Content = (contentProps: { loading: boolean; retry: () => void }) => (
      <div class="chat-processes__panel" data-mobile={props.mobile ? "true" : "false"}>
        <div
          class="chat-processes__list"
          hidden={Boolean(selected())}
          tabindex={-1}
          role="group"
          aria-label={t("chat.processesPanel.title")}
          aria-busy={contentProps.loading ? "true" : "false"}
          ref={[bindList(), elementRef(props.onScrollPortRef)]}
        >
          {error(contentProps.loading, contentProps.retry)}
          <Show
            when={rows().length}
            fallback={
              <Show
                when={data().hasResult && !data().error}
                fallback={
                  <Show
                    when={contentProps.loading}
                    fallback={
                      <div class="chat-processes__empty" role="status">
                        {!visibleError(contentProps.loading)
                          ? t("chat.processesPanel.disconnected")
                          : null}
                      </div>
                    }
                  >
                    <PanelLoadingSkeleton variant="file-list" label={t("common.loading")} />
                  </Show>
                }
              >
                <PanelEmptyState
                  presentation={props.mobile ? "mobile" : "desktop"}
                  icon={<Icon name="terminal" />}
                  heading={t("chat.processesPanel.emptyTitle")}
                  description={t("chat.processesPanel.empty")}
                />
              </Show>
            }
          >
            <section class="chat-processes__running">
              <h3>
                <span>{t("chat.processesPanel.runningDesktop", { count: "" }).trim()}</span>
                <span class="chat-processes__count">{running().length}</span>
              </h3>
              <div role="list">
                <For each={running()} keyed={(row) => row.instanceId}>
                  {rowView}
                </For>
              </div>
              {!running().length && (
                <div class="chat-processes__empty">{t("chat.processesPanel.noRunning")}</div>
              )}
            </section>
            <section class="chat-processes__finished">
              <button
                class="chat-processes__finished-toggle"
                type="button"
                aria-expanded={finishedOpen() ? "true" : "false"}
                onClick={() => setFinishedOpen((value) => !value)}
              >
                <span>{t("chat.processesPanel.finishedDesktop", { count: "" }).trim()}</span>
                <span class="chat-processes__count">{finished().length}</span>
                <Icon name={finishedOpen() ? "chevronDown" : "chevronRight"} />
              </button>
              <div role="list" hidden={!finishedOpen()}>
                {finishedOpen() && (
                  <For each={finished()} keyed={(row) => row.instanceId}>
                    {rowView}
                  </For>
                )}
              </div>
            </section>
          </Show>
          {data().truncated && (
            <p class="chat-processes__note">{t("chat.processesPanel.listTruncated")}</p>
          )}
        </div>
        <Show when={selected()}>
          <Detail loading={contentProps.loading} retry={contentProps.retry} />
        </Show>
      </div>
    );
    const retry = () => void panel().refresh();
    const ReadFallback = (fallbackProps: {
      loading: boolean;
      retry: (button: HTMLButtonElement) => void;
    }) => (
      <div class="chat-processes__panel" data-mobile={props.mobile ? "true" : "false"}>
        <div class="chat-processes__list" aria-busy={fallbackProps.loading ? "true" : "false"}>
          {error(fallbackProps.loading, fallbackProps.retry, true)}
          <Show when={fallbackProps.loading}>
            <PanelLoadingSkeleton variant="file-list" label={t("common.loading")} />
          </Show>
        </div>
      </div>
    );
    return (
      <Errored
        fallback={(_error, reset) => (
          <ReadFallback
            loading={data().loading}
            retry={(button) => {
              if (button.ownerDocument.activeElement === button) {
                host.tabIndex = -1;
                host.focus({ preventScroll: true });
              }
              retry();
              reset();
            }}
          />
        )}
      >
        <Loading on={presentation.scope()} fallback={<ReadFallback loading retry={retry} />}>
          {(latest(presentation.read), null)}
          <Content loading={data().loading} retry={retry} />
        </Loading>
      </Errored>
    );
  },
  {
    propertyChanged: syncSessionPanelInputs,
    properties: {
      sessionKey: { default: "", attribute: false },
      agentId: { default: "main", attribute: false },
      presented: { default: true, type: Boolean },
      showRequest: { default: undefined, attribute: false },
      onBackToDetails: { default: undefined, attribute: false },
      mobile: { default: false, type: Boolean },
      onScrollPortRef: { default: undefined, attribute: false },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-processes-panel": ChatProcessesPanel;
  }
}
