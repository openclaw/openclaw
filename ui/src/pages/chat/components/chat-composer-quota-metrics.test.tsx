/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import QuotaMetrics from "./chat-composer-quota-metrics.tsx";

it.each([
  [0, "Dec 12, 1:30 PM"],
  [3, "Dec 15, 1:30 PM"],
  [20, "Jan 1, 1:30 PM"],
])("shows an unambiguous quota reset date %i days away", (days, expected) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 12, 9));
  registerChatComposerEnglish();
  const locale = vi.spyOn(i18n, "getLocale").mockReturnValue("en");
  onTestFinished(() => {
    locale.mockRestore();
    vi.useRealTimers();
  });
  const view = mountSolid(() => (
    <QuotaMetrics
      group={{
        providers: ["google"],
        displayName: "Google",
        windows: [
          {
            label: "Month",
            usedPercent: 25,
            resetAt: new Date(2026, 11, 12 + days, 13, 30).getTime(),
          },
        ],
        budgets: [],
      }}
    />
  ));
  const reset = view.container.querySelector(".context-usage__limit-reset");
  expect(reset?.textContent).toBe(expected);
  expect(reset?.getAttribute("title")).toBe(`Resets ${expected}`);
});
