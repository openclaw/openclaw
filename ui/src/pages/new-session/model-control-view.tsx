import { createMemo, Errored, Loading, Show, type Element } from "solid-js";
import type { ModelCatalogResult } from "../../api/types.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import { ChatModelControls } from "../chat/components/chat-model-controls.tsx";
import type { NewSessionModelControl, NewSessionModelRenderOptions } from "./model-control.ts";

function ModelCatalogStatus(props: {
  read: () => ModelCatalogResult | undefined;
  identity: object;
  children: () => Element;
}) {
  const identity = createMemo(() => props.identity);
  const ready = createMemo(() => {
    props.read();
    return true;
  });
  return (
    <Errored fallback={() => props.children()}>
      <Loading on={identity()} fallback={props.children()}>
        {ready() ? props.children() : undefined}
      </Loading>
    </Errored>
  );
}

export function NewSessionModelControlView(props: {
  control: NewSessionModelControl;
  options: NewSessionModelRenderOptions;
  showEffort?: boolean;
}) {
  const control = createMemo(() => props.control);
  const agent = createMemo(() => props.options.agent);
  const agentId = createMemo(() => props.options.agentId);
  const context = createMemo(() => props.options.context);
  const sending = createMemo(() => props.options.sending);
  const updates = createMemo(() =>
    projectSource(
      { control: control(), context: context() },
      {
        read: () => undefined,
        equality: "revision",
        subscribe: ({ control: modelOwner, context: app }, notify) => {
          const owners = app ? [modelOwner, app.gateway, app.agents, app.config] : [modelOwner];
          const stops = owners.map((owner) => owner.subscribe(notify));
          return () => stops.forEach((stop) => stop());
        },
      },
    ),
  );
  const defaults = createMemo(() =>
    projectSource(context(), {
      read: (app) => Object.entries(app?.sessions.state.result?.defaults ?? {}),
      equality: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          ([key, value], index) => key === next[index]?.[0] && value === next[index]?.[1],
        ),
      subscribe: (app, notify) => app?.sessions.subscribe(notify) ?? (() => {}),
    }),
  );
  const read = createMemo(
    () => {
      updates().revision();
      return { promise: control().metadataRead, scope: control().metadataReadScope };
    },
    {
      equals: (previous, next) =>
        previous.promise === next.promise && previous.scope === next.scope,
    },
  );
  const metadata = createMemo(() => read().promise);
  const controls = createMemo(() => {
    updates().revision();
    defaults().revision();
    return control().renderProps({
      agent: agent(),
      agentId: agentId(),
      context: context(),
      sending: sending(),
    });
  });
  const initialDefaultsPending = createMemo(() => {
    const { connected, modelCatalogState } = controls();
    if (props.showEffort === false || !connected) {
      return false;
    }
    const roster = context()?.agents.state;
    return (
      (roster?.agentsLoading && !roster.agentsList) ||
      (agent() &&
        !modelCatalogState.hasSnapshot &&
        !modelCatalogState.retired &&
        (modelCatalogState.status === "idle" || modelCatalogState.status === "loading"))
    );
  });
  return (
    <ChatModelControls
      {...controls()}
      showEffort={props.showEffort}
      initialDefaultsPending={Boolean(initialDefaultsPending())}
      renderModelCatalogStatus={(render) => (
        <ModelCatalogStatus read={metadata} identity={read()}>
          {() => (
            <>
              {render()}
              <Show when={controls().recoverAccount} keyed>
                {(recover) => (
                  <button
                    type="button"
                    class="chat-controls__model-catalog-action"
                    data-chat-account-option="automatic"
                    onClick={(event) => {
                      event.stopPropagation();
                      recover();
                    }}
                  >
                    {t("chat.modelAccounts.automatic")}
                  </button>
                )}
              </Show>
            </>
          )}
        </ModelCatalogStatus>
      )}
    />
  );
}
