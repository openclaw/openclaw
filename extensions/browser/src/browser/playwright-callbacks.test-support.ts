import assert from "node:assert/strict";
import { chromium } from "playwright-core";

// A missing runtime flag would also let unpatched Playwright pass this check.
assert.throws(Function, EvalError);

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  const page = await browser.newPage();
  // setContent also serializes a callback. Set up the page with a plain expression
  // so a broken serializer fails on the action that needs it.
  await page.evaluate("document.body.innerHTML = '<p>Ready</p>'");

  const callbacks = {
    readTitle(this: void) {
      return document.title;
    },
    async setTitle(this: void, value: string) {
      document.title = await Promise.resolve(value);
      return document.title;
    },
  };
  assert.equal(
    await page.evaluate(function () {
      return document.body.textContent;
    }),
    "Ready",
  );
  assert.equal(await page.evaluate(callbacks.setTitle, "Updated"), "Updated");
  assert.equal(await page.evaluate(callbacks.readTitle), "Updated");
  assert.equal(await page.locator("p").evaluate((element) => element.textContent), "Ready");
  await assert.rejects(page.evaluate(Date.now), /not well-serializable/);
  console.log("Playwright callbacks passed with host string compilation disabled");
} finally {
  await browser.close();
}
