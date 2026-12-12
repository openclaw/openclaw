import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { APPROVAL_AGENT_PURPOSE_MAX_LENGTH } from "../../packages/gateway-protocol/src/approval-purpose.js";
import { redactSensitiveText } from "../logging/redact.js";
import { sanitizeExecApprovalDisplayText } from "./exec-approval-text-sanitize.js";

export function sanitizeApprovalAgentPurpose(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 32_768) {
    return undefined;
  }
  const text = sanitizeExecApprovalDisplayText(
    redactSensitiveText(value, { mode: "tools" }).replace(/\s+/gu, " ").trim(),
  );
  if (!text) {
    return undefined;
  }
  return text.length > APPROVAL_AGENT_PURPOSE_MAX_LENGTH
    ? truncateUtf16Safe(text, APPROVAL_AGENT_PURPOSE_MAX_LENGTH - 1) + "…"
    : text;
}
