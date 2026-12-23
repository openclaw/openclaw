import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const TALK_CONSULT_VOICE_REPLY_FIELD = "openclawTalkConsultVoiceReply";

export function isTalkConsultVoiceReply(message: unknown): boolean {
  return asOptionalRecord(message)?.[TALK_CONSULT_VOICE_REPLY_FIELD] === true;
}
