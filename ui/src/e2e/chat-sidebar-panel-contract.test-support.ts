import type { Page } from "playwright";
import { controlUiBundledSettingsStorageKey } from "../test-helpers/control-ui-e2e.ts";

export async function seedUnavailableMainPanelLayout(
  page: Page,
  baseUrl: string,
  targetSessionKey: string,
): Promise<void> {
  await page.addInitScript(
    ({ key, sessionKey }) => {
      localStorage.setItem(
        key,
        JSON.stringify({
          sidebarSessionLayouts: {
            [sessionKey]: {
              columns: [
                {
                  id: "side-panel-column",
                  side: "right",
                  panels: ["unavailable", "workspace", "conversation"].map((slot) => ({
                    id: slot,
                    slot,
                  })),
                  activePanelId: "workspace",
                  width: 480,
                  height: 360,
                },
              ],
              mainPanelId: "unavailable",
              open: true,
            },
          },
        }),
      );
    },
    {
      key: controlUiBundledSettingsStorageKey(baseUrl),
      sessionKey: targetSessionKey,
    },
  );
}

export type ColdOpenOutcome =
  | { outcome: "loading" | "content" }
  | {
      outcome: "generic-empty";
      heading: string;
      description: string;
      emptyStateOffersAction: boolean;
    };

export async function readColdOpenOutcome(page: Page): Promise<ColdOpenOutcome> {
  const activePanel = page.locator(".side-panel__panel:not([hidden])");
  await activePanel.waitFor();
  await activePanel.locator(":scope > *").first().waitFor();
  if ((await activePanel.locator("openclaw-panel-loading-skeleton").count()) > 0) {
    return { outcome: "loading" };
  }
  const emptyState = activePanel.locator("openclaw-panel-empty-state").first();
  if (!(await emptyState.count())) {
    return { outcome: "content" };
  }
  return {
    outcome: "generic-empty",
    heading: (await emptyState.locator(".empty-state__title").textContent())?.trim() ?? "",
    description:
      (await emptyState.locator(".empty-state__description").textContent())?.trim() ?? "",
    emptyStateOffersAction:
      (await activePanel
        .locator('a[href]:not([aria-disabled="true"]), button:enabled:not([aria-disabled="true"])')
        .filter({ visible: true })
        .count()) > 0,
  };
}
