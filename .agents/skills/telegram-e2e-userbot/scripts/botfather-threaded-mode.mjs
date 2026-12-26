import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Playwright errors can embed the signed Mini App URL and page text, so only
// recognized fragments leave this process.
function publicReason(error) {
  const message = String(error?.message);
  if (/Executable doesn't exist|playwright install/u.test(message)) {
    return "Playwright's Chromium is not installed where this run looks for it. Run `pnpm exec playwright install chromium`; if it is installed, set PLAYWRIGHT_BROWSERS_PATH to its directory.";
  }
  if (error?.code === "ERR_MODULE_NOT_FOUND") {
    return "The playwright package is missing from this checkout. Run `pnpm install`, then rerun.";
  }
  const known =
    message.match(/net::ERR_[A-Z_]+|Timeout \d+ms exceeded/u)?.[0] ??
    (/^[A-Z][A-Z_]+$/u.test(error?.code) ? error.code : undefined);
  return known ? `${known}.` : undefined;
}

export async function setBotFatherThreadedMode({ urlFile, username, enabled, chromium }) {
  let browser;
  let state;
  let failure;
  let stage = "reading the Mini App URL";
  try {
    if ((fs.statSync(urlFile).mode & 0o077) !== 0) {
      throw new Error("Mini App URL file must be private.");
    }
    stage = "starting the browser";
    browser = await chromium.launch();
    stage = "opening the Mini App";
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.goto(fs.readFileSync(urlFile, "utf8"), {
      waitUntil: "networkidle",
      timeout: 60_000,
    });
    stage = "finding the bot's settings";
    await page
      .getByText(new RegExp(`@${username}(?![A-Za-z0-9_])`, "i"))
      .first()
      .click({ timeout: 30_000 });
    await page.getByText("Bot Settings", { exact: true }).first().click();
    const toggle = page.getByText("Threaded Mode", { exact: true }).first();
    await toggle.waitFor({ state: "visible" });
    await page.waitForLoadState("networkidle");
    const enabledMarker = page
      .getByText("Disallow users to create new threads", { exact: false })
      .first();
    const before = await enabledMarker.isVisible();
    stage = "changing the switch";
    if (before !== enabled) {
      await toggle.click();
      await page.waitForLoadState("networkidle");
      await enabledMarker.waitFor({ state: enabled ? "visible" : "hidden", timeout: 30_000 });
    }
    const after = await enabledMarker.isVisible();
    if (after !== enabled) {
      throw new Error("Threaded Mode was not confirmed.");
    }
    state = { before, after };
  } catch (error) {
    failure = new Error(
      [
        `BotFather Threaded Mode could not be confirmed: failed while ${stage}.`,
        publicReason(error),
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  try {
    await browser?.close();
  } catch {
    failure ??= new Error("BotFather browser cleanup failed.");
  }
  if (failure) {
    throw failure;
  }
  return state;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [urlFile, username, mode] = process.argv.slice(2);
  try {
    if (!urlFile || !username || !["on", "off"].includes(mode) || process.argv.length !== 5) {
      throw new Error("Invalid Threaded Mode helper arguments.");
    }
    // Playwright API tracing includes navigation URLs, which contain session credentials.
    delete process.env.DEBUG;
    delete process.env.PWDEBUG;
    const { chromium } = await import("playwright").catch((error) => {
      throw new Error(
        ["BotFather Threaded Mode action failed: Playwright did not load.", publicReason(error)]
          .filter(Boolean)
          .join(" "),
      );
    });
    console.log(
      JSON.stringify(
        await setBotFatherThreadedMode({ urlFile, username, enabled: mode === "on", chromium }),
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
