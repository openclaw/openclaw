import { Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { clampText } from "../../../lib/format.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { type ReplyLine, splitReplyName } from "./chat-reply-attribution.ts";
import { ReplyConnector, type ReplyConnectorElements } from "./chat-reply-connector.tsx";

export function ReplyLineView(props: {
  line: ReplyLine;
  actions: {
    onOpenReply?: (id: string) => void;
    replyNavigationId?: string | null;
    mediaReadAllowed?: boolean;
    channelAvatar?: import("../../../lib/chat/channel-sender-avatar.ts").ChannelSenderAvatarSource;
  };
  inline?: boolean;
  elements?: ReplyConnectorElements;
}) {
  const named = () => props.line.state === "named";
  const name = () => props.line.name ?? "";
  const loading = () =>
    Boolean(props.line.openId) && props.actions.replyNavigationId === props.line.openId;
  const person = () => (
    <>
      <Show when={named()}>
        <ChatAuthorAvatar
          sender={props.line.sender}
          agentAvatar={props.line.agentAvatar}
          channelAvatar={props.actions.channelAvatar}
          mediaReadAllowed={props.actions.mediaReadAllowed}
        />
      </Show>
      <span class="chat-reply-attribution__name" title={name()}>
        {splitReplyName(name()).first}
        <Show when={splitReplyName(name()).rest}>
          {(rest) => <span class="chat-reply-attribution__name-rest">{rest()}</span>}
        </Show>
      </span>
    </>
  );
  return (
    <Show when={props.line.state !== "hidden"}>
      <div
        ref={(element) => {
          if (props.elements) {
            props.elements.row = element;
          }
        }}
        class={[
          "chat-reply-attribution",
          `chat-reply-attribution--${props.inline ? "inline" : "reply"}`,
          {
            "chat-reply-attribution--pending": props.line.state === "reserved",
            "chat-reply-attribution--external": props.line.state === "external",
          },
        ]}
        aria-hidden={props.line.state === "reserved" ? "true" : undefined}
      >
        <span
          ref={(element) => {
            if (props.elements) {
              props.elements.label = element;
            }
          }}
          class="chat-reply-attribution__label"
        >
          <Show when={!props.inline}>
            <span class="chat-reply-attribution__mobile-icon" aria-hidden="true">
              <Icon name="cornerUpLeft" />
            </span>
          </Show>
          <Show
            when={props.line.externalReply}
            fallback={
              <span class="chat-reply-attribution__label-text">
                {t("chat.messages.replyingToLabel")}
              </span>
            }
          >
            {(reply) => <span>{t("chat.messages.replyToExternalMessage", reply())}</span>}
          </Show>
        </span>{" "}
        <Show when={props.line.state !== "reserved" && props.line.state !== "external"}>
          <Show
            when={named() && props.line.openId && props.actions.onOpenReply}
            fallback={
              <Show when={name()}>
                <span class="chat-reply-attribution__person">{person()}</span>
              </Show>
            }
          >
            <button
              class="chat-reply-attribution__person chat-reply-attribution__target"
              type="button"
              aria-label={t("chat.messages.replyingTo", { name: name() })}
              disabled={loading()}
              aria-busy={loading() ? "true" : "false"}
              onClick={() => {
                if (props.line.openId) {
                  props.actions.onOpenReply?.(props.line.openId);
                }
              }}
            >
              {person()}
            </button>
          </Show>{" "}
          <Show when={named() && props.line.text}>
            <span class="chat-reply-attribution__excerpt" title={props.line.text}>
              {clampText(props.line.text ?? "", 60)}
            </span>
          </Show>
          <Show when={!named()}>
            <span class="chat-reply-attribution__unavailable">
              {t("chat.messages.replyOriginalUnavailable")}
            </span>
          </Show>
        </Show>
      </div>
    </Show>
  );
}

export function ReplyLineConnector(props: {
  line: ReplyLine;
  avatar: boolean | null | undefined;
  elements: ReplyConnectorElements;
}) {
  return (
    <Show when={props.avatar && props.line.state !== "hidden" && props.line.state !== "reserved"}>
      <ReplyConnector elements={props.elements} />
    </Show>
  );
}
