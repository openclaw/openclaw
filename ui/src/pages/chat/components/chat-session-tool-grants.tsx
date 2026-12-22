import { createSignal, For, lazy, Show } from "solid-js";
import { registerChatSessionSharingEnglish } from "../../../i18n/locales/en-chat-session-sharing.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import type { ChatSessionToolGrantRow } from "./chat-session-tool-grants-data.ts";
import "./chat-session-tool-grants.css";

registerEnglishCatalog(registerChatSessionSharingEnglish);

const RoleMakePermanentModal = lazy(() => import("../../roles/role-make-permanent-modal.tsx"), {
  export: "RoleMakePermanentModal",
});

export function ChatSessionToolGrants(props: {
  person: string;
  name: string;
  grants: readonly ChatSessionToolGrantRow[];
  disabledReason?: string;
  onRevoke?: (tool: string) => void;
  onClearGrants?: (tools: readonly string[]) => Promise<boolean>;
}) {
  const permanentTools = () =>
    props.grants.filter((grant) => grant.permanent).map((grant) => grant.tool);
  const [permanent, setPermanent] = createSignal<readonly string[] | null>(null);
  return (
    <div class="chat-session-tool-grants">
      <span class="chat-session-tool-grants__heading">
        {t("chat.sessionSharing.toolGrantsHeading")}
      </span>
      <ul class="chat-session-tool-grants__list">
        <For each={props.grants} keyed={(grant) => grant.tool}>
          {(grant) => (
            <li class="chat-session-tool-grants__grant">
              <span class="chat-session-tool-grants__label">
                <code class="chat-session-tool-grants__tool">{grant().tool}</code>
                <span class="chat-session-tool-grants__by">
                  {t("chat.sessionSharing.toolGrantBy", { name: grant().grantedBy })}
                </span>
              </span>
              <Show when={props.onRevoke && grant().revocable}>
                <button
                  type="button"
                  class="btn btn--sm chat-session-tool-grants__revoke"
                  disabled={Boolean(props.disabledReason)}
                  title={props.disabledReason}
                  aria-label={t("chat.sessionSharing.revokeToolGrantLabel", {
                    tool: grant().tool,
                    name: props.name,
                  })}
                  onClick={() => props.onRevoke?.(grant().tool)}
                >
                  {t("chat.sessionSharing.revokeToolGrant")}
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.onClearGrants && permanentTools().length}>
        <button
          type="button"
          class="btn btn--sm chat-session-tool-grants__permanent"
          aria-label={t("chat.sessionSharing.makeToolGrantsPermanentLabel", {
            name: props.name,
          })}
          onClick={() => setPermanent(permanentTools())}
        >
          {t("chat.sessionSharing.makeToolGrantsPermanent")}
        </button>
      </Show>
      <Show when={props.onClearGrants && permanent()}>
        {(tools) => (
          <ChatLazyBoundary onClose={() => setPermanent(null)}>
            <RoleMakePermanentModal
              person={props.person}
              tools={tools()}
              clear={(cleared) => props.onClearGrants?.(cleared) ?? Promise.resolve(false)}
              onClose={() => setPermanent(null)}
            />
          </ChatLazyBoundary>
        )}
      </Show>
    </div>
  );
}
