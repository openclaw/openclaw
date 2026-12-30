export {
  isSilentReplyText,
  SILENT_REPLY_TOKEN,
} from "../../packages/markdown-core/src/silent-reply.js";

export const HEARTBEAT_TOKEN = "HEARTBEAT_OK";

const HARMONY_CHANNEL_MARKER_RE = /^\s*(?:set-thought\s+)?<[\w]*\|[^>]*>\s*$/;
const BOX_DRAWING_HR_ONLY_RE = /^\s*─{3,}\s*$/;

export function isInternalFormattingArtifact(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  return HARMONY_CHANNEL_MARKER_RE.test(text) || BOX_DRAWING_HR_ONLY_RE.test(text);
}
