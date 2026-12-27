import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveCodexUnsubscribeTimeoutMs,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerPendingSupervisionBranch } from "./session-binding.js";

export function withPendingSupervisionCleanup(
  pending: CodexAppServerPendingSupervisionBranch,
  cleanupThreadIds: string[],
): CodexAppServerPendingSupervisionBranch {
  return {
    sourceThreadId: pending.sourceThreadId,
    ...(pending.connectionFingerprint
      ? { connectionFingerprint: pending.connectionFingerprint }
      : {}),
    ...(pending.lastTurnId ? { lastTurnId: pending.lastTurnId } : {}),
    ...(cleanupThreadIds.length > 0 ? { cleanupThreadIds } : {}),
  };
}

export async function cleanPendingSupervisionArtifacts(
  client: CodexAppServerClient,
  pending: CodexAppServerPendingSupervisionBranch,
  config?: OpenClawConfig,
): Promise<string[]> {
  const remaining: string[] = [];
  for (const threadId of pending.cleanupThreadIds ?? []) {
    try {
      await client.request(
        "thread/archive",
        { threadId },
        { timeoutMs: resolveCodexUnsubscribeTimeoutMs(config) },
      );
    } catch (error) {
      const message = formatErrorMessage(error).toLowerCase();
      if (
        message.includes("no rollout found for thread id") ||
        message.includes("thread not found") ||
        message.includes("already archived")
      ) {
        continue;
      }
      await unsubscribeCodexThreadBestEffort(client, {
        threadId,
        timeoutMs: resolveCodexUnsubscribeTimeoutMs(config),
      });
      embeddedAgentLog.warn("failed to archive temporary Codex supervision thread", {
        threadId,
        error,
      });
      remaining.push(threadId);
    }
  }
  return remaining;
}
