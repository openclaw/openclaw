import type { ApprovalExplanation } from "../../packages/gateway-protocol/src/schema/approvals.js";
import { escapeMarkdownText } from "../shared/text/escape-markdown.js";

export function formatApprovalExplanationLines(
  explanation: ApprovalExplanation | undefined,
  pending: boolean,
  format: "markdown" | "plain" = "markdown",
): string[] {
  if (!explanation) {
    return [];
  }
  const text = format === "markdown" ? escapeMarkdownText : (value: string) => value;
  return [
    ...(explanation.agentPurpose
      ? [`Agent says (not verified): ${text(explanation.agentPurpose)}`]
      : []),
    `Origin: ${text(explanation.origin)}`,
    `Action: ${explanation.actionClass}`,
    ...(pending ? [`If you deny: ${text(explanation.denyConsequence)}`] : []),
  ];
}
