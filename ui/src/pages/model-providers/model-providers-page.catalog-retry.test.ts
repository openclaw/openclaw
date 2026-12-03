/* @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createHarness,
  drainPageUpdates,
  requestCount,
  waitForProviders,
} from "./model-providers-page.test-support.tsx";

afterEach(() => {
  document.body.replaceChildren();
});

// First-run setup lives on this page; a failed catalog refresh must keep the last good models and
// offer a retry instead of an empty list (the release's native catalog retry, 47e3ab067008).
it("keeps the last good models and offers a retry when the catalog refresh fails", async () => {
  const { context, request } = createHarness("main");
  const originalRequest = request.getMockImplementation()!;
  request.mockImplementation(async (method: string) => {
    if (method === "config.get") {
      return {
        config: { agents: { defaults: { model: "openai/gpt-5" } } },
        hash: "catalog-retry",
      };
    }
    if (method === "models.list") {
      return {
        models: [{ id: "gpt-5", name: "GPT-5", provider: "openai", available: true }],
        refreshFailed: true,
        providerOutcomes: [{ provider: "openai", status: "unavailable" }],
      };
    }
    return originalRequest(method);
  });
  const page = appendPage(context);
  await waitForProviders(page);
  await drainPageUpdates(page);

  const alert = () =>
    page.querySelector<HTMLElement>('.model-providers__catalog-feedback [role="alert"]');
  await waitForSolid(() => expect(alert()).not.toBeNull());
  expect(page.querySelector(".model-providers__defaults")?.textContent).toContain("GPT-5");

  const listsBefore = requestCount(request, "models.list");
  alert()!.querySelector<HTMLButtonElement>("button")!.click();
  await waitForSolid(() =>
    expect(requestCount(request, "models.list")).toBeGreaterThan(listsBefore),
  );
  expect(page.querySelector(".model-providers__defaults")?.textContent).toContain("GPT-5");
});
