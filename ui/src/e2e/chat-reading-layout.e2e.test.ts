import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat reading layout" });
const sessionKey = "agent:main:main";
const prose = "Readers keep their place while they compare each rollout checkpoint. ".repeat(12);
const history = Array.from({ length: 12 }, (_, index) => ({
  role: index % 2 ? "assistant" : "user",
  content: `${prose}\n\n${prose}`,
  timestamp: index + 1,
}));

async function openScrolledUp(page: Page, kind: "direct" | "group") {
  await installMockGateway(page, {
    sessionKey,
    sessions: [{ key: sessionKey, label: "Main", kind, updatedAt: 1 }],
    historyMessages: history,
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  await page.locator(".chat-group.assistant .chat-text").first().waitFor();
  await waitForChatScrollIdle(page);
  await page.locator(".chat-thread").evaluate((thread) => {
    thread.scrollTop = (thread.scrollHeight - thread.clientHeight) / 2;
  });
  await page.locator('.chat-scroll-to-bottom[data-visible="true"]').waitFor();
  await waitForChatScrollIdle(page);
  await waitForLayoutSettled(page, ".chat-scroll-to-bottom, .agent-chat__input");
}

suite.define(() => {
  it.each([
    [320, true],
    [390, true],
    [1440, false],
  ])("keeps the latest button off the prose at %i px", async (width, touch) => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width, height: 844 },
        isMobile: touch,
        hasTouch: touch,
      },
      async ({ page }) => {
        await openScrolledUp(page, "direct");
        const latest = page.locator(".chat-scroll-to-bottom");
        const box = (await latest.boundingBox())!;
        const thread = (await page.locator(".chat-thread").boundingBox())!;
        expect(thread.y + thread.height, "transcript ends above the button").toBeLessThanOrEqual(
          box.y,
        );
        const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        if (touch) {
          const hits = await page.evaluate(
            ({ x, y }) =>
              [
                [x - 21, y],
                [x + 21, y],
                [x, y - 21],
                [x, y + 21],
              ].every(([left, top]) =>
                document.elementFromPoint(left!, top!)?.closest(".chat-scroll-to-bottom"),
              ),
            center,
          );
          expect(hits, "44px touch target").toBe(true);
        }
        await latest.evaluate((button) => {
          button.style.opacity = "0";
        });
        const column = (await page
          .locator(".chat-group.assistant .chat-text")
          .last()
          .boundingBox())!;
        const behind = await page.screenshot({
          animations: "disabled",
          clip: { x: column.x, y: box.y, width: column.width, height: box.height },
        });
        const colors = await page.evaluate(
          async (source) => {
            const image = new Image();
            image.src = source;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext("2d")!;
            context.drawImage(image, 0, 0);
            return new Set(
              new Uint32Array(context.getImageData(0, 0, image.width, image.height).data.buffer),
            ).size;
          },
          `data:image/png;base64,${behind.toString("base64")}`,
        );
        expect(colors, "only page background behind the button").toBeLessThanOrEqual(2);
      },
    );
  });

  it.each([
    ["direct", 1024],
    ["direct", 1440],
    ["group", 1024],
    ["group", 1440],
  ] as const)("aligns the composer with the %s reading column at %i px", async (kind, width) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
      async ({ page }) => {
        await openScrolledUp(page, kind);
        const column = (await page
          .locator(".chat-group.assistant .chat-group-messages")
          .last()
          .boundingBox())!;
        const composer = (await page.locator(".agent-chat__input").boundingBox())!;
        expect(Math.abs(composer.x - column.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(composer.width - column.width)).toBeLessThanOrEqual(2);
      },
    );
  });

  it.each(["direct", "group"] as const)(
    "aligns the %s composer with a saved message width",
    async (kind) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
        async ({ page }) => {
          await page.addInitScript(
            (key) => localStorage.setItem(key, JSON.stringify({ chatMessageMaxWidth: "40rem" })),
            controlUiBundledSettingsStorageKey(suite.server.baseUrl),
          );
          await openScrolledUp(page, kind);
          const column = (await page
            .locator(".chat-group.assistant .chat-group-messages")
            .last()
            .boundingBox())!;
          const composer = (await page.locator(".agent-chat__input").boundingBox())!;
          expect(Math.abs(composer.x - column.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(composer.width - column.width)).toBeLessThanOrEqual(2);
        },
      );
    },
  );

  it.each(["direct", "group"] as const)(
    "keeps the %s composer usable with a min-content message width",
    async (kind) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
        async ({ page }) => {
          await page.addInitScript(
            (key) =>
              localStorage.setItem(key, JSON.stringify({ chatMessageMaxWidth: "min-content" })),
            controlUiBundledSettingsStorageKey(suite.server.baseUrl),
          );
          await installMockGateway(page, {
            sessionKey,
            sessions: [{ key: sessionKey, label: "Main", kind, updatedAt: 1 }],
            historyMessages: history,
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          await page
            .locator(".chat-group.assistant .chat-text")
            .first()
            .waitFor({ state: "attached" });
          await waitForLayoutSettled(page, ".chat-thread-inner, .agent-chat__composer-shell");
          const composer = (await page.locator(".agent-chat__composer-shell").boundingBox())?.width;
          expect(composer).toBeGreaterThan(768);
        },
      );
    },
  );

  it.each([
    ["direct", "640px"],
    ["group", "640px"],
    ["group", "120px"],
  ] as const)("resizes a %s chat saved at %s in the saved width's units", async (kind, saved) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const key = controlUiBundledSettingsStorageKey(suite.server.baseUrl);
        await page.addInitScript(
          ([storageKey, width]) =>
            localStorage.setItem(storageKey!, JSON.stringify({ chatMessageMaxWidth: width })),
          [key, saved],
        );
        await openScrolledUp(page, kind);
        const stored = () =>
          page.evaluate(
            (storageKey) =>
              Number.parseFloat(
                JSON.parse(localStorage.getItem(storageKey) ?? "{}").chatMessageMaxWidth,
              ),
            key,
          );
        const composerWidth = async () =>
          (await page.locator(".agent-chat__composer-shell").boundingBox())!.width;
        const edge = page.locator(".agent-chat__composer-width-edge");
        const start = Number.parseFloat(saved);
        await page.locator(".agent-chat__composer-shell").hover();
        await edge.waitFor();
        expect(await composerWidth()).toBeGreaterThanOrEqual(120);

        await edge.press("ArrowLeft");
        await expect.poll(stored).toBe(start + 20);
        await edge.press("ArrowRight");
        await expect.poll(stored).toBe(start);

        await waitForLayoutSettled(page, ".agent-chat__composer-width-edge");
        const before = await composerWidth();
        const box = (await edge.boundingBox())!;
        const y = box.y + box.height / 2;
        await page.mouse.move(box.x + box.width / 2, y);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 - 100, y, { steps: 5 });
        await page.mouse.up();
        await expect.poll(stored).toBe(start + 200);
        expect(await composerWidth()).toBeGreaterThanOrEqual(before);
      },
    );
  });

  it.each([320, 390])("pans an SVG diagram at a legible size at %i px", async (width) => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
      async ({ page }) => {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="220"><text x="24" y="34" font-size="12">Canary 0.4%</text></svg>';
        await installMockGateway(page, {
          sessionKey,
          historyMessages: [
            {
              role: "assistant",
              content: `![Rollback rate](data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")})`,
              timestamp: 1,
            },
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const diagram = page.locator(".chat-thread .markdown-inline-image--diagram");
        await diagram.waitFor();
        await expect
          .poll(async () => (await diagram.boundingBox())?.width)
          .toBeGreaterThanOrEqual(640);
        const viewport = page.locator(".chat-thread .markdown-diagram-viewport");
        const scroll = () =>
          viewport.evaluate((element) => ({
            client: element.clientWidth,
            left: element.scrollLeft,
            page: document.documentElement.scrollWidth,
          }));
        expect((await scroll()).client).toBeGreaterThan(width - 100);
        expect((await scroll()).page).toBeLessThanOrEqual(width);

        expect(await viewport.locator("button").count()).toBe(0);
        await expect.poll(() => viewport.getAttribute("tabindex")).toBe("0");
        await viewport.focus();
        await page.keyboard.press("ArrowRight");
        await expect.poll(async () => (await scroll()).left).toBeGreaterThan(0);
        expect(await viewport.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe(
          "solid",
        );
      },
    );
  });

  it("aligns the composer with the group reading column in a short desktop window", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 480 } },
      async ({ page }) => {
        await openScrolledUp(page, "group");
        const column = (await page
          .locator(".chat-group.assistant .chat-group-messages")
          .last()
          .boundingBox())!;
        const composer = (await page.locator(".agent-chat__input").boundingBox())!;
        expect(Math.abs(composer.x - column.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(composer.width - column.width)).toBeLessThanOrEqual(2);
      },
    );
  });

  it.each([
    [undefined, 1440],
    ["120px", 1440],
    ["100%", 1000],
    ["80%", 1000],
  ] as const)(
    "keeps the group composer width as history arrives with a saved width of %s at %i px",
    async (saved, viewportWidth) => {
      await suite.withPage(
        {
          ...createControlUiE2eContextOptions(),
          viewport: { width: viewportWidth, height: 900 },
        },
        async ({ page }) => {
          if (saved) {
            await page.addInitScript(
              ([key, width]) =>
                localStorage.setItem(key!, JSON.stringify({ chatMessageMaxWidth: width })),
              [controlUiBundledSettingsStorageKey(suite.server.baseUrl), saved],
            );
          }
          const gateway = await installMockGateway(page, {
            sessionKey,
            sessions: [{ key: sessionKey, label: "Main", kind: "group", updatedAt: 1 }],
            historyMessages: history,
            deferredMethods: ["chat.startup"],
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          const composer = async () => {
            await waitForLayoutSettled(page, ".agent-chat__composer-shell");
            return (await page.locator(".agent-chat__composer-shell").boundingBox())!.width;
          };
          await page.locator(".chat-footer[data-avatar-gutter] .agent-chat__input").waitFor();
          const before = await composer();
          expect(await page.locator(".chat-thread .chat-text").count()).toBe(0);
          await gateway.resolveDeferred("chat.startup");
          await page.locator(".chat-group.assistant .chat-text").first().waitFor({
            state: "attached",
          });
          expect(Math.abs((await composer()) - before)).toBeLessThanOrEqual(2);
        },
      );
    },
  );

  it("gives a linked diagram a scroll stop only while it overflows", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="220"><text x="24" y="34" font-size="12">Canary 0.4%</text></svg>';
        await installMockGateway(page, {
          sessionKey,
          historyMessages: [
            {
              role: "assistant",
              content: `[![Rollback rate](data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")})](https://example.com/chart)`,
              timestamp: 1,
            },
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.locator(".chat-thread .markdown-inline-image--diagram").waitFor();
        const viewport = page.locator(".chat-thread .markdown-diagram-viewport");
        const tabStop = () => viewport.getAttribute("tabindex");
        await waitForLayoutSettled(page, ".chat-thread .markdown-diagram-viewport");
        expect(await tabStop()).toBeNull();

        await page.setViewportSize({ width: 390, height: 844 });
        await expect.poll(tabStop).toBe("0");
        expect(await viewport.getAttribute("role")).toBe("group");
        expect(await viewport.getAttribute("aria-label")).toBe("Rollback rate");
        await viewport.focus();
        await page.keyboard.press("ArrowRight");
        await expect
          .poll(() => viewport.evaluate((element) => element.scrollLeft))
          .toBeGreaterThan(0);

        await page.setViewportSize({ width: 1440, height: 900 });
        await expect.poll(tabStop).toBeNull();
      },
    );
  });

  it.each(["direct", "group"] as const)(
    "sizes the %s composer to the reading column before and after search hides it",
    async (kind) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
        async ({ page }) => {
          await openScrolledUp(page, kind);
          await page.setViewportSize({ width: 1000, height: 900 });
          await waitForLayoutSettled(page, ".agent-chat__input");
          const input = page.locator(".agent-chat__input");
          const width = async () => (await input.boundingBox())!.width;
          const measured = await width();
          await page.locator(".chat-main__conversation").evaluate((element) => {
            element.style.removeProperty("--chat-footer-column-width");
            element
              .closest(".chat")!
              .getElementsByClassName("chat-footer")[0]!
              .setAttribute("style", "");
          });
          expect(Math.abs((await width()) - measured)).toBeLessThanOrEqual(8);

          await page.evaluate(
            (key) => localStorage.setItem(key, JSON.stringify({ chatMessageMaxWidth: "80%" })),
            controlUiBundledSettingsStorageKey(suite.server.baseUrl),
          );
          await openScrolledUp(page, kind);
          await page.setViewportSize({ width: 1440, height: 900 });
          await waitForLayoutSettled(page, ".agent-chat__input");
          await page.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
          await page.getByRole("textbox", { name: "Search loaded messages" }).fill("zzzz-no-match");
          await expect.poll(() => page.locator(".chat-group").count()).toBe(0);
          const wide = await width();
          await page.setViewportSize({ width: 1200, height: 900 });
          await expect.poll(width).toBeLessThan(wide - 100);
        },
      );
    },
  );

  it("keeps a linked file diagram's scroll stop separate from opening the file", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="220"><text x="24" y="34" font-size="12">Canary 0.4%</text></svg>';
        await installMockGateway(page, {
          sessionKey,
          historyMessages: [
            {
              role: "assistant",
              content: `[![Rollback rate](data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")})](src/chart.ts)`,
              timestamp: 1,
            },
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const viewport = page.locator(".chat-thread .markdown-diagram-viewport");
        const link = page.locator(".chat-thread a[data-file-path]");
        const opened = page.locator(".sidebar-region--side-visible");
        await expect.poll(() => viewport.getAttribute("tabindex")).toBe("0");
        await viewport.focus();
        await page.keyboard.press("Space");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
        expect(await opened.count()).toBe(0);
        await link.focus();
        await page.keyboard.press("Enter");
        await opened.waitFor();
      },
    );
  });

  it("leaves a chosen message width in charge of the prose measure", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        await page.addInitScript(
          (key) => localStorage.setItem(key, JSON.stringify({ chatMessageMaxWidth: "60rem" })),
          controlUiBundledSettingsStorageKey(suite.server.baseUrl),
        );
        await openScrolledUp(page, "direct");
        const paragraph = (await page
          .locator(".chat-group.assistant .chat-text p")
          .last()
          .boundingBox())!;
        expect(paragraph.width).toBeGreaterThan(800);
      },
    );
  });
});
