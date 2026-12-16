import type { Page } from "playwright";
import { expect } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";

export function installSetupGateway(page: Page, options: Parameters<typeof installMockGateway>[1]) {
  return installMockGateway(page, {
    ...options,
    featureMethods: [
      "config.get",
      "config.patch",
      "models.authStatus",
      "models.list",
      ...(options?.featureMethods ?? []),
    ],
    methodResponses: {
      "models.authStatus": { ts: 1, providers: [], providerCapabilities: [] },
      ...options?.methodResponses,
    },
  });
}

export async function openModelSetup(page: Page, baseUrl?: string) {
  const response = baseUrl ? await page.goto(`${baseUrl}settings/model-setup`) : null;
  const catalog = page.locator("[data-models-catalog]");
  const add = page.locator("[data-models-add-provider]");
  await expect.poll(async () => (await catalog.isVisible()) || (await add.isEnabled())).toBe(true);
  if (!(await catalog.isVisible())) {
    await add.click();
  }
  await page.getByRole("heading", { name: "Add a provider", exact: true }).waitFor();
  expect(new URL(page.url()).pathname).toBe("/settings/model-providers");
  return response;
}
