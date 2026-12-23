import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const TALK_CONSULT_VOICE_REPLY_FIELD = "openclawTalkConsultVoiceReply";

export const TALK_CONSULT_ALREADY_DELIVERED_MESSAGE =
  "OpenClaw already delivered this consult result internally. Do not repeat it.";

export function isTalkConsultVoiceReply(message: unknown): boolean {
  return asOptionalRecord(message)?.[TALK_CONSULT_VOICE_REPLY_FIELD] === true;
}
