import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";

// Console-visible record of what happened to each inbound Slack event. Mirrors the
// Telegram `[telegram]` inbound logger so cross-channel journal-grep workflows are
// uniform; the `gateway/channels/slack` subsystem renders as `[slack]`.
export const slackInboundLog = createSubsystemLogger("gateway/channels/slack").child("inbound");
