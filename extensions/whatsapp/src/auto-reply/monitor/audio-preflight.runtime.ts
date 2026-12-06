import { createChannelPreflightAudio } from "openclaw/plugin-sdk/media-understanding-runtime";
import { hasWhatsAppAudioBody } from "./audio-preflight.js";

export const groupAudio = createChannelPreflightAudio({
  channel: "whatsapp",
  isAudio: hasWhatsAppAudioBody,
});

export { transcribeFirstAudio } from "openclaw/plugin-sdk/media-runtime";
