import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function retiredMemoryEvents(events: readonly unknown[]) {
  const retired = new Set<unknown>();
  const completed = new Set<string>();
  for (const event of events) {
    if (!isRecord(event)) {
      continue;
    }
    if (event.type === "memory.dream.completed" || event.type === "memory.promotion.applied") {
      retired.add(event);
      if (
        event.type === "memory.dream.completed" &&
        event.phase === "light" &&
        event.outcome === "completed" &&
        typeof event.timestamp === "string" &&
        Number.isFinite(Date.parse(event.timestamp))
      ) {
        completed.add(event.timestamp);
      }
    }
  }
  for (const event of events) {
    if (
      !isRecord(event) ||
      event.type !== "memory.recall.recorded" ||
      typeof event.timestamp !== "string" ||
      !completed.has(event.timestamp) ||
      typeof event.query !== "string" ||
      !Array.isArray(event.results) ||
      !event.results.length ||
      event.results.length !== event.resultCount
    ) {
      continue;
    }
    const match = /^__dreaming_(daily|sessions)__:(\d{4}-\d{2}-\d{2})$/u.exec(event.query);
    if (!match) {
      continue;
    }
    const daily = match[1] === "daily";
    const path = daily ? `memory/${match[2]}.md` : `memory/.dreams/session-corpus/${match[2]}.txt`;
    if (
      event.results.every(
        (result) =>
          isRecord(result) && result.path === path && result.score === (daily ? 0.62 : 0.58),
      )
    ) {
      retired.add(event);
    }
  }
  return retired;
}
