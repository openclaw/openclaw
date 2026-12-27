import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

const ERR_MESSAGE_MAX_LEN = 256;

export function scrubDoctorErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  let stripped = "";
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      stripped += " ";
    } else if (code > 0x1f && code !== 0x7f) {
      stripped += raw.charAt(index);
    }
  }
  stripped = stripped.replace(/ {2,}/gu, " ").trim();
  if (stripped.length <= ERR_MESSAGE_MAX_LEN) {
    return stripped;
  }
  return `${truncateUtf16Safe(stripped, ERR_MESSAGE_MAX_LEN - 3)}...`;
}
