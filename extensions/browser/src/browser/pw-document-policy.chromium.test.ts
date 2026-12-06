import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import { assertBrowserNavigationResultAllowed } from "./navigation-guard.js";
import { launchChromium, readTargetId } from "./pw-chromium.test-support.js";
import {
  closePlaywrightBrowserConnection,
  getCurrentHistoryUrlViaPlaywright,
  getPageForTargetId,
} from "./pw-session.js";
import { getPageTextViaPlaywright } from "./pw-tools-core.activity.js";
import { takeScreenshotViaPlaywright } from "./pw-tools-core.interactions.content.js";
import { responseBodyViaPlaywright } from "./pw-tools-core.responses.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const allowed = "http://127.0.0.1:11111";
const denied = "http://127.0.0.2:11111";
const policy = { dangerouslyAllowPrivateNetwork: true, blockedHostnames: ["127.0.0.2"] };

describe.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "browser producing-document policy",
  () => {
    it("preserves allowed waiting readers and refuses denied screenshot/response producers", async () => {
      const { context, cdpUrl } = await launchChromium(tempDirs.make("document-policy-"));
      try {
        const page = context.pages()[0] ?? (await context.newPage());
        await page.route("**/*", async (route) => {
          const url = route.request().url();
          await route.fulfill({
            contentType: "text/html",
            body: url.endsWith("/wait")
              ? "<main>Waiting</main>"
              : `<main id="result">${url.startsWith(denied) ? "DENIED BODY" : "ALLOWED BODY"}</main>`,
          });
        });
        await page.goto(`${allowed}/wait`);
        const target = {
          cdpUrl,
          cdpPolicy: {},
          targetId: await readTargetId(page),
          assertCurrentUrlAllowed: (url: string, signal?: AbortSignal) =>
            assertBrowserNavigationResultAllowed({ url, ssrfPolicy: policy, signal }),
        };
        const controlled = await getPageForTargetId(target);
        const screenshot = async (destination: string, permitted: boolean) => {
          await page.goto(`${allowed}/wait`);
          const capture = takeScreenshotViaPlaywright({
            ...target,
            element: "#result",
            timeoutMs: 5_000,
          });
          const outcome = permitted
            ? expect(capture).resolves.toMatchObject({ buffer: expect.any(Buffer) })
            : expect(capture).rejects.toThrow(/Blocked hostname/);
          await page.goto(destination);
          await outcome;
        };
        await screenshot(`${allowed}/result`, true);
        await screenshot(`${denied}/result`, false);

        const response = async (destination: string, permitted: boolean) => {
          await page.goto(`${allowed}/wait`);
          const subscriptions = vi.spyOn(controlled, "on");
          const read = responseBodyViaPlaywright({ ...target, url: destination, timeoutMs: 5_000 });
          const outcome = permitted
            ? expect(read).resolves.toMatchObject({ body: expect.stringContaining("ALLOWED BODY") })
            : expect(read).rejects.toThrow(/Blocked hostname/);
          try {
            await vi.waitFor(() =>
              expect(subscriptions).toHaveBeenCalledWith("response", expect.any(Function)),
            );
            await page.goto(destination);
            await outcome;
          } finally {
            subscriptions.mockRestore();
          }
        };
        await response(`${allowed}/response`, true);
        await response(`${denied}/response`, false);

        await page.goto(`${allowed}/result`);
        await expect(
          getPageTextViaPlaywright({ ...target, selector: "#result" }),
        ).resolves.toMatchObject({
          text: "ALLOWED BODY",
        });
        const opened = page.waitForEvent("dialog");
        const modal = page.evaluate(() => alert("Allowed dialog"));
        const dialog = await opened;
        try {
          await expect(
            getCurrentHistoryUrlViaPlaywright({ ...target, timeoutMs: 1_000 }),
          ).resolves.toBe(`${allowed}/result`);
        } finally {
          await dialog.dismiss();
          await modal;
        }
      } finally {
        await closePlaywrightBrowserConnection({ cdpUrl });
        await context.close();
      }
    }, 30_000);
  },
);
