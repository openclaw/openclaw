import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
declare const runtime: {
  channel: { inbound: { buildContext: typeof buildChannelInboundEventContext } };
};
runtime.channel.inbound.buildContext({});
function local(buildChannelInboundEventContext: () => void) {
  buildChannelInboundEventContext();
}
local(() => {});
