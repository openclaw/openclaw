import { Show, createMemo } from "solid-js";
import type { SessionProcessSummary } from "../../../../../packages/gateway-protocol/src/schema/session-processes.js";
import { ElapsedTime } from "../../../components/elapsed-time.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { RestoreProcessDetailsFocus } from "./chat-details-process-return.tsx";
import "./chat-details-processes.css";
import type { createProcessesPresentation } from "./chat-processes-presentation.ts";

type Props = {
  elementRef?: (instanceId: string) => (element: HTMLDivElement) => void;
  onOpen?: (instanceId?: string) => void;
  presentation: ReturnType<typeof createProcessesPresentation>;
  hoverDescription?: boolean;
  disabled?: boolean;
} & (
  | {
      desktop: true;
      row: Pick<SessionProcessSummary, "processId" | "instanceId" | "name" | "canStop">;
    }
  | { desktop?: false; row: SessionProcessSummary }
);

export function ChatDetailsProcessRow(props: Props) {
  let button: HTMLButtonElement | undefined;
  const stop = createMemo(() => props.presentation.createStop(() => props.row));
  const status = () => (props.desktop ? "running" : props.row.status);
  const description = () => {
    const label = t(
      props.desktop && stop().stopping()
        ? "chat.processesPanel.stopping"
        : `chat.processesPanel.status.${status()}`,
    );
    return props.desktop
      ? `${props.row.name}. ${label}`
      : [props.row.name, label].filter(Boolean).join(". ");
  };
  const title = () => (props.hoverDescription ? description() : undefined);
  const content = () => (
    <>
      <span class="chat-details-processes__icon" aria-hidden="true">
        <Icon name="squareTerminal" />
        <span class="chat-details-processes__badge" data-status={status()}>
          <span class="spinner-art chat-details-processes__spinner" />
        </span>
      </span>
      {props.desktop ? (
        <span
          class="chat-details-processes__name"
          ref={useScrollState(true, false, { revision: () => props.row.name })}
        >
          {props.row.name}
        </span>
      ) : (
        <>
          <span
            ref={createTextOverflow(() => props.row.name)}
            class="chat-details__process-name"
            title={props.row.name}
          >
            {props.row.name}
          </span>
          <span class="chat-details__process-elapsed" aria-hidden="true">
            <ElapsedTime startMs={props.row.startedAt} endMs={props.row.endedAt ?? null} />
          </span>
        </>
      )}
    </>
  );
  return (
    <div
      ref={[props.elementRef?.(props.row.instanceId)]}
      class="chat-details-processes__row"
      role="listitem"
      data-process-id={props.row.processId}
      data-status={status()}
      data-stopping={stop().stopping() ? "" : undefined}
      data-actionable={props.row.canStop ? "" : undefined}
    >
      <Show
        when={props.onOpen}
        fallback={
          <div class="chat-details__process" title={title()}>
            {content()}
          </div>
        }
      >
        <RestoreProcessDetailsFocus
          presented={!props.disabled}
          instanceId={props.row.instanceId}
          button={() => button}
        />
        <button
          type="button"
          class={props.desktop ? "chat-details-processes__open" : "chat-details__process"}
          ref={(element) => {
            button = element;
          }}
          title={title()}
          aria-label={description()}
          disabled={props.disabled}
          onClick={() => props.onOpen?.(props.row.instanceId)}
        >
          {content()}
        </button>
      </Show>
      <Show when={props.row.canStop}>
        <button
          class="chat-details-processes__action chat-details-processes__stop"
          type="button"
          aria-label={t("chat.processesPanel.stop", { name: props.row.name })}
          disabled={props.disabled || stop().stopping()}
          onClick={() => {
            if (!props.disabled) {
              void stop().stop();
            }
          }}
        >
          <Show when={stop().stopping()} fallback={<Icon name="stop" />}>
            <span class="spinner-art chat-details-processes__spinner" />
          </Show>
        </button>
      </Show>
      <Show when={stop().stopping()}>
        <span class="sr-only" role="status">
          {t("chat.processesPanel.stopping")}
        </span>
      </Show>
    </div>
  );
}
