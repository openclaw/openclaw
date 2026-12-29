import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { createMemo, createSignal, Loading, onSettled, Show } from "solid-js";
import { formatChatWorkContext } from "../../../src/chat/work-context.js";
import type { HomeSelectionTarget } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import { registerAssistantContextEnglish } from "../i18n/locales/en-assistant-context.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  homeSessionRequiresConfirmation,
  resolveHomeSession,
} from "../lib/sessions/home-session.ts";
import { resolveUiConfiguredMainKey } from "../lib/sessions/session-key.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane.tsx";
import type { ChatWorkContext } from "../pages/chat/chat-work-context.ts";
import { HomeSessionUnavailable } from "./home-session-unavailable.tsx";
import { Icon } from "./solid/icon.tsx";
import "../pages/chat/chat-pane.tsx";
import "../styles/chat.ts";
import "../styles/chat/composer.css";
import "../styles/chat/composer-status.css";
import { LoadingState } from "./solid/loading-state.tsx";

registerEnglishCatalog(registerAssistantContextEnglish);

type Props = {
  active?: boolean;
  sessionKey: string;
  agentId: string;
  homeDock?: boolean;
  workContext: ChatWorkContext;
  workContextAttachment?: ChatWorkContext;
};

function HomeSelectionTargetRegistration(props: { resolveSelection: HomeSelectionTarget }) {
  const app = useApplication();
  onSettled(() => app.assistantDock?.attachHomeSelectionTarget(props.resolveSelection));
  return null;
}

function PluginSelectionButton(props: {
  host: () => HTMLElement;
  onAttach: (text: string) => void;
}) {
  const [selectionAvailable, setSelectionAvailable] = createSignal(false);
  const externalSelection = () => {
    const selected = window.getSelection();
    return selected && !selected.isCollapsed && !props.host().contains(selected.anchorNode)
      ? selected
      : null;
  };
  const updateSelectionAvailability = () => setSelectionAvailable(Boolean(externalSelection()));
  onSettled(() => {
    const stop = listen(document, "selectionchange", updateSelectionAvailability);
    updateSelectionAvailability();
    return stop;
  });
  const attachSelection = (event: MouseEvent) => {
    event.preventDefault();
    const selected = externalSelection();
    if (!selected) {
      return;
    }
    props.onAttach(selected.toString());
  };
  return (
    <button
      type="button"
      class="oc-icon-button oc-icon-button--28 rail-header__action"
      aria-label={t("assistantPanel.attachSelection")}
      disabled={!selectionAvailable()}
      title={t("assistantPanel.attachSelectionTooltip")}
      onMouseDown={attachSelection}
      onClick={(event) => {
        if (event.detail === 0) {
          attachSelection(event);
        }
      }}
    >
      <Icon name="messageSquare" />
    </button>
  );
}

export function HomeSession(input: Partial<Props>) {
  const active = () => input.active ?? true;
  const sessionKey = () => input.sessionKey ?? "";
  const agentId = () => input.agentId ?? "";
  const defaultWorkContext: ChatWorkContext = { page: "chat" };
  const workContext = () => input.workContext ?? defaultWorkContext;
  let host!: HTMLElement;
  let pane: ChatPaneElement | undefined;
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const connection = createMemo(
    () => {
      const snapshot = gateway.read().snapshot;
      return { client: snapshot.client, hello: snapshot.hello };
    },
    { equals: (a, b) => a.client === b.client && a.hello === b.hello },
  );
  const available = createMemo(() => {
    const snapshot = connection();
    return homeSessionRequiresConfirmation(snapshot)
      ? resolveHomeSession(snapshot, {
          sessionKey: sessionKey(),
          agentId: agentId(),
          mainKey: resolveUiConfiguredMainKey({ hello: snapshot.hello }),
        })
      : true;
  });
  const [includeContext, setIncludeContext] = createSignal(() => {
    void input.homeDock;
    return true;
  });
  const scope = createMemo(() =>
    JSON.stringify([
      app.gateway.connection.gatewayUrl,
      input.homeDock,
      sessionKey(),
      agentId(),
      workContext().page,
      workContext().detail,
      workContext().sessionKey,
      workContext().sessionId,
      workContext().agentId,
      workContext().file,
    ]),
  );
  const [selection, setSelection] = createSignal(() => {
    scope();
    return "";
  });
  const context = createMemo(() => ({
    ...workContext(),
    selection: selection() || undefined,
  }));
  const owner = () => JSON.stringify([app.gateway.connection.gatewayUrl, agentId(), sessionKey()]);
  const attachSelectionText = (text: string) => {
    if (text.trim()) {
      setSelection(truncateUtf16Safe(text, 640));
      setIncludeContext(true);
    }
  };
  return (
    <openclaw-home-session ref={(element) => (host = element)}>
      <Show when={!input.homeDock || selection()}>
        <div class="assistant-panel-context">
          <Show when={!input.homeDock}>
            <Show when={!input.workContextAttachment}>
              <Show
                when={includeContext()}
                fallback={
                  <button type="button" class="btn btn--sm" onClick={() => setIncludeContext(true)}>
                    {t("assistantPanel.includeContext")}
                  </button>
                }
              >
                <details>
                  <summary>
                    {t("assistantPanel.context", { context: context().title || context().page })}
                  </summary>
                  <pre>{formatChatWorkContext(context())}</pre>
                </details>
                <button
                  type="button"
                  class="oc-icon-button oc-icon-button--28 rail-header__action"
                  aria-label={t("assistantPanel.removeContext")}
                  onClick={() => setIncludeContext(false)}
                >
                  <Icon name="x" />
                </button>
              </Show>
            </Show>
            <PluginSelectionButton host={() => host} onAttach={attachSelectionText} />
          </Show>
          <Show when={selection()}>
            <button
              type="button"
              class="btn btn--sm"
              aria-label={t("assistantPanel.removeSelection")}
              onClick={() => setSelection("")}
            >
              {t("assistantPanel.selection")} <Icon name="x" />
            </button>
          </Show>
        </div>
      </Show>
      <Loading fallback={<LoadingState />}>
        <Show when={available()} fallback={<HomeSessionUnavailable agentId={agentId()} />}>
          <Show when={input.homeDock && active()}>
            <HomeSelectionTargetRegistration
              resolveSelection={(sourceNode) => {
                const target = pane;
                if (
                  target?.composerElement?.disabled !== false ||
                  (sourceNode && host.contains(sourceNode))
                ) {
                  return undefined;
                }
                return (annotation) => {
                  if (
                    !active() ||
                    target.composerElement?.disabled !== false ||
                    !target.stageSelectionComment(annotation)
                  ) {
                    return false;
                  }
                  chatInputOwnerForContext(app).claim("dock");
                  target.focusComposerInput();
                  return true;
                };
              }}
            />
          </Show>
          <Show when={owner()} keyed>
            {(identity) => (
              <openclaw-chat-pane
                ref={(element) => (pane = element)}
                prop:paneId={`home-dock:${identity}`}
                prop:presentationId={`home-dock:${identity}`}
                prop:sessionKey={sessionKey()}
                prop:agentId={agentId()}
                prop:inputRegion="dock"
                prop:active={active()}
                prop:presented={active()}
                prop:visuallyPresented={active()}
                prop:compact={true}
                prop:viewport={{ narrow: true }}
                prop:workContext={
                  includeContext() && (!input.workContextAttachment || selection())
                    ? context()
                    : undefined
                }
                prop:workContextAttachment={input.workContextAttachment}
              />
            )}
          </Show>
        </Show>
      </Loading>
    </openclaw-home-session>
  );
}
