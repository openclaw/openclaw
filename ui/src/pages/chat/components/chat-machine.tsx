import { For, Show } from "solid-js";
import { ElapsedTime } from "../../../components/elapsed-time.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerSessionMachineDetailsEnglish } from "../../../i18n/locales/en-session-machine-details.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  ChatMachineFacts,
  createChatMachinePresentation,
  type ChatPanePlacementProps,
} from "./chat-pane-placement.tsx";
import "./chat-machine.css";

registerEnglishCatalog(registerSessionMachineDetailsEnglish);

export function ChatMachine(props: ChatPanePlacementProps) {
  const state = createChatMachinePresentation(props);
  const target = () => {
    const session = props.session;
    const placement = session?.placement;
    return JSON.stringify([
      session?.key,
      session?.sessionId,
      placement?.generation,
      state()?.environmentId,
      placement?.state === "active" ? placement.activeOwnerEpoch : undefined,
      session?.placementMove?.retry?.target,
    ]);
  };
  const actions = (recovery: boolean) => (
    <Show when={target()} keyed>
      <div class="chat-machine__actions">
        <For
          each={state()?.actions.filter(
            (action) => action.visible && (!recovery || action.id !== "reclaim"),
          )}
          keyed={(action) => action.id}
        >
          {(action) => (
            <div>
              <button
                type="button"
                class={[
                  "chat-machine__action",
                  {
                    "chat-machine__action--stop": action().id === "reclaim",
                    "chat-machine__action--continue": recovery,
                  },
                ]}
                disabled={Boolean(action().disabledReason) || !action().onClick}
                title={action().disabledReason}
                onClick={() => action().onClick?.()}
              >
                <Icon name={action().icon} />
                {action().id === "reclaim"
                  ? t("sessionsView.stopWorkerConfirmAction")
                  : action().label.replace(/…$/, "")}
              </button>
              <Show when={action().disabledReason}>
                {(reason) => <p class="chat-machine__note">{reason()}</p>}
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
  return (
    <Show when={state()}>
      {(view) => (
        <section class={["chat-machine", { "chat-machine--offline": view().deviceOffline }]}>
          <header class="chat-machine__identity">
            <Icon name={view().machineIcon} />
            <strong>{view().machineName}</strong>
            <span class="chat-machine__connection">
              <Show when={view().placementState === "active" && !view().deviceOffline}>
                <i />
              </Show>
              {view().deviceOffline
                ? t("sessionsView.machineOffline")
                : view().placementState === "active"
                  ? t("sessionsView.machineConnected")
                  : view().placementState === "local"
                    ? t("sessionsView.machineLocal")
                    : view().label}
            </span>
          </header>
          <Show when={view().exceptionState}>
            {(message) => (
              <p class="chat-machine__note" role="status">
                {message()}
              </p>
            )}
          </Show>
          <Show when={view().deviceOffline}>
            <section class="chat-machine__recovery">
              <h3>{t("sessionsView.machineKeepGoing")}</h3>
              <p>{t("sessionsView.machineRecoveryDescription")}</p>
              {actions(true)}
            </section>
          </Show>
          <Show when={view().deviceOffline} fallback={<ChatMachineFacts view={view()} includeId />}>
            <section class="chat-machine__facts-group">
              <h3>{t("sessionsView.machineConfiguration")}</h3>
              <ChatMachineFacts view={view()} group="configuration" includeId />
            </section>
            <section class="chat-machine__facts-group">
              <h3>{t("sessionsView.machineLastKnownState")}</h3>
              <ChatMachineFacts view={view()} group="state" />
            </section>
          </Show>
          <Show when={view().workspaceResultReconciling || view().syncElapsed !== undefined}>
            <p class="chat-machine__note" role="status">
              {t("sessionsView.syncingCloudFilesDetail")}
              <Show when={view().syncElapsed !== undefined}>
                {" "}
                · <ElapsedTime startMs={view().syncElapsed} />
              </Show>
            </p>
          </Show>
          <Show when={!view().deviceOffline}>{actions(false)}</Show>
        </section>
      )}
    </Show>
  );
}
