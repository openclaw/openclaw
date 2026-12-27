import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";

type Reaction = { accountId?: string; channelId: string; messageId: string; emoji: string };
type Tracker = (reaction: Reaction) => void;

const tracking = resolveGlobalSingleton(
  Symbol.for("openclaw.discord.reactionTracking"),
  () => new AsyncLocalStorage<{ bind?: Tracker }>(),
);

export async function withDiscordReactionTracking<T>(
  bind: Tracker,
  run: () => Promise<T>,
): Promise<T> {
  const scope: { bind?: Tracker } = { bind };
  try {
    return await tracking.run(scope, run);
  } finally {
    delete scope.bind;
  }
}

export function trackAddedDiscordReaction(reaction: Reaction) {
  tracking.getStore()?.bind?.(reaction);
}
