import type { Page } from "playwright";

export async function openProgressHomeDock(
  page: Page,
  options: { waitForSession?: boolean } = {},
): Promise<void> {
  const label = "Talk to your Home agent";
  const toggle = page.getByRole("button", { name: label, exact: true, includeHidden: true });
  await toggle.waitFor({ state: "attached" });
  const drawer = (await page.getByRole("button", { name: label, exact: true }).count()) === 0;
  if (drawer) {
    await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  }
  await page.getByRole("button", { name: label, exact: true }).click();
  if (drawer) {
    await page.getByRole("dialog", { name: "Navigation", exact: true }).press("Escape");
    await page
      .getByRole("dialog", { name: "Navigation", exact: true })
      .waitFor({ state: "hidden" });
  }
  if (options.waitForSession !== false) {
    await page.locator("openclaw-home-session").waitFor();
  }
}
