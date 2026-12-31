import { createMemo, createSignal, For, Show, type Element } from "solid-js";
import type { ChatBackgroundResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionProcessSummary } from "../../../../packages/gateway-protocol/src/schema/session-processes.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { registerChatSessionOptionalEnglish } from "../../i18n/locales/en-chat-session-optional.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import type { BackgroundRequestControls } from "./chat-background-request-controls.ts";
import { loadChatHistory } from "./chat-history.ts";
import { createProcessesPresentation } from "./components/chat-processes-presentation.ts";
import type { ProcessesPanelData } from "./processes-panel-data.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

async function moveRequest(controls: BackgroundRequestControls, runId: string) {
  const { state, sessionId, agentId } = controls;
  const client = state.client;
  if (!client || !sessionId || !controls.ownsActionTarget()) {
    return;
  }
  try {
    const result = await client.request<ChatBackgroundResult>("chat.background", {
      sessionKey: state.sessionKey,
      sessionId,
      runId,
      ...(agentId ? { agentId } : {}),
    });
    if (!result.moved && controls.ownsActionTarget()) {
      controls.onDenied(t("chat.background.unavailable"));
    }
  } catch (error) {
    if (!controls.ownsActionTarget()) {
      return;
    }
    if (error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN") {
      controls.onDenied(t("chat.background.denied"));
    } else {
      state.setRecoverableChatError(formatUiError(error), error);
    }
  }
  if (controls.ownsActionTarget()) {
    await loadChatHistory(state, { deferBranches: true });
  }
}

export function MoveRequest(props: {
  controls: BackgroundRequestControls;
  summary?: () => Element;
}) {
  const [moving, setMoving] = createSignal(false);
  const button = () => (
    <button
      class="chat-inline-disclosure chat-activity-group__summary"
      type="button"
      disabled={moving()}
      onClick={() => {
        const runId = props.controls.moveRunId;
        if (runId) {
          setMoving(true);
          void moveRequest(props.controls, runId).finally(() => setMoving(false));
        }
      }}
    >
      <span class="chat-activity-group__icon" aria-hidden="true">
        <Icon name="layers" />
      </span>
      {t("chat.background.action")}
    </button>
  );
  const canStop = () =>
    readSessionMethodAccess(props.controls.getSnapshot(), {
      method: "sessions.processes.stop",
      requiredScope: "operator.write",
      sessionScope: true,
      session: props.controls.session,
    }).allowed;
  return (
    <Show when={canStop()} fallback={props.summary?.()}>
      <Show when={props.summary} fallback={button()}>
        {(summary) => (
          <div class="row" style={{ "flex-wrap": "wrap" }}>
            {summary()()}
            {button()}
          </div>
        )}
      </Show>
    </Show>
  );
}

type RequestRow = SessionProcessSummary & { request: string };

export function backgroundRequestRows(rows: readonly SessionProcessSummary[] | undefined) {
  return (rows ?? []).filter(
    (row): row is RequestRow => row.request !== undefined && row.status === "running",
  );
}

export function RunningRequests(props: { processes: () => ProcessesPanelData | undefined }) {
  const presentation = createProcessesPresentation(() => props.processes(), true);
  const rows = createMemo(() => backgroundRequestRows(props.processes()?.snapshot.rows));
  return (
    <For each={rows()} keyed={(row) => row.instanceId}>
      {(row, index) => {
        const stop = createMemo(() => presentation.createStop(() => row()));
        const label = () =>
          row().request || t("chat.background.request", { number: String(index() + 1) });
        return (
          <div class="chat-background-task chat-details-mobile-root__section">
            <div class="chat-details__row">
              <span class="chat-details-desktop-section__title chat-details-mobile-root__copy">
                {t("chat.handoffSessionStatus.running")}
              </span>
              <Show when={row().canStop}>
                <button
                  type="button"
                  class="chat-inline-disclosure chat-details-desktop-section__metadata"
                  disabled={stop().stopping()}
                  aria-label={t("chat.background.stop", { name: label() })}
                  onClick={() => void stop().stop()}
                >
                  <span class="chat-activity-group__icon" aria-hidden="true">
                    <Icon name="stop" style={{ fill: "currentColor" }} />
                  </span>
                  {t("chat.runControls.stop")}
                </button>
              </Show>
            </div>
            <bdi class="chat-details__row chat-details-mobile-root__copy" title={label()}>
              {label()}
            </bdi>
          </div>
        );
      }}
    </For>
  );
}
