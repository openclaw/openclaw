import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import { launchChromium, readTargetId } from "./pw-chromium.test-support.js";
import { closePlaywrightBrowserConnection } from "./pw-session.js";
import {
  type BrowserOperatorInput,
  sendOperatorInputViaPlaywright,
} from "./pw-tools-core.interactions.operator.js";
import { navigateViaPlaywright } from "./pw-tools-core.snapshot.js";
import { withBrowserRequestScope } from "./request-scope.js";

const runChromiumProof = process.env.OPENCLAW_BROWSER_OPERATOR_INPUT_E2E === "1";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const recordKeys = `<script>window.keys=[];addEventListener("keydown",(e)=>keys.push(e.key),true)</script>`;
const pages: Record<string, string> = {
  "/a": `${recordKeys}<form action="/b"><input id="q" name="q" autofocus></form>
    <a id="blocked" href="http://localhost:PORT/c" style="display:block;width:200px;height:40px">blocked</a>
    <script>addEventListener("keydown",(e)=>{if(e.key==="n")setTimeout(()=>{location.href=document.getElementById("blocked").href},200)})</script>`,
  "/b": `${recordKeys}<input id="r" autofocus>`,
  "/c": `<p>blocked target</p>`,
  "/f": `${recordKeys}<input id="q" autofocus><iframe id="embed" src="/frame"></iframe>
    <script>addEventListener("keydown",(e)=>{const embed=document.getElementById("embed");
    if(e.key==="r")embed.src="/frame?reload="+Date.now();
    if(e.key==="d")embed.src="http://localhost:PORT/frame";})</script>`,
  "/frame": `<p>embedded frame</p>`,
};

const keys = (text: string): BrowserOperatorInput[] =>
  Array.from(text, (key) => ({ kind: "press", key }));

describe.runIf(runChromiumProof)("operator input in Chromium", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const dispose of cleanup.splice(0).toReversed()) {
      await dispose();
    }
  });

  async function openFormPage(start = "/a", headed = false) {
    const server: Server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html" });
      res.end((pages[path] ?? "").replace("PORT", String(port)));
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
    const { context, cdpUrl } = await launchChromium(tempDirs.make("openclaw-operator-input-"), {
      headless: !headed,
    });
    cleanup.push(async () => await context.close());
    cleanup.push(async () => await closePlaywrightBrowserConnection({ cdpUrl }));
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`http://127.0.0.1:${port}${start}`);
    const targetId = await readTargetId(page);
    const target = {
      cdpUrl,
      cdpPolicy: {},
      targetId,
      ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
    };
    const send = (inputs: BrowserOperatorInput[]) =>
      sendOperatorInputViaPlaywright({ ...target, inputs });
    return { page, send, target };
  }

  it("reports the working tab across input and navigation on a handed-back page", async () => {
    const { page, target } = await openFormPage();
    const targetId = "working-tab";
    const opts = { ...target, targetId };
    const view = { id: "signed-page", page, signal: new AbortController().signal };
    await withBrowserRequestScope(
      { privatePage: { cdpUrl: target.cdpUrl, targetId, view } },
      async () => {
        const input = await sendOperatorInputViaPlaywright({
          ...opts,
          inputs: [{ kind: "press", key: "Tab" }],
        });
        expect(input.targetId).toBe(targetId);
        const destination = new URL("/b", page.url()).href;
        const navigated = await navigateViaPlaywright({
          ...opts,
          targetId: input.targetId,
          url: destination,
        });
        expect(navigated).toMatchObject({ targetId, url: destination });
      },
    );
  });

  it.runIf(process.platform === "darwin")(
    "chooses the displayed option in a sandboxed frame without dispatching a queued page click",
    async () => {
      const { page, send } = await openFormPage("/a", true);
      await page.setContent(
        `<iframe sandbox="allow-scripts" srcdoc="<select><option>April</option><option>May</option></select><button onclick='this.remove()'>Continue</button>"></iframe>`,
      );
      await page.bringToFront();
      const frame = page.frameLocator("iframe");
      const select = frame.getByRole("combobox");
      const button = frame.getByRole("button");
      await select.hover();
      const field = (await select.boundingBox())!;
      const underneath = (await button.boundingBox())!;
      const { selectMenu } = await send([
        { kind: "clickCoords", x: field.x + 4, y: field.y + 4 },
        { kind: "clickCoords", x: underneath.x + 4, y: underneath.y + 4 },
      ]);
      expect(selectMenu?.options.map((option) => option.label)).toEqual(["April", "May"]);
      await send([{ kind: "selectOption", menuId: selectMenu!.id, index: 1 }]);
      expect(await select.inputValue()).toBe("May");
      expect(await select.evaluate((node) => node.matches(":open"))).toBe(false);
      expect(await button.isVisible()).toBe(true);
      await select.evaluate((node) =>
        node.addEventListener("change", () => node.setAttribute("data-changed", "true")),
      );
      const unchanged = await send([{ kind: "clickCoords", x: field.x + 4, y: field.y + 4 }]);
      await send([{ kind: "selectOption", menuId: unchanged.selectMenu!.id, index: 1 }]);
      expect(await select.getAttribute("data-changed")).toBeNull();
      const reopened = await send([{ kind: "clickCoords", x: field.x + 4, y: field.y + 4 }]);
      await select
        .locator("option")
        .first()
        .evaluate((option) => {
          option.textContent = "June";
          option.setAttribute("value", "06");
        });
      await expect(
        send([{ kind: "selectOption", menuId: reopened.selectMenu!.id, index: 0 }]),
      ).rejects.toThrow("The dropdown changed");
      expect(await select.evaluate((node) => node.matches(":open"))).toBe(false);
    },
  );

  it("withholds keys that follow a navigation from the new document", async () => {
    const { page, send } = await openFormPage();
    await page.locator("#q").focus();
    // How many keys after Enter reach the old document depends on when the request
    // event arrives; the invariant is that the new document never gets this burst's keys.
    expect(
      await send(keys("abc").concat({ kind: "press", key: "Enter" }, ...keys("def"))),
    ).toMatchObject({ navigated: true });
    await page.waitForURL(/\/b\?q=abc$/);
    expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual([]);
    expect(await page.locator("#r").inputValue()).toBe("");

    // The next burst opens a fresh session on the checked document.
    expect(await send(keys("xy"))).toMatchObject({ sent: 2 });
    expect(await page.locator("#r").inputValue()).toBe("xy");
  });

  it("keeps typing through an allowed iframe reload", async () => {
    const { page, send } = await openFormPage("/f");
    await page.locator("#q").focus();
    // No "d" or "r": those keys start the page's other iframe navigations.
    const typed = "abcefghijk".repeat(4);
    const result = await send(keys(`r${typed}`));
    expect(result.sent).toBe(typed.length + 1);
    expect(result.navigated).toBeUndefined();
    expect(await page.locator("#q").inputValue()).toBe(`r${typed}`);
    await expect
      .poll(() => page.frames().some((frame) => frame.url().includes("reload=")))
      .toBe(true);
  });

  it("stops input when an iframe navigates to a blocked address", async () => {
    const { send } = await openFormPage("/f");
    // The burst whose key started the iframe navigation reports the denial itself.
    await expect(send(keys("dz"))).rejects.toThrow(/blocked|private|not allowed/i);
  });

  it("keeps policy denial for navigation started inside a session", async () => {
    const { page, send } = await openFormPage();
    const box = (await page.locator("#blocked").boundingBox())!;
    await expect(
      send([{ kind: "clickCoords", x: box.x + 10, y: box.y + 10 }, ...keys("zz")]),
    ).rejects.toThrow(/blocked|private|not allowed/i);
    expect(new URL(page.url()).pathname).toBe("/a");
  });
});
