import type { CliNativeReply } from "../cli-output-contracts.js";

export function cliAssistantItemId(runId: string): string {
  return `cli-assistant:${runId}`;
}

export function cliUsageItemId(runId: string): string {
  return `cli-usage:${runId}`;
}

export function cliNativeReplyKey(
  reply: Pick<CliNativeReply, "cliSessionId" | "externalId">,
): string {
  return `${reply.cliSessionId}:${reply.externalId}`;
}

export function cliInterimAssistantItemId(
  runId: string,
  nativeIdentity: { cliSessionId: string; externalId: string },
): string {
  return `${cliAssistantItemId(runId)}:interim:${cliNativeReplyKey(nativeIdentity)}`;
}
