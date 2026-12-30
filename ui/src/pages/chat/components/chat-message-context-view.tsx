import { createMemo, For, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { ContextDisclosure, type ContextSnapshot } from "./chat-context-disclosure.tsx";
import { visibleMessageContext } from "./chat-message-context.ts";

const fields = ["title", "page", "agentId", "workspace", "file", "selection"] as const;

export function MessageWorkContext(props: {
  message: unknown;
  sessionKey?: string;
  agentId?: string;
  contextVisibility?: "references" | "hidden";
}) {
  const attached = createMemo(() => visibleMessageContext(props.message, props.contextVisibility));
  return (
    <Show when={attached()}>
      {(context) => (
        <ContextDisclosure
          message={props.message}
          sessionKey={props.sessionKey}
          agentId={props.agentId}
          snapshot={context().snapshot}
        >
          <ContextBody snapshot={context().snapshot} />
        </ContextDisclosure>
      )}
    </Show>
  );
}

export function ContextBody(props: { snapshot: ContextSnapshot }) {
  return (
    <div class="chat-context-attachment__body">
      <p>{t("chat.messages.attachedContext.captured")}</p>
      <dl>
        <For each={fields}>
          {(field) => (
            <Show when={props.snapshot[field]}>
              <dt>{t(`chat.messages.attachedContext.${field}`)}</dt>
              <dd>{props.snapshot[field]}</dd>
            </Show>
          )}
        </For>
      </dl>
      <details class="chat-context-attachment__technical">
        <summary>{t("chat.messages.attachedContext.technical")}</summary>
        <pre>{JSON.stringify(props.snapshot, null, 2)}</pre>
      </details>
      <p>{t("chat.messages.attachedContext.reference")}</p>
    </div>
  );
}
