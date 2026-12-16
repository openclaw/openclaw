import { recordInboundSession } from "openclaw/plugin-sdk/conversation-runtime";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import {
  readAmbientTranscriptWatermarkAsync,
  readSessionUpdatedAtAsync,
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";

/** Session-store operations the Telegram message context reads; the host builder is added per processor. */
export const telegramSessionStoreRuntime = {
  readAmbientTranscriptWatermarkAsync,
  readSessionUpdatedAtAsync,
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
  recordInboundSession,
  resolveInboundLastRouteSessionKey,
  resolvePinnedMainDmOwnerFromAllowlist,
};
