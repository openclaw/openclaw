export const SILENT_REPLY_TOKEN = "NO_REPLY";

export function isSilentReplyText(text?: string): boolean {
  const trimmed = text?.trim();
  return (
    trimmed?.length === SILENT_REPLY_TOKEN.length && trimmed.toUpperCase() === SILENT_REPLY_TOKEN
  );
}
