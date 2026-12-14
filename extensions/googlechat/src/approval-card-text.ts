import { truncateExecApprovalCommand } from "openclaw/plugin-sdk/approval-reply-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";

export const GOOGLECHAT_APPROVAL_COMMAND_LIMIT = 1800;
const MAX_TEXT_PARAGRAPH_CHARS = 1800;

export function escapeGoogleChatApprovalCardText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildGoogleChatApprovalCodeWidget(text: string) {
  const preview = truncateExecApprovalCommand(text, GOOGLECHAT_APPROVAL_COMMAND_LIMIT);
  return {
    textParagraph: {
      text: `${preview !== text ? "<b>Shortened command preview</b><br>" : ""}<pre><code>${escapeGoogleChatApprovalCardText(preview)}</code></pre>`,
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
