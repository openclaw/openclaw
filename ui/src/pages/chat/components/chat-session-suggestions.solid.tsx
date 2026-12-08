import { createMemo, createSignal, For, Show } from "solid-js";
import "../../../styles/chat/composer-queue-content.css";
import type {
  SessionSharingRole,
  SessionSuggestion,
  SessionSuggestionResolution,
} from "../../../../../packages/gateway-protocol/src/index.js";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import type { IconName } from "../../../components/solid/icon.tsx";
import { registerChatSessionSharingEnglish } from "../../../i18n/locales/en-chat-session-sharing.ts";
import { findChatSubmissionMessage } from "../../../lib/chat/history-message-identity.ts";
import { focusComposerInput } from "../../../lib/composer-input.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";

registerEnglishCatalog(registerChatSessionSharingEnglish);

const actions: readonly [SessionSuggestionResolution, string, IconName][] = [
  ["send", "sendNow", "arrowUp"],
  ["queue", "queue", "check"],
  ["edit", "edit", "edit"],
  ["dismiss", "dismiss", "trash"],
];

export function ChatSessionSuggestions(props: {
  suggestions: readonly SessionSuggestion[];
  role?: SessionSharingRole;
  busyIds: Pick<ReadonlySet<string>, "has">;
  archived: boolean;
  onClose?: (id: string) => void;
  liveResolutions?: ReadonlyMap<string, boolean>;
  messages?: readonly unknown[];
  canResolve: boolean;
  onResolve?: ChatProps["onResolveSessionSuggestion"];
}) {
  const [expanded, setExpanded] = createSignal(false);
  const canResolve = () => props.canResolve && (props.role === "owner" || props.role === "admin");
  const visible = createMemo(() =>
    props.suggestions.filter(
      (suggestion) =>
        props.role === "owner" ||
        props.role === "admin" ||
        suggestion.state === "pending" ||
        (props.liveResolutions?.get(suggestion.id) === true &&
          (suggestion.state !== "accepted" ||
            !findChatSubmissionMessage(
              props.messages,
              `session-suggestion:${suggestion.id}`,
              true,
            ))),
    ),
  );

  const rendered = createMemo(() => (expanded() ? visible() : visible().slice(0, 3)));
  const summaries = new Map<string, HTMLElement>();
  const summaryRef = (id: string) =>
    elementRef((summary: HTMLElement) => {
      summaries.set(id, summary);
      return () => summaries.delete(id);
    });

  return (
    <Show when={visible().length > 0}>
      <div class="chat-queue session-suggestions" aria-live="polite">
        <For each={rendered()} keyed={(suggestion) => suggestion.id}>
          {(suggestion, index) => {
            let row!: HTMLElement;
            const resolve = (resolution: SessionSuggestionResolution) => {
              if (resolution !== "dismiss" || !row.contains(row.ownerDocument.activeElement)) {
                props.onResolve?.(suggestion(), resolution);
                return;
              }
              props.onResolve?.(suggestion(), resolution, (composer) => {
                const rows = rendered();
                const neighbor = rows[index() + 1] ?? rows[index() - 1];
                const summary = neighbor && summaries.get(neighbor.id);
                if (summary) {
                  summary.focus({ preventScroll: true });
                } else {
                  focusComposerInput(composer, { preventScroll: true });
                }
              });
            };
            const author = () => suggestion().author.label ?? suggestion().author.id;
            // Suggestion authors are Gateway identities, like queued sends and sent user turns.
            const sender = () => ({
              id: suggestion().author.id,
              name: author(),
              identity: suggestion().author.identity ?? {
                type: "profile" as const,
                id: suggestion().author.id,
              },
              profileAvatarUrl: suggestion().author.avatarUrl,
            });
            const awaitingApproval = () =>
              (props.role === "viewer" || props.role === "member") &&
              suggestion().state === "pending";
            return (
              <article
                ref={(element) => (row = element)}
                class="session-suggestion"
                data-suggestion-id={suggestion().id}
              >
                <details class="session-suggestion__details">
                  <summary
                    ref={[summaryRef(suggestion().id)]}
                    class="session-suggestion__summary"
                    title={`${author()}: ${suggestion().text}`}
                  >
                    <ChatAuthorAvatar sender={sender()} hideTooltip />
                    <span class="session-suggestion__preview">
                      <b class="session-suggestion__author">{author()}</b>{" "}
                      <span class="session-suggestion__text">{suggestion().text}</span>
                    </span>
                  </summary>
                  <div class="session-suggestion__body">{suggestion().text}</div>
                </details>
                <Show
                  when={canResolve() && suggestion().state === "pending"}
                  fallback={
                    <div class="session-suggestion__actions">
                      <small class="session-suggestion__state">
                        {awaitingApproval()
                          ? t("chat.sessionSuggestions.awaitingApproval")
                          : t(`chat.sessionSuggestions.state.${suggestion().state}`)}
                      </small>
                      <Show
                        when={
                          props.role !== "owner" &&
                          props.role !== "admin" &&
                          suggestion().state === "dismissed"
                        }
                      >
                        <IconButton
                          size={28}
                          glyph="row"
                          class="session-suggestion__action"
                          icon="x"
                          label={t("common.close")}
                          onClick={() => props.onClose?.(suggestion().id)}
                        />
                      </Show>
                    </div>
                  }
                >
                  <div class="session-suggestion__actions">
                    <For each={actions}>
                      {(action) => (
                        <Show when={!props.archived || action[0] === "dismiss"}>
                          <IconButton
                            size={28}
                            glyph="row"
                            class="session-suggestion__action"
                            icon={action[2]}
                            label={t(`chat.sessionSuggestions.${action[1]}`, {
                              author: author(),
                            })}
                            tooltip={t(`chat.sessionSuggestions.${action[1]}`, {
                              author: author(),
                            })}
                            disabled={props.busyIds.has(suggestion().id)}
                            onClick={() => resolve(action[0])}
                          />
                        </Show>
                      )}
                    </For>
                  </div>
                </Show>
              </article>
            );
          }}
        </For>
        <Show when={visible().length > 3}>
          <button
            type="button"
            class="session-suggestions__more"
            aria-expanded={expanded() ? "true" : "false"}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded()
              ? t("chat.messages.showLess")
              : t("chat.sessionSuggestions.more", { count: String(visible().length - 3) })}
          </button>
        </Show>
      </div>
    </Show>
  );
}
