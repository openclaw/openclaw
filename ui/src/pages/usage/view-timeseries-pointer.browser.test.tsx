import { afterEach, expect, it } from "vitest";
import { registerUsageEnglish } from "../../i18n/locales/en-usage.ts";
import "../../styles.css";
import "../../styles/usage.css";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  cacheSnapshot,
  cleanupUsagePageTest,
  loadUsagePage,
  selectUsageSession,
  usagePoints,
} from "./usage-page.test-support.ts";

registerUsageEnglish();
afterEach(cleanupUsagePageTest);

it("moves the Usage slider with a touch pointer and releases the drag on cancel", async () => {
  const { result } = cacheSnapshot("fresh");
  const timestamp = Date.now() - 10_000;
  const points = usagePoints(timestamp, 4);
  const sessions = [
    {
      key: "agent:main:usage-timeline",
      agentId: "main",
      usage: { ...result.totals, firstActivity: timestamp, lastActivity: timestamp + 3_000 },
    },
  ];
  const { page } = await loadUsagePage(async (method: string) =>
    method === "sessions.usage" ? { ...result, sessions } : { providers: [], points, logs: [] },
  );
  selectUsageSession(page);
  await waitForSolid(() => expect(page.querySelector(".timeseries-svg")).not.toBeNull());
  const slider = page.querySelector<HTMLElement>(".chart-handle-left")!;
  const width = page.querySelector(".timeseries-svg")!.getBoundingClientRect().width;
  const start = () => slider.getBoundingClientRect().x + slider.offsetWidth / 2;
  const move = (type: string, pointerId: number, clientX: number) =>
    slider.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        pointerId,
        isPrimary: true,
        clientX,
      }),
    );
  const expectTimestamp = (value: number) =>
    expect(slider.getAttribute("aria-valuenow")).toBe(String(value));

  expectTimestamp(timestamp);
  const origin = start();
  move("pointerdown", 17, origin);
  move("pointermove", 17, origin + width * 0.3);
  await waitForSolid(() => expectTimestamp(timestamp + 1_000));
  move("pointercancel", 17, origin + width * 0.3);
  move("pointermove", 17, origin + width * 0.6);
  await page.updateComplete;
  expectTimestamp(timestamp + 1_000);
  const retry = start();
  move("pointerdown", 18, retry);
  move("pointermove", 18, retry + width * 0.3);
  move("pointerup", 18, retry + width * 0.3);
  await waitForSolid(() => expectTimestamp(timestamp + 2_000));
});
