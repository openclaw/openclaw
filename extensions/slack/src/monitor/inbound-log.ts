import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";

export const slackInboundLog = createSubsystemLogger("gateway/channels/slack").child("inbound");
