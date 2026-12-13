import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";

const MAX_TEXT_PARAGRAPH_CHARS = 1800;

export function escapeGoogleChatApprovalCardText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildGoogleChatApprovalCodeWidget(text: string) {
  const jsonString = text.includes("\r");
  const content = jsonString ? JSON.stringify(text) : text;
  const label = jsonString ? "JSON string. Decode it to recover the exact text.<br>" : "";
  return {
    textParagraph: {
      text: `${label}<pre><code>${escapeGoogleChatApprovalCardText(content)}</code></pre>`,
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
