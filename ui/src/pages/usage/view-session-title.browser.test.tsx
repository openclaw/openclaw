import { afterEach, expect, it, vi } from "vitest";
import { page as browser } from "vitest/browser";
import { registerUsageEnglish } from "../../i18n/locales/en-usage.ts";
import "../../styles.css";
import "../../styles/usage.css";
import {
  cacheSnapshot,
  cleanupUsagePageTest,
  loadUsagePage,
  settleUsagePage,
  usageButton,
} from "./usage-page.test-support.ts";

registerUsageEnglish();
afterEach(cleanupUsagePageTest);

it("shows distinguishing session names in narrow Usage rows and in details", async () => {
  await browser.viewport(390, 844);
  const { result } = cacheSnapshot("fresh");
  const firstActivity = Date.now();
  const sessions = ["Blue Harbor", "Copper Ridge"].map((suffix, index) => ({
    key: `agent:main:usage-title-${index}`,
    agentId: "main",
    label: `December monthly reconciliation for cross-functional operations and incident response — ${suffix}`,
    usage: { ...result.totals, firstActivity },
  }));
  const request = vi.fn(async (method: string, params?: { key?: string }) =>
    method === "sessions.usage"
      ? {
          ...result,
          sessions: params?.key ? sessions.filter(({ key }) => key === params.key) : sessions,
        }
      : { providers: [], points: [], logs: [] },
  );
  const { page } = await loadUsagePage(request);
  const buttons = sessions.map(({ label }) => usageButton(page, label, ".session-bar-selection"));
  for (const button of buttons) {
    const title = button.querySelector(".session-bar-title")!;
    const range = document.createRange();
    range.selectNodeContents(title);
    const bounds = title.getBoundingClientRect();
    expect(range.getClientRects().length).toBeGreaterThan(1);
    for (const line of range.getClientRects()) {
      expect(line.right).toBeLessThanOrEqual(bounds.right + 1);
    }
  }
  buttons[1]!.click();
  await settleUsagePage(page);
  expect(request).toHaveBeenCalledWith(
    "sessions.usage.timeseries",
    expect.objectContaining({ key: sessions[1]!.key }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(page.querySelector(".session-detail-title")?.textContent).toBe(sessions[1]!.label);
});
