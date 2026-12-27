import { probeGoogleChat, sendGoogleChatMessage } from "./api.js";
import { resolveGoogleChatWebhookPath, startGoogleChatMonitor } from "./monitor.js";
import { uploadGoogleChatOutboundMedia } from "./outbound-media.js";

export const googleChatChannelRuntime = {
  probeGoogleChat,
  sendGoogleChatMessage,
  uploadGoogleChatOutboundMedia,
  resolveGoogleChatWebhookPath,
  startGoogleChatMonitor,
};
