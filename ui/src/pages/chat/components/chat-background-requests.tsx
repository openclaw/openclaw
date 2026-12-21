import { createSignal, For, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import "../../../styles/carapace-control-ui.css";
import "./chat-background-requests.css";

export default function BackgroundRequests(props: { chat: ChatProps }) {
  const [moving, setMoving] = createSignal(false);
  return (
    <>
      <For each={props.chat.backgroundRuns} keyed={(request) => request.runId}>
        {(request, index) => {
          const [stopping, setStopping] = createSignal(false);
          const label = () =>
            request().label || t("chat.background.request", { number: String(index() + 1) });
          return (
            <div class="chat-background-task">
              <span class="oc-status oc-status-info" role="status">
                <span class="oc-status-indicator" aria-hidden="true" />
                {t("chat.handoffSessionStatus.running")}
              </span>
              <bdi title={label()}>{label()}</bdi>
              <Show when={request().canStop !== false && props.chat.onStopBackground}>
                {(stop) => (
                  <button
                    type="button"
                    class="btn btn--xs btn--ghost"
                    disabled={stopping()}
                    aria-label={t("chat.subagentsPanel.stop", { name: label() })}
                    onClick={() => {
                      setStopping(true);
                      void stop()(request().runId).finally(() => setStopping(false));
                    }}
                  >
                    <Icon name="square" />
                    {t("chat.runControls.stop")}
                  </button>
                )}
              </Show>
            </div>
          );
        }}
      </For>
      <Show when={props.chat.onRunInBackground}>
        {(move) => (
          <button
            class="chat-background-action btn btn--sm"
            type="button"
            disabled={moving()}
            onClick={() => {
              setMoving(true);
              void move()().finally(() => setMoving(false));
            }}
          >
            <Icon name="layers" />
            {t("chat.background.action")}
          </button>
        )}
      </Show>
    </>
  );
}
