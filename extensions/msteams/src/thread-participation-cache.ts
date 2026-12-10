import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { createPersistentDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalMSTeamsRuntime } from "./runtime.js";

/**
 * Channel threads the bot has replied in.
 * Lets follow-ups in those threads pass `requireMention` as `bot_thread_participant`,
 * matching Slack's `implicitMentions.threadParticipation`.
 */

const MAX_ENTRIES = 5000;
const PERSISTENT_MAX_ENTRIES = 1000;
const PERSISTENT_NAMESPACE = "msteams.thread-participation";
const MSTEAMS_THREAD_PARTICIPATION_KEY = Symbol.for("openclaw.msteamsThreadParticipation");

type MSTeamsThreadParticipationRecord = {
  agentId?: string;
  repliedAt: number;
};

const threadParticipation = createPersistentDedupeCache<MSTeamsThreadParticipationRecord>({
  globalKey: MSTEAMS_THREAD_PARTICIPATION_KEY,
  // Like Slack, participation stays valid until bounded oldest-entry eviction removes it.
  ttlMs: 0,
  maxSize: MAX_ENTRIES,
  persistent: {
    namespace: PERSISTENT_NAMESPACE,
    maxEntries: PERSISTENT_MAX_ENTRIES,
    openStore: (options) => getOptionalMSTeamsRuntime()?.state.openKeyedStoreV2(options),
    logError: createPluginStateErrorReporter(
      getOptionalMSTeamsRuntime,
      "msteams",
      "thread-participation-state",
      "Microsoft Teams persistent thread participation state failed",
    ),
  },
});

type MSTeamsThreadRef = {
  accountId?: string | null;
  conversationId: string;
  threadId: string;
};

function makeKey(params: MSTeamsThreadRef): string {
  return JSON.stringify([
    normalizeAccountId(params.accountId),
    params.conversationId,
    params.threadId,
  ]);
}

export function recordMSTeamsThreadParticipation(
  params: MSTeamsThreadRef & { agentId?: string },
): void {
  if (!params.conversationId || !params.threadId) {
    return;
  }
  void threadParticipation.register(makeKey(params), {
    // Stored for future per-agent thread routing; current reads only need presence.
    ...(params.agentId ? { agentId: params.agentId } : {}),
    repliedAt: Date.now(),
  });
}

export async function hasMSTeamsThreadParticipationWithPersistence(
  params: MSTeamsThreadRef,
): Promise<boolean> {
  if (!params.conversationId || !params.threadId) {
    return false;
  }
  return await threadParticipation.lookup(makeKey(params));
}

export function clearMSTeamsThreadParticipationCache(): void {
  threadParticipation.clearForTest();
}
