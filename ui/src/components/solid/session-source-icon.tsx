import { Show } from "solid-js";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { SessionChannelPresentation } from "../../lib/session-channel.ts";
import { isDashboardSessionKey } from "../../lib/sessions/session-key.ts";
import { Icon } from "./icon.tsx";

registerChatMessageMetadataEnglish();

const artwork = import.meta.glob<string>(
  "../../../../extensions/{discord,feishu,googlechat,imessage,irc,line,matrix,mattermost,msteams,nextcloud-talk,nostr,signal,slack,sms,synology-chat,telegram,tlon,twitch,whatsapp,zalo,zalouser}/assets/activity.svg",
  { eager: true, import: "default", query: "?url&no-inline" },
);

export function SessionSourceIcon(props: {
  sessionKey: string;
  channel?: Pick<SessionChannelPresentation, "channel" | "channelLabel">;
}) {
  const label = () =>
    props.channel
      ? t("sessionHovercard.linkedChannel", { channel: props.channel.channelLabel })
      : isDashboardSessionKey(props.sessionKey)
        ? t("chat.messages.sourceKinds.web")
        : undefined;
  const art = () =>
    props.channel && artwork[`../../../../extensions/${props.channel.channel}/assets/activity.svg`];
  return (
    <Show when={label()}>
      {(name) => (
        <span class="session-source-icon" role="img" aria-label={name()} title={name()}>
          <Show when={art()} fallback={<Icon name={props.channel ? "messageCircle" : "monitor"} />}>
            {(url) => (
              <span class="session-source-icon__art" style={{ "mask-image": `url("${url()}")` }} />
            )}
          </Show>
        </span>
      )}
    </Show>
  );
}
