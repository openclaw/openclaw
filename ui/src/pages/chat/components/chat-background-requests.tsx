import { createSignal, For, Show } from "solid-js";
import type { ChatBackgroundResult } from "../../../../../packages/gateway-protocol/src/schema/chat-background.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { formatUiError } from "../../../lib/format-error.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { chatBackgroundRuns } from "../chat-history-state.ts";
import { loadChatHistory } from "../chat-history.ts";
import type { ChatPageHost } from "../chat-state-host.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import "../../../styles/carapace-control-ui.css";

type BackgroundMethod = "chat.background" | "chat.abort";

export async function requestBackgroundAction(input: {
  state: ChatPageHost;
  method: BackgroundMethod;
  sessionId: string | undefined;
  agentId: string | undefined;
  runId: string;
  ownsActionTarget: () => boolean;
  canRequest: (method: BackgroundMethod, runId: string) => boolean;
  onDenied: (reason: string) => void;
}) {
  const { state, method, sessionId, agentId, runId, ownsActionTarget } = input;
  const { client, sessionKey } = state;
  if (!client || !sessionId || !ownsActionTarget() || !input.canRequest(method, runId)) {
    return;
  }
  const target = { sessionKey, sessionId, runId, ...(agentId ? { agentId } : {}) };
  try {
    if (method === "chat.background") {
      const result = await client.request<ChatBackgroundResult>(method, target);
      if (!result.moved && ownsActionTarget()) {
        input.onDenied(t("chat.background.unavailable"));
      }
    } else {
      if (!chatBackgroundRuns(state)?.some((run) => run.runId === runId && run.canStop !== false)) {
        return;
      }
      await client.request(method, { ...target, userInitiated: true });
    }
  } catch (error) {
    if (ownsActionTarget()) {
      state.setRecoverableChatError(formatUiError(error), error);
    }
  }
  if (ownsActionTarget()) {
    await loadChatHistory(state, { deferBranches: true });
  }
}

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
            <div
              class="row chat-background-task"
              style={{
                gap: "10px",
                padding: "3px 6px 3px 12px",
                border: "1px solid var(--border)",
                "border-radius": "var(--radius-lg)",
                background: "var(--card)",
                "font-size": "12px",
                "word-spacing": "1px",
              }}
            >
              <span class="oc-status oc-status-info" role="status">
                <span class="oc-status-indicator" aria-hidden="true" />
                {t("chat.handoffSessionStatus.running")}
              </span>
              <bdi
                title={label()}
                style={{
                  flex: "1",
                  "min-width": "0",
                  overflow: "hidden",
                  display: "-webkit-box",
                  "-webkit-line-clamp": "2",
                  "-webkit-box-orient": "vertical",
                  "overflow-wrap": "anywhere",
                }}
              >
                {label()}
              </bdi>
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
            style={{ "align-self": "flex-end" }}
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
