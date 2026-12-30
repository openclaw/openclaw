import { writeFile } from "node:fs/promises";
import path from "node:path";
import { devices, type Locator, type Page, webkit } from "playwright";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";

export async function withWebKitPhone(
  suite: { server: { baseUrl: string } },
  options: Parameters<typeof webkit.launchPersistentContext>[1],
  run: (page: Page, baseUrl: string) => Promise<void>,
) {
  const context = await webkit.launchPersistentContext("", {
    ...options,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", (error) => console.error("WebKit page error", error.message));
    const fixtureOrigin = "http://localhost:8812";
    await page.route(/^https?:/, async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== fixtureOrigin || route.request().method() !== "GET") {
        await route.abort();
        return;
      }
      const ownedUrl = new URL(suite.server.baseUrl);
      ownedUrl.pathname = url.pathname;
      ownedUrl.search = url.search;
      const asset = await fetch(ownedUrl, { redirect: "error" });
      await route.fulfill({
        status: asset.status,
        contentType: asset.headers.get("content-type") ?? undefined,
        body: Buffer.from(await asset.arrayBuffer()),
      });
    });
    await run(page, fixtureOrigin + "/");
  } finally {
    await context.close();
  }
}

export async function pressOriginalActionCenter(action: Locator) {
  await action.click({ trial: true });
  const { x, y, width, height } = (await action.boundingBox())!;
  await action.page().mouse.click(x + width / 2, y + height / 2);
}

export const desktopSafari =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

export const phone = {
  ...devices["iPhone 13"],
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 1,
  colorScheme: "dark" as const,
};

export async function samplePhoneDictation(
  page: Page,
  surface: Locator,
  artifactDir: string,
  capture?: string,
) {
  const geometry = await surface.evaluate((element) => {
    const composer = element.getBoundingClientRect();
    const rect = (selector: string) => {
      const node = element.querySelector<HTMLElement>(selector);
      const box = node?.getBoundingClientRect();
      if (!node || !box?.width) {
        return null;
      }
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return {
        x,
        y,
        left: box.left,
        width: box.width,
        height: box.height,
        edge: box.right,
        bottom: composer.bottom - box.bottom,
        right: composer.right - box.right,
        top: box.top,
        end: box.bottom,
        hit: node.contains(document.elementFromPoint(x, y)),
      };
    };
    return {
      composerWidth: composer.width,
      viewport: { width: innerWidth, height: innerHeight },
      resting: element.getAttribute("data-composer-layout"),
      ipad: document.documentElement.hasAttribute("data-ipad-browser"),
      keyboard: document.documentElement.hasAttribute("data-shell-keyboard"),
      focused:
        element.querySelector(".agent-chat__composer-combobox textarea") === document.activeElement,
      mic: rect(".chat-talk-control .chat-send-btn, .chat-send-btn--dictating"),
      talk: rect(".chat-send-btn--talk-idle"),
      abort: rect(".chat-send-btn--stop"),
      send: rect(".chat-send-btn--send"),
      wave: rect(".agent-chat__voice-activity[data-status=listening]"),
    };
  });
  if (capture && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
    const browser = page.context().browser()?.browserType().name() ?? "webkit";
    console.info(browser, capture, JSON.stringify(geometry));
    const frame = await takeControlUiScreenshotFrame(page, surface, [], {
      animations: "disabled",
    });
    await writeFile(path.join(artifactDir, `${browser}-${capture}.png`), frame.png);
  }
  return geometry;
}

export async function captureVoiceProof(page: Page, artifactDir: string, name: string) {
  await page.screenshot({
    animations: "disabled",
    path: path.join(artifactDir, `voice-controls/${name}.png`),
  });
}

export const safariDevices = {
  iPhone: devices["iPhone 16 Pro"],
  iPhone2x: devices["iPhone 8"],
  iPad: devices["iPad (gen 7)"],
};

export function desktopSafariOptions(device: keyof typeof safariDevices) {
  const profile = safariDevices[device];
  return {
    ...profile,
    screen: device === "iPhone" ? { width: 402, height: 874 } : profile.viewport,
    viewport: device === "iPhone2x" ? profile.viewport : { width: 402, height: 874 },
    colorScheme: phone.colorScheme,
    userAgent: desktopSafari,
  };
}

export async function emulateDesktopSafariTouch(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
  });
}

export async function setPhoneProofMeter(page: Page) {
  await page.evaluate(() => {
    const fixture = (window as Window & { openclawTalkE2eState?: { meterLevel: number } })
      .openclawTalkE2eState;
    if (!fixture) {
      throw new Error("Talk media fixture was not installed");
    }
    fixture.meterLevel = 0.16;
  });
}
