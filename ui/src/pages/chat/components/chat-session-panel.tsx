import type { JSX } from "@solidjs/web";
import { For, Show, lazy, onSettled } from "solid-js";
import type { ApplicationContext } from "../../../app/context.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { projectMutableSource } from "../../../lib/reactive/projection.ts";
import type { ProcessesPanelData } from "../processes-panel-data.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

const Running = lazy(() => import("../chat-background-requests.tsx"), {
  export: "RunningRequests",
});

export function RunningRequests(props: { processes: () => ProcessesPanelData | undefined }) {
  return (
    <Show
      when={props
        .processes()
        ?.snapshot.rows.some((row) => row.request !== undefined && row.status === "running")}
    >
      <ChatLazyBoundary>
        <Running processes={props.processes} />
      </ChatLazyBoundary>
    </Show>
  );
}

export type SessionPanelProps = { sessionKey: string; agentId: string; presented: boolean };
type SessionPanelData = {
  dispose(): void;
  sync(input: SessionPanelProps): void;
  refresh(): Promise<void>;
};
const inputHandlers = new WeakMap<HTMLElement, () => void>();

export function syncSessionPanelInputs(host: HTMLElement): void {
  inputHandlers.get(host)?.();
}

export function useSessionPanel<Data extends SessionPanelData>(
  host: HTMLElement,
  readInputs: () => SessionPanelProps,
  DataType: new (context: ApplicationContext, changed: () => void) => Data,
  syncSelection: (identityChanged: boolean) => void,
) {
  let changed = () => {};
  const data = new DataType(useApplication(), () => changed());
  const view = projectMutableSource(data, (source) => source);
  changed = view.publish;
  let identity = "";
  let active = false;
  let queued = false;
  const sync = () => {
    if (!active) {
      return;
    }
    const inputs = readInputs();
    const nextIdentity = JSON.stringify([inputs.sessionKey, inputs.agentId]);
    const identityChanged = nextIdentity !== identity;
    identity = nextIdentity;
    data.sync(inputs);
    syncSelection(identityChanged);
  };
  onSettled(() => {
    active = true;
    inputHandlers.set(host, () => {
      const inputs = readInputs();
      if (!inputs.presented || JSON.stringify([inputs.sessionKey, inputs.agentId]) !== identity) {
        data.sync({ ...inputs, presented: false });
      }
      if (!queued) {
        queued = true;
        queueMicrotask(() => {
          queued = false;
          sync();
        });
      }
    });
    sync();
    return () => {
      active = false;
      inputHandlers.delete(host);
      view.dispose();
      data.dispose();
    };
  });
  return view.read;
}

export function SessionPanelGroups<Row>(props: {
  kind: "processes" | "subagents";
  running: readonly Row[];
  finished: readonly Row[];
  keyFor: (row: Row) => unknown;
  children: (row: () => Row) => JSX.Element;
  finishedOpen: boolean;
  formatCount?: (count: number) => string;
  runningMore?: JSX.Element;
  finishedMore?: JSX.Element;
  onToggleFinished: () => void;
  finishedId?: string;
}) {
  return (
    <>
      <section class={[`chat-${props.kind}__running`]}>
        <h3 class={{ "chat-subagents__section-title": props.kind === "subagents" }}>
          {t(`chat.${props.kind}Panel.running`, {
            count: props.formatCount?.(props.running.length) ?? String(props.running.length),
          })}
        </h3>
        <div role="list">
          <For each={props.running} keyed={props.keyFor}>
            {props.children}
          </For>
        </div>
        {!props.running.length && (
          <div class={[`chat-${props.kind}__empty`]}>{t(`chat.${props.kind}Panel.noRunning`)}</div>
        )}
        {props.runningMore}
      </section>
      <section class={[`chat-${props.kind}__finished`]}>
        <button
          class={[`chat-${props.kind}__finished-toggle`]}
          type="button"
          aria-expanded={props.finishedOpen ? "true" : "false"}
          aria-controls={props.finishedId}
          onClick={() => props.onToggleFinished()}
        >
          <span>
            {t(`chat.${props.kind}Panel.finished`, {
              count: props.formatCount?.(props.finished.length) ?? String(props.finished.length),
            })}
          </span>
          <Icon name={props.finishedOpen ? "chevronDown" : "chevronRight"} />
        </button>
        <div id={props.finishedId} role="list" hidden={!props.finishedOpen}>
          {props.finishedOpen && (
            <For each={props.finished} keyed={props.keyFor}>
              {props.children}
            </For>
          )}
        </div>
        {props.finishedMore}
      </section>
    </>
  );
}
