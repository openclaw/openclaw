import { getTelegramRuntime } from "./runtime.js";

export function openTelegramTopicProgress(assertCurrent?: () => void) {
  return getTelegramRuntime().state.openKeyedStoreV2<true | { displayUntil: number }>(
    {
      namespace: "telegram.topic-discovery",
      retention: "retained",
    },
    assertCurrent && { assertCurrent },
  );
}
