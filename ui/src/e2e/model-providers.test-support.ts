import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { MockGatewayControls, MockGatewayRequest } from "../test-helpers/control-ui-e2e.ts";

export function observeModelsEntry(required: string[]) {
  if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
    throw new Error("Models readiness requires Chromium layout-shift observation");
  }
  const modelsPath = "/settings/model-providers";
  const controls = [
    "[data-models-catalog-search]",
    "[data-models-login-discover]",
    'button[aria-label="Refresh local models"]',
    ...required,
  ];
  const shifts: { at: number; value: number; input: boolean; sources: string[] }[] = [];
  const record = (records: PerformanceEntry[]) => {
    for (const entry of records) {
      const shift = entry as PerformanceEntry & {
        value: number;
        hadRecentInput: boolean;
        sources: { node: Node | null }[];
      };
      shifts.push({
        at: shift.startTime,
        value: shift.value,
        input: shift.hadRecentInput,
        sources: shift.sources.map(({ node }) => {
          const element = node instanceof Element ? node : node?.parentElement;
          return element?.classList.item(0) ?? element?.localName ?? "detached";
        }),
      });
    }
  };
  const observer = new PerformanceObserver((list) => record(list.getEntries()));
  observer.observe({ type: "layout-shift", buffered: true });
  const start = (from: number) => {
    let previous = "";
    let stablePaints = 0;
    const sample = () => {
      const local = document
        .querySelector('button[aria-label="Refresh local models"]')
        ?.closest(".model-providers__catalog-group");
      const choices = Array.from(
        local?.querySelectorAll<HTMLElement>("[data-models-catalog-provider] button") ?? [],
      );
      const boxes = [
        ...controls.map((selector) => document.querySelector<HTMLElement>(selector)),
        ...choices,
      ].map((el) => {
        return el?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          !el.matches(":disabled") &&
          el.offsetWidth > 0 &&
          el.offsetHeight > 0
          ? el.getBoundingClientRect()
          : null;
      });
      if (document.fonts.status === "loading") {
        previous = "";
        stablePaints = 0;
        void document.fonts.ready.then(() => requestAnimationFrame(sample));
        return;
      }
      const current =
        location.pathname === modelsPath && choices.length > 0 && boxes.every(Boolean)
          ? JSON.stringify([
              boxes,
              choices.map((el) => el.closest("article")?.dataset.modelsCatalogProvider),
            ])
          : "";
      stablePaints = current && current === previous ? stablePaints + 1 : 0;
      if (stablePaints === 2) {
        const end = performance.now();
        record(observer.takeRecords());
        observer.disconnect();
        performance.measure("models-ready", {
          start: from,
          end,
          detail: shifts
            .filter((shift) => shift.at >= from && shift.at <= end)
            .map(({ at, value, input, sources }) => ({ at: at - from, value, input, sources })),
        });
        return;
      }
      previous = current;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  };
  if (location.pathname === modelsPath) {
    start(0);
  } else {
    document.addEventListener(
      "click",
      (event) => {
        if (event.target instanceof Element && event.target.closest("a")?.pathname === modelsPath) {
          start(performance.now());
        }
      },
      true,
    );
  }
}

export async function openTencentTokenHubKeyForm(page: Page) {
  await page.locator("[data-models-catalog-search]").fill("tencent-tokenhub");
  await page.getByRole("button", { name: "Connect: Tencent Cloud", exact: true }).click();
  await page.getByRole("button", { name: /^Tencent TokenHub API key\b/ }).click();
  return page.getByRole("dialog", { name: "Add provider" });
}

export async function openCatalogAddAccount(page: Page, provider: string) {
  const card = page.locator(`[data-models-catalog-provider="${provider}"]`);
  await card.getByRole("button", { name: /^Manage:/u }).click();
  const row = page.locator(`li[data-provider-id="${provider}"]`);
  await row.getByRole("button", { name: /^Add account:/u }).click();
}

export async function openMoreModelSettings(scope: Locator) {
  const more = scope.getByRole("button", { name: "More settings", exact: true });
  if ((await more.getAttribute("aria-expanded")) === "false") {
    await more.click();
  }
}

export async function openAgentFallbackChain(editor: Locator) {
  await openMoreModelSettings(editor);
  const row = editor
    .locator(".settings-row")
    .filter({ has: editor.page().getByText("Fallback model", { exact: true }) });
  const edit = row.getByRole("button", { name: "Edit fallback chain", exact: true });
  if ((await edit.getAttribute("aria-expanded")) === "false") {
    await edit.click();
  }
  return row.locator("openclaw-multi-select");
}

export function requestRaw(request: MockGatewayRequest): Record<string, unknown> {
  const params = request.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("Expected config mutation params");
  }
  return JSON.parse(String((params as Record<string, unknown>).raw)) as Record<string, unknown>;
}

export async function resolveConfigMutation(
  gateway: MockGatewayControls,
  config: Record<string, unknown>,
  hash: string,
  apiKeyProvider?: string,
) {
  await gateway.setMethodResponse("config.get", sourceConfigSnapshot(config, hash));
  await gateway.resolveDeferred(
    apiKeyProvider ? "models.authSetApiKey" : "config.patch",
    apiKeyProvider
      ? { provider: apiKeyProvider, profileId: `${apiKeyProvider}:manual-api-key` }
      : { ok: true, config, hash },
  );
}

export function providerConfig(value: string): { apiKey: string } {
  return Object.fromEntries([["apiKey", value]]) as { apiKey: string };
}

export function createProviderProofCapture(getArtifactDir: () => string) {
  return async (fileName: string, content: Locator): Promise<void> => {
    const page = content.page();
    await writeFile(
      path.join(getArtifactDir(), fileName),
      await takeControlUiViewportScreenshot(page, page.locator(".shell"), [content]),
    );
  };
}

export async function expandProvider(page: Page, providerId: string): Promise<Locator> {
  const row = page.locator(`li.provider-row[data-provider-id="${providerId}"]`);
  const summary = row.locator("button.provider-row__summary");
  await summary.waitFor();
  if ((await summary.getAttribute("aria-expanded")) !== "true") {
    await summary.click();
  }
  await expect.poll(() => summary.getAttribute("aria-expanded")).toBe("true");
  await row.locator(".provider-row__detail").waitFor();
  return row;
}
