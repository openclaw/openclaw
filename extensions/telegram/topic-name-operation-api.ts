import { isDeepStrictEqual } from "node:util";
import type { PluginStateOperationHandler } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { CachedTopic } from "./src/topic-name-cache.js";

export type TelegramTopicNameOperations = {
  observeLegacy: {
    input: {
      key: string;
      target: string;
      previous: CachedTopic;
      observed: CachedTopic;
      retiredOn: string[];
    };
    output: "applied" | "changed";
  };
};

// Mask the shared name here only when the bot's own observation can commit.
// A replacement must not inherit that label, even after a process restart.
export const executeTelegramTopicNameOperation: PluginStateOperationHandler<
  TelegramTopicNameOperations
> = ({ input: { key, target, previous, observed, retiredOn } }, tx) => {
  const [legacy, owned] = tx.lookupMany<CachedTopic>([
    { store: 0, key },
    { store: 0, key: target },
  ]);
  if (owned || !legacy || !isDeepStrictEqual(legacy, previous)) {
    return "changed";
  }
  tx.set(0, key, { ...legacy, retiredOn });
  tx.set(0, target, observed);
  return "applied";
};
