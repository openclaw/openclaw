import type { Locator, Page } from "playwright";

export const waitForSessionText = (scope: Page | Locator, text: string) =>
  scope.getByText(text, { exact: true }).waitFor();
