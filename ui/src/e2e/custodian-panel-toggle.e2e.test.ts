import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import {
  CUSTODIAN_PANEL_TOGGLE_EVENT,
  HOME_PANEL_TOGGLE_EVENT,
} from "../components/panel-toggle-contract.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  waitForControlUiRoute,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { QUICK_ACTIONS_QUESTION } from "../test-helpers/custodian-quick-actions.ts";
import { resolveRenderedColors } from "../test-helpers/rendered-colors.ts";
import { emulateDesktopSafariTouch } from "./browser-dictation-phone-proof.test-support.ts";
import { openDetailsPullRequests } from "./chat-details.test-support.ts";
import { waitForWatchedSessionKey } from "./chat-github-publication.test-support.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Ask OpenClaw panel toggle mocked Gateway E2E",
  startServerBeforeBrowser: true,
});
const MOCK_SESSION_ID = "e2e-custodian-panel";
const WORK_SESSION_KEY = "agent:main:work";
const chatMethods = ["chat.metadata", "chat.startup", "chat.history", "chat.send"];
const contextOptions = { colorScheme: "dark", ...createControlUiE2eContextOptions() } as const;

async function openHome(page: Page, scenario: ControlUiMockGatewayScenario) {
  const gateway = await installMockGateway(page, { sessionKey: WORK_SESSION_KEY, ...scenario });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
  await page.locator(".sidebar-footer-bar__home").click();
  return { gateway, panel: page.locator("openclaw-assistant-panel") };
}

const custodianScenario: ControlUiMockGatewayScenario = {
  sessionKey: WORK_SESSION_KEY,
  sessions: [{ key: WORK_SESSION_KEY, label: "Main", kind: "direct", updatedAt: Date.now() }],
  featureMethods: [...chatMethods, "openclaw.chat", "openclaw.chat.history"],
  methodResponses: {
    "sessions.list": {
      cases: [
        {
          match: { search: "Ask OpenClaw" },
          response: { count: 0, sessions: [] },
        },
      ],
    },
    "openclaw.chat": {
      sessionId: MOCK_SESSION_ID,
      reply: "Machine is healthy. Ask me anything.",
      question: QUICK_ACTIONS_QUESTION,
      action: "none",
    },
    "openclaw.chat.history": {
      turns: [{ role: "assistant", text: "Channel repaired.", at: 1_700_000_101_000 }],
    },
  },
};

suite.define(() => {
  it.each(["saved", "live"] as const)(
    "keeps PRs and %s task progress in full-page Details, not above the Home composer",
    async (progress) => {
      await suite.withPage({ ...contextOptions, reducedMotion: "reduce" }, async ({ page }) => {
        const homeKey = "agent:main:main";
        const active = progress === "live";
        const transcript =
          "I finished checking the release notes. The changes are ready for review.";
        const { gateway, panel } = await openHome(page, {
          featureMethods: [
            ...chatMethods,
            "progressCard.get",
            SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
          ],
          sessions: [
            { key: WORK_SESSION_KEY, kind: "direct", label: "Release notes", updatedAt: 2 },
            {
              key: homeKey,
              kind: "main",
              label: "Release planning",
              updatedAt: 1,
              hasActiveRun: active,
              activeRunIds: active ? ["home-release-notes"] : [],
            },
          ],
          sessionTranscripts: {
            [homeKey]: {
              messages: [
                { role: "user", content: "Could you check the release notes?" },
                { role: "assistant", content: transcript },
              ],
            },
          },
          methodResponses: {
            [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
            "progressCard.get": {
              cases: [
                {
                  match: { sessionKey: homeKey },
                  response: {
                    card: {
                      sessionKey: homeKey,
                      revision: 1,
                      updatedAt: active ? Date.now() : Date.now() - 2 * 86_400_000,
                      markdown: "Checked the release notes and opened the changes for review.",
                    },
                  },
                },
              ],
              fallback: { card: null },
            },
          },
        });
        const home = panel.locator("openclaw-home-session");
        const reply = home.getByText(transcript, { exact: true });
        const composer = home.getByRole("textbox", { name: "Chat composer", exact: true });
        await reply.waitFor();
        await composer.fill("Thanks. What should we check next?");
        await waitForWatchedSessionKey(gateway, homeKey);
        const pullRequest = {
          number: 42,
          owner: "example",
          repo: "release-notes",
          branch: "fix/release-notes",
          title: "Clarify the release notes",
          url: "https://github.com/example/release-notes/pull/42",
          state: "open",
        };
        const emitPullRequest = () =>
          gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
            sessions: {
              [homeKey]: { pullRequests: [pullRequest], rateLimited: false, status: "ready" },
            },
          });
        await emitPullRequest();
        await expect
          .poll(async () => (await gateway.getRequests("progressCard.get")).map((r) => r.params))
          .toContainEqual({ sessionKey: homeKey });
        expect(await home.locator(".chat-prs, .agent-chat__progress-float").count()).toBe(0);

        const link = panel.getByRole("link", { name: /^Open .+ chat$/ });
        expect(await link.getAttribute("href")).toBe("/chat/main");
        const agentName = await panel.locator(".assistant-panel-identity__name").textContent();
        expect(agentName).toBeTruthy();
        expect(await link.getAttribute("aria-label")).toBe(`Open ${agentName} chat`);
        expect(await panel.locator(".assistant-panel-header openclaw-mascot").count()).toBe(0);
        await link.click();
        await home.waitFor({ state: "hidden" });
        await page.getByText(transcript, { exact: true }).waitFor();
        await waitForWatchedSessionKey(gateway, homeKey);
        await emitPullRequest();
        const details = await openDetailsPullRequests(page);
        await details.getByRole("link", { name: /Clarify the release notes/ }).waitFor();
        await page.locator('[data-progress-card-placement="details"]').waitFor();
        expect(
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).inputValue(),
        ).toBe("Thanks. What should we check next?");
      });
    },
  );

  it("keeps Home available without an OpenClaw tab when openclaw.chat is not advertised", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const { gateway, panel } = await openHome(page, { featureMethods: chatMethods });
      await panel.getByRole("link", { name: /^Open .+ chat$/ }).waitFor();
      expect(await panel.getByRole("button", { name: "Ask OpenClaw", exact: true }).count()).toBe(
        0,
      );
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
    });
  });

  it("fades the Mac Home header and keeps the Ask OpenClaw titlebar solid", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await installNativeWebChrome(page);
      const { panel } = await openHome(page, custodianScenario);
      const background = (selector: string) =>
        page.locator(selector).evaluate((element) => getComputedStyle(element).backgroundColor);
      await panel.getByRole("link", { name: /^Open .+ chat$/ }).waitFor();
      const header = panel.locator(".assistant-panel-header");
      const avatar = panel.locator(".assistant-panel-identity__avatar");
      expect(
        (await avatar.boundingBox())!.y - (await header.boundingBox())!.y,
      ).toBeGreaterThanOrEqual(12);
      const backdrop = await header.evaluate((element) => {
        const fade = getComputedStyle(element, "::before");
        return {
          background: getComputedStyle(element).backgroundColor,
          tint: fade.backgroundColor,
          blur: fade.backdropFilter,
          mask: fade.maskImage,
          pointerEvents: fade.pointerEvents,
        };
      });
      expect(backdrop).toMatchObject({
        background: "rgba(0, 0, 0, 0)",
        blur: expect.stringContaining("blur("),
        mask: expect.stringContaining("linear-gradient("),
        pointerEvents: "none",
      });

      const { tint } = await page.evaluate(resolveRenderedColors, { tint: backdrop.tint });
      expect(tint!.alpha).toBeGreaterThan(0.5);
      expect(tint!.alpha).toBeLessThan(1);

      const media = await page.context().newCDPSession(page);
      await media.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
      });
      const solid = await header.evaluate((element) => {
        const fade = getComputedStyle(element, "::before");
        return { background: fade.backgroundColor, blur: fade.backdropFilter };
      });
      expect(solid).toEqual({ background: await background(".shell-nav"), blur: "none" });
      await media.send("Emulation.setEmulatedMedia", { features: [] });
      await media.detach();
      expect(
        await panel.getByRole("button", { name: "Dock assistant sidebar at bottom" }).count(),
      ).toBe(0);
      await page.evaluate(
        (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
        CUSTODIAN_PANEL_TOGGLE_EVENT,
      );
      await panel.getByText("Channel repaired.").waitFor();
      expect(
        await panel.getByRole("button", { name: "Dock assistant sidebar at bottom" }).count(),
      ).toBe(0);
      expect(await background(".assistant-panel-header")).toBe(await background(".shell-nav"));
    });
  });

  it("remembers separate Home and Ask widths and ignores old bottom requests", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 850 });
      const { panel } = await openHome(page, custodianScenario);
      const sheet = panel.locator(".assistant-panel");
      const width = async () => (await sheet.boundingBox())?.width;
      const divider = sheet.getByRole("separator", { name: "Resize assistant sidebar" });
      await expect.poll(width).toBe(400);
      await divider.press("End");
      await expect.poll(width).toBe(360);
      await divider.press("Home");
      await expect.poll(width).toBe(480);
      await page.reload();
      await expect.poll(width).toBe(480);
      await page.evaluate(
        (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
        CUSTODIAN_PANEL_TOGGLE_EVENT,
      );
      await expect.poll(width).toBe(400);
      await divider.press("End");
      await expect.poll(width).toBe(360);
      const choice = sheet.getByRole("radio", { name: /Talk to my agent.*Recommended/i });
      const lines = await choice.getByText("Talk to my agent").evaluate((label) => {
        const range = document.createRange();
        range.selectNodeContents(label);
        return range.getClientRects().length;
      });
      expect(lines).toBeLessThanOrEqual(2);
      await page.reload();
      await panel.getByText("Channel repaired.").waitFor();
      await expect.poll(width).toBe(360);
      for (const [event, expected] of [
        [HOME_PANEL_TOGGLE_EVENT, 480],
        [CUSTODIAN_PANEL_TOGGLE_EVENT, 360],
      ] as const) {
        await page.evaluate(
          (name) =>
            window.dispatchEvent(new CustomEvent(name, { detail: { open: true, dock: "bottom" } })),
          event,
        );
        await expect.poll(width).toBe(expected);
        expect(await sheet.getAttribute("class")).toContain("assistant-panel--right");
      }
      await page.setViewportSize({ width: 820, height: 1090 });
      await sheet.getByRole("button", { name: "Home", exact: true }).click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
      expect(await sheet.isVisible()).toBe(false);
      await page.reload();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
      const home = page.locator("openclaw-chat-page .chat-pane-cache__pane--active");
      await home.getByRole("textbox", { name: "Chat composer" }).waitFor();
      await expect.poll(async () => (await home.boundingBox())?.width).toBe(820);
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
      await page.setViewportSize({ width: 1280, height: 850 });
      await expect.poll(width).toBe(360);
      await panel.getByText("Channel repaired.").waitFor();

      await page.setViewportSize({ width: 820, height: 1090 });
      await evaluateControlUiContext(page, (context) =>
        context.assistantDock.openSession(
          { sessionKey: "agent:main:card", agentId: "main", label: "Card chat" },
          {},
        ),
      );
      const card = sheet.getByRole("button", { name: "Card chat" });
      await card.waitFor();
      await sheet.getByRole("button", { name: "Home", exact: true }).click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
      expect(await sheet.isVisible()).toBe(false);
      await page.goBack();
      await card.waitFor();
    });
  });

  it("keeps one iPad conversation through rotation and returns to the active split with one tap", async () => {
    const viewport = { width: 1376, height: 1032 };
    await suite.withPage({ ...contextOptions, viewport, hasTouch: true }, async ({ page }) => {
      await emulateDesktopSafariTouch(page);
      await page.addInitScript(() => {
        localStorage.setItem("openclaw.custodian.panel.v1", JSON.stringify({ open: true }));
        localStorage.setItem(
          `openclaw.assistant.panel.target.v1:ws://${location.host}`,
          JSON.stringify({ destination: "home" }),
        );
      });
      const card = { key: "agent:main:card", label: "Card", kind: "direct", updatedAt: 1 };
      const sessions = [...(custodianScenario.sessions ?? []), card];
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions, 0),
      });
      await installMockGateway(page, {
        ...custodianScenario,
        sessions,
        historyMessages: Array.from({ length: 30 }, (_, index) => ({
          role: index % 2 ? "assistant" : "user",
          content: `Schedule update ${index + 1}`,
        })),
        featureMethods: [...(custodianScenario.featureMethods ?? []), "sessions.create"],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
      const draft = page.locator("main .agent-chat__composer-combobox textarea:visible");
      await expect.poll(() => draft.count()).toBe(1);
      await selectChatLayoutAction(page, "Side panel");
      const panels = page.locator(".chat-mobile-host:visible");
      const top = await panels.evaluate((node) => node.getBoundingClientRect().top);
      expect(top).toBeGreaterThan((await draft.boundingBox())!.y);
      await selectChatLayoutAction(page, "Minimize side panel");
      await draft.fill("Keep the original schedule");
      const latest = page.getByRole("button", { name: "Scroll to latest" });
      await page.locator("main .chat-thread:visible").hover();
      await page.mouse.wheel(0, -600);
      await latest.waitFor();
      await evaluateControlUiContext(
        page,
        (context, sessionKey) =>
          context.assistantDock.openSession({ sessionKey, agentId: "main", label: "Card" }, {}),
        card.key,
      );
      const sheet = page.locator(".assistant-panel");
      await sheet.getByRole("button", { name: "Card", exact: true }).waitFor();
      expect((await sheet.boundingBox())?.width).toBe(viewport.width);
      expect(await latest.count()).toBe(0);
      expect(await sheet.evaluate((node) => node.contains(document.activeElement))).toBe(true);
      await sheet.getByRole("button", { name: "Ask OpenClaw", exact: true }).click();
      await sheet.getByText("Channel repaired.").waitFor();
      await page.setViewportSize({ width: 820, height: 1180 });
      await expect.poll(async () => (await sheet.boundingBox())?.width).toBe(820);
      expect(await sheet.getByText("Channel repaired.").isVisible()).toBe(true);
      expect(await draft.count()).toBe(0);
      const close = sheet.getByRole("button", { name: "Close assistant sidebar" });
      await close.press("Enter");
      await draft.waitFor();
      expect(await draft.evaluate((node) => node === document.activeElement)).toBe(true);
      const drawer = navigationDrawerToggle(page);
      await drawer.press("Enter");
      await page.getByRole("button", { name: "Talk to your Home agent" }).press("Enter");
      await sheet.getByRole("link", { name: /^Open .+ chat$/ }).waitFor();
      const homeInput = sheet.locator("openclaw-home-session textarea:visible").first();
      await homeInput.fill("Can we meet at the east gate?");
      await page.evaluate(() => {
        Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 820 });
        window.visualViewport!.dispatchEvent(new Event("resize"));
      });
      const send = sheet.locator(".chat-send-btn--send:visible");
      await expect
        .poll(() => send.evaluate((button) => button.getBoundingClientRect().bottom))
        .toBeLessThanOrEqual(820);
      await page.evaluate(() => {
        Reflect.deleteProperty(window.visualViewport!, "height");
        window.visualViewport!.dispatchEvent(new Event("resize"));
      });
      await close.tap();
      expect(await drawer.evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await draft.inputValue()).toBe("Keep the original schedule");
      const skip = page.getByRole("link", { name: "Skip to main content" });
      expect(await skip.count()).toBe(1);
      const message = page.locator(".new-session-page__message:focus");
      for (let visit = 0; visit < 2; visit += 1) {
        await page.evaluate(
          (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
          CUSTODIAN_PANEL_TOGGLE_EVENT,
        );
        await sheet.getByText("Channel repaired.").waitFor();
        expect(await skip.count()).toBe(0);
        await page.keyboard.press("Meta+Shift+O");
        await message.waitFor();
      }
      await page.keyboard.type("hello there");
      expect(await message.inputValue()).toBe("hello there");
    });
  });

  it("keeps tablet chats full width and restores the desktop sidebar and phone sheets", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const { panel } = await openHome(page, custodianScenario);
      const sheet = panel.locator(".assistant-panel");
      await sheet.waitFor();
      await page.setViewportSize({ width: 820, height: 1090 });
      const chat = page.locator("openclaw-chat-page .chat-pane-cache__pane--active");
      await expect.poll(async () => (await chat.boundingBox())?.width).toBe(820);
      await page.reload();
      await chat.getByRole("textbox", { name: "Chat composer" }).waitFor();
      expect(await sheet.isVisible()).toBe(false);
      const expand = chat.getByRole("button", { name: "Expand sidebar" });
      await expand.click();
      await page.getByRole("button", { name: "Talk to your Home agent" }).click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
      await expand.click();
      await page
        .locator(`.sidebar-recent-session[data-session-key="${WORK_SESSION_KEY}"] a`)
        .click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
      await expect.poll(async () => (await chat.boundingBox())?.width).toBe(820);
      await page.setViewportSize({ width: 1280, height: 850 });
      await expect.poll(async () => (await sheet.boundingBox())?.width).toBe(400);
      await page.setViewportSize({ width: 560, height: 844 });
      await expect.poll(async () => (await sheet.boundingBox())?.width).toBe(560);
      await expect
        .poll(() => page.locator("main.content").evaluate((el) => getComputedStyle(el).marginRight))
        .toBe("0px");
      await page.setViewportSize({ width: 390, height: 844 });
      expect((await sheet.boundingBox())?.width).toBe(390);
      expect(await panel.getByRole("button", { name: "Collapse assistant sidebar" }).count()).toBe(
        0,
      );
      await page.evaluate(
        (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
        CUSTODIAN_PANEL_TOGGLE_EVENT,
      );
      await panel.getByText("Channel repaired.").waitFor();
      expect(
        await panel.getByRole("button", { name: /(?:Collapse|Expand) assistant sidebar/ }).count(),
      ).toBe(0);
      expect(await sheet.getByRole("separator", { name: "Resize assistant sidebar" }).count()).toBe(
        0,
      );
      expect((await sheet.boundingBox())?.width).toBe(390);
      await page.setViewportSize({ width: 1280, height: 850 });
      await expect.poll(async () => (await sheet.boundingBox())?.width).toBe(400);
    });
  });

  it("collapses the mobile nav drawer when the rail opens the home dock from a non-chat route", async () => {
    await suite.withPage(
      { ...contextOptions, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await installMockGateway(page, { sessionKey: WORK_SESSION_KEY, ...custodianScenario });
        await page.goto(suite.server.baseUrl + "sessions");
        const shell = page.locator(".shell");
        const drawerOpen = () =>
          shell.evaluate((element) => element.classList.contains("shell--nav-drawer-open"));
        await navigationDrawerToggle(page).click();
        await expect.poll(drawerOpen).toBe(true);
        await page.locator(".sidebar-footer-bar__home").click();
        await expect.poll(drawerOpen).toBe(false);
        const panel = page.locator("openclaw-assistant-panel");
        await panel.locator(".assistant-panel").waitFor();
        expect(await panel.evaluate((element) => element.inert)).toBe(false);
      },
    );
  });

  it("keeps system setup out of Home while allowing access through Settings and the palette", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const { panel } = await openHome(page, custodianScenario);
      await panel.getByRole("link", { name: /^Open .+ chat$/ }).waitFor();
      expect(await panel.getByRole("button", { name: "Ask OpenClaw", exact: true }).count()).toBe(
        0,
      );
      await page.goto(suite.server.baseUrl + "settings/appearance");
      await page.locator(".settings-sidebar").getByRole("link", { name: "Ask OpenClaw" }).click();
      await page.getByText("Channel repaired.").waitFor();
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));

      await page.locator(".sidebar-brand__search").click();
      await page
        .locator("openclaw-command-palette")
        .getByPlaceholder("Search…")
        .fill("Ask OpenClaw");
      const paletteItem = page.getByRole("option", { name: "Ask OpenClaw", exact: true });
      await paletteItem.click();
      await panel.getByText("Channel repaired.").waitFor();
    });
  });
});
