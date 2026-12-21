import type {
  ChannelProgressDraftLine,
  createChannelProgressDraftCompositor,
} from "openclaw/plugin-sdk/channel-outbound";

type Item = Parameters<ReturnType<typeof createChannelProgressDraftCompositor>["pushItemEvent"]>[0];
type Timing = { stamp: string; start: number; duration?: string };
const maxTimings = 512;

function createClock(timeZone?: string) {
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone });
  } catch {
    return new Intl.DateTimeFormat("en-GB", options);
  }
}

export function createTelegramToolTiming(timeZone?: string) {
  const clock = createClock(timeZone);
  const timings = new Map<string, Timing>();
  return {
    capture(item: Item) {
      const id = item.itemId?.trim();
      if (!id || !["command", "tool", "patch"].includes(item.kind ?? "")) {
        return;
      }
      if (item.hideFromChannelProgress) {
        return () => {
          timings.delete(id);
        };
      }
      if (item.suppressChannelProgress) {
        return;
      }
      const tick = performance.now();
      if (item.phase === "start") {
        const stamp = `[${clock.format(Date.now())}]`;
        return () => {
          if (timings.has(id)) {
            return;
          }
          const oldest = timings.size >= maxTimings ? timings.keys().next().value : undefined;
          if (oldest !== undefined) {
            timings.delete(oldest);
          }
          timings.set(id, { stamp, start: tick });
        };
      }
      if (
        item.phase === "end" ||
        ["failed", "completed", "cancelled", "canceled", "error", "blocked"].includes(
          item.status ?? "",
        )
      ) {
        return () => {
          const row = timings.get(id);
          if (!row || row.duration !== undefined) {
            return;
          }
          const elapsed = tick - row.start;
          row.duration = elapsed < 1000 ? "<1s" : `${Math.round(elapsed / 1000)}s`;
        };
      }
      return undefined;
    },
    read(line: ChannelProgressDraftLine) {
      if (!line.id || / ×\d+$/u.test(line.label) || / ×\d+$/u.test(line.detail ?? "")) {
        return;
      }
      return timings.get(line.id);
    },
  };
}
export type TelegramToolTiming = ReturnType<typeof createTelegramToolTiming>;
