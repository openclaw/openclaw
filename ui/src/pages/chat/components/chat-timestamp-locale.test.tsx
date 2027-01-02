import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "../../../i18n/index.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { ChatTimestamp } from "./chat-message-timestamp-view.tsx";

afterEach(() => vi.restoreAllMocks());

it("formats chat labels and context accessibility text with the UI locale", () => {
  vi.spyOn(i18n, "getLocale").mockReturnValue("de");
  const timestamp = Date.UTC(2020, 2, 4, 12, 34, 56);
  const date = new Date(timestamp);
  const view = mountSolid(() => (
    <ChatTimestamp timestamp={timestamp} metadata={[<span>Usage</span>]} />
  ));
  try {
    expect(view.container.querySelector(".chat-group-timestamp")?.textContent).toBe(
      date.toLocaleDateString("de", { month: "short", day: "numeric", year: "numeric" }),
    );
    expect(view.container.querySelector(".msg-meta__time")?.textContent).toBe(
      date.toLocaleString("de", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }),
    );
    expect(view.container.querySelector(".msg-meta__summary")?.getAttribute("aria-label")).toBe(
      t("chat.messages.contextFor", {
        timestamp: date.toLocaleString("de", {
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          timeZoneName: "short",
        }),
      }),
    );
  } finally {
    view.unmount();
  }
});

it("advances a relative time in place", async () => {
  const now = Date.UTC(2026, 9, 26, 12);
  vi.useFakeTimers({ now });
  const view = mountSolid(() => <ChatTimestamp timestamp={now - 60_000} />);
  try {
    const time = view.container.querySelector("time");
    expect(time?.textContent).toBe("1m ago");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(view.container.querySelector("time")).toBe(time);
    expect(time?.textContent).toBe("2m ago");
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
