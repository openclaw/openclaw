import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { PluginApprovalPresentationScope } from "../../../packages/gateway-protocol/src/schema/approvals.ts";

export function grantsForSession(
  scope: PluginApprovalPresentationScope | null | undefined,
): boolean {
  return scope?.kind === "participant-session-grant";
}

export function compactApprovalCommand(command: string): string {
  const singleLine = command.replace(/\s+/g, " ").trim();
  return singleLine.length > 64 ? `${truncateUtf16Safe(singleLine, 61)}…` : singleLine;
}
