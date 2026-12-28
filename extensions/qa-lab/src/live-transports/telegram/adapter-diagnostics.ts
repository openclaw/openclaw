import type { TelegramUserbotUpdate } from "./userbot-driver.runtime.js";

const TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT = 9_999;

export function createTelegramQaObserverState(writeOffset: number | undefined) {
  return {
    ownUpdates: 0,
    otherSenderUpdates: 0,
    offRouteBotUpdates: 0,
    matchedCount: 0,
    relevantUpdateKinds: new Set<TelegramUserbotUpdate["kind"]>(),
    writeOffset,
  };
}

export function renderTelegramQaDiagnosticCount(value: number) {
  return value > TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT
    ? `${TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT}+`
    : String(value);
}

export function describeTelegramQaObserverState(
  state: ReturnType<typeof createTelegramQaObserverState>,
  writes: string[] | undefined,
) {
  const filtered = state.ownUpdates + state.otherSenderUpdates + state.offRouteBotUpdates;
  const recentWrites =
    writes && state.writeOffset !== undefined && state.writeOffset <= writes.length
      ? writes.slice(Math.max(state.writeOffset, writes.length - 4)).join(", ") || "none"
      : "unavailable";
  const updateKinds =
    state.relevantUpdateKinds.size > 0 ? [...state.relevantUpdateKinds] : ["none"];
  return [
    `telegram userbot updates=${renderTelegramQaDiagnosticCount(filtered + state.matchedCount)}`,
    `filtered=${renderTelegramQaDiagnosticCount(filtered)}`,
    `matched=${renderTelegramQaDiagnosticCount(state.matchedCount)}`,
    `update kinds=[${updateKinds.join(",")}]`,
    `own updates=${renderTelegramQaDiagnosticCount(state.ownUpdates)}`,
    `other sender updates=${renderTelegramQaDiagnosticCount(state.otherSenderUpdates)}`,
    `off-route bot updates=${renderTelegramQaDiagnosticCount(state.offRouteBotUpdates)}`,
    `recent Bot API write statuses in proxy log=[${recentWrites}]`,
  ].join("; ");
}
