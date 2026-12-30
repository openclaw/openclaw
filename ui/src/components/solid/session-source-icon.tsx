import { Show } from "solid-js";
import beamArtwork from "../../../../extensions/beam/assets/activity.svg?inline";
import type { SessionCatalog } from "../../../../packages/gateway-protocol/src/index.ts";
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
  catalog?: Pick<SessionCatalog, "id" | "label">;
  channel?: Pick<SessionChannelPresentation, "channel" | "channelLabel">;
}) {
  const source = () => {
    if (props.catalog?.id === "beam") {
      return { label: props.catalog.label, art: beamArtwork };
    }
    if (props.channel) {
      return {
        label: t("sessionHovercard.linkedChannel", { channel: props.channel.channelLabel }),
        art: artwork[`../../../../extensions/${props.channel.channel}/assets/activity.svg`],
      };
    }
    return !props.catalog && isDashboardSessionKey(props.sessionKey)
      ? { label: t("chat.messages.sourceKinds.web"), art: undefined }
      : undefined;
  };
  return (
    <Show when={source()}>
      {(icon) => (
        <span class="session-source-icon" role="img" aria-label={icon().label} title={icon().label}>
          <Show
            when={icon().art}
            fallback={<Icon name={props.channel ? "messageCircle" : "monitor"} />}
          >
            {(url) => (
              <span class="session-source-icon__art" style={{ "mask-image": `url("${url()}")` }} />
            )}
          </Show>
        </span>
      )}
    </Show>
  );
}
