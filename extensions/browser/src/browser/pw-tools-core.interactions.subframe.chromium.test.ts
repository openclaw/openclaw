import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import { launchChromium, readTargetId } from "./pw-chromium.test-support.js";
import { closePlaywrightBrowserConnection } from "./pw-session.js";
import { clickViaPlaywright, evaluateViaPlaywright } from "./pw-tools-core.interactions.actions.js";

const runChromiumProof = process.env.OPENCLAW_BROWSER_OPERATOR_INPUT_E2E === "1";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const pages: Record<string, string> = {
  "/a": `<title>fixture</title><button id="embed" onclick="document.body.append(Object.assign(document.createElement('iframe'),{src:'http://localhost:PORT/frame'}))">embed</button>`,
  "/frame": "<p>embedded frame</p>",
};

describe.runIf(runChromiumProof)("ordinary actions with a denied iframe (real Chromium)", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const dispose of cleanup.splice(0).toReversed()) {
      await dispose();
    }
  });

  async function openPage() {
    const server: Server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html" });
      res.end((pages[path] ?? "").replaceAll("PORT", String(port)));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    cleanup.push(
      () =>
        new Promise((resolve) => {
          server.close(() => resolve());
        }),
    );
    const { context, cdpUrl } = await launchChromium(tempDirs.make("openclaw-subframe-"), {
      headless: true,
    });
    cleanup.push(async () => await context.close());
    cleanup.push(async () => await closePlaywrightBrowserConnection({ cdpUrl }));
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`http://127.0.0.1:${port}/a`);
    const targetId = await readTargetId(page);
    return {
      page,
      port,
      options: {
        cdpUrl,
        cdpPolicy: {},
        targetId,
        ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
      },
    };
  }

  it("returns the evaluate result while a denied iframe request is cancelled", async () => {
    const { page, port, options } = await openPage();
    const result = await evaluateViaPlaywright({
      ...options,
      fn: `async () => {
        const frame = document.createElement("iframe");
        frame.src = "http://localhost:${port}/frame";
        document.body.append(frame);
        await new Promise((resolve) => setTimeout(resolve, 500));
        return document.title;
      }`,
    });
    expect(result).toBe("fixture");
    expect(page.frames().some((frame) => frame.url().includes("localhost"))).toBe(false);
  });

  it("completes a click that embeds a denied iframe", async () => {
    const { page, options } = await openPage();
    await clickViaPlaywright({ ...options, selector: "#embed" });
    await page.waitForTimeout(500);
    expect(await page.locator("iframe").count()).toBe(1);
  });

  it("still rejects a denied top-level navigation", async () => {
    const { port, options } = await openPage();
    await expect(
      evaluateViaPlaywright({
        ...options,
        fn: `async () => {
          location.href = "http://localhost:${port}/frame";
          await new Promise((resolve) => setTimeout(resolve, 500));
        }`,
      }),
    ).rejects.toThrow(/blocked|private|not allowed/i);
  });
});
