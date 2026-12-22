import { createSignal, For, Show } from "solid-js";
import type { ChatBackgroundResult } from "../../../../../packages/gateway-protocol/src/schema/chat-background.js";
import type { ApplicationGatewaySnapshot } from "../../../app/gateway.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../../../lib/session-method-access.ts";
import { chatBackgroundRuns } from "../chat-history-state.ts";
import { loadChatHistory } from "../chat-history.ts";
import type { ChatPageHost } from "../chat-state-host.ts";
import { selectedChatSessionRow } from "../chat-state-route.ts";
import "../../../styles/carapace-control-ui.css";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

type BackgroundMethod = "chat.background" | "chat.abort";

export type BackgroundRequestControls = {
  runs?: ChatBackgroundResult["runs"];
  moveRunId?: string;
  state: ChatPageHost;
  sessionId?: string;
  agentId?: string;
  ownsActionTarget: () => boolean;
  getSnapshot: () => ApplicationGatewaySnapshot;
  onDenied: (reason: string) => void;
  participationBlocked: boolean;
};

function canRequest(input: BackgroundRequestControls, method: BackgroundMethod, runId: string) {
  return (
    Boolean(input.sessionId) &&
    !input.participationBlocked &&
    readSessionMethodAccess(input.getSnapshot(), {
      method,
      requiredScope: "operator.write",
      sessionScope: true,
      session: selectedChatSessionRow(input.state),
      params: { runId },
    }).allowed
  );
}

async function requestAction(
  input: BackgroundRequestControls,
  method: BackgroundMethod,
  runId: string,
) {
  const { state, sessionId, agentId, ownsActionTarget } = input;
  const { client, sessionKey } = state;
  if (!client || !sessionId || !ownsActionTarget() || !canRequest(input, method, runId)) {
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

export default function BackgroundRequests(props: { controls: BackgroundRequestControls }) {
  const [moving, setMoving] = createSignal(false);
  const movable = () => {
    const { moveRunId } = props.controls;
    return moveRunId && canRequest(props.controls, "chat.background", moveRunId)
      ? moveRunId
      : undefined;
  };
  return (
    <>
      <For each={props.controls.runs} keyed={(request) => request.runId}>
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
              <Show
                when={
                  request().canStop !== false &&
                  canRequest(props.controls, "chat.abort", request().runId)
                }
              >
                <button
                  type="button"
                  class="btn btn--xs btn--ghost"
                  disabled={stopping()}
                  aria-label={t("chat.subagentsPanel.stop", { name: label() })}
                  onClick={() => {
                    setStopping(true);
                    const runId = request().runId;
                    void requestAction(props.controls, "chat.abort", runId).finally(() =>
                      setStopping(false),
                    );
                  }}
                >
                  <Icon name="square" />
                  {t("chat.runControls.stop")}
                </button>
              </Show>
            </div>
          );
        }}
      </For>
      <Show when={movable()}>
        {(runId) => (
          <button
            class="chat-background-action btn btn--sm"
            style={{ "align-self": "flex-end" }}
            type="button"
            disabled={moving()}
            onClick={() => {
              setMoving(true);
              void requestAction(props.controls, "chat.background", runId()).finally(() =>
                setMoving(false),
              );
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
