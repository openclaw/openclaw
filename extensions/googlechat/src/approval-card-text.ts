import { truncateExecApprovalCommand } from "openclaw/plugin-sdk/approval-reply-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";

export const GOOGLECHAT_APPROVAL_COMMAND_LIMIT = 1800;
const MAX_TEXT_PARAGRAPH_CHARS = 1800;

export function escapeGoogleChatApprovalCardText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildGoogleChatApprovalCodeWidget(text: string) {
  const preview = truncateExecApprovalCommand(text, GOOGLECHAT_APPROVAL_COMMAND_LIMIT);
  // HTML normalizes carriage returns even inside preformatted text.
  const jsonString = preview.includes("\r");
  const code = jsonString ? JSON.stringify(preview) : preview;
  return {
    textParagraph: {
      text: `${preview !== text ? "<b>Shortened command preview</b><br>" : ""}${jsonString ? "JSON string. Decode it to recover the displayed text.<br>" : ""}<pre><code>${escapeGoogleChatApprovalCardText(code)}</code></pre>`,
    },
  };
}

export function buildGoogleChatApprovalTextWidget(text: string, format: "text" | "html" = "text") {
  const truncated =
    text.length <= MAX_TEXT_PARAGRAPH_CHARS
      ? text
      : `${truncateUtf16Safe(text, MAX_TEXT_PARAGRAPH_CHARS - 3)}...`;
  return {
    textParagraph: {
      text: format === "html" ? truncated : escapeGoogleChatApprovalCardText(truncated),
    },
  };
}
