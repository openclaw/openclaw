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
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
  waitForControlUiRoute,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { resolveRenderedColors } from "../test-helpers/rendered-colors.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { openDetailsPullRequests } from "./chat-details.test-support.ts";
import { requireRecord, requireString } from "./chat-flow.test-support.ts";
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
const CARD_SESSION_KEY = "agent:main:card";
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
      action: "none",
    },
    "openclaw.chat.history": {
      turns: [
        { role: "user", text: "Check the channel", at: 1_700_000_100_000 },
        { role: "assistant", text: "Channel repaired.", at: 1_700_000_101_000 },
      ],
    },
  },
};

const tablet = { ...contextOptions, viewport: { width: 820, height: 1090 } };
const tabletScenario = {
  ...custodianScenario,
  sessions: [
    ...(custodianScenario.sessions ?? []),
    { key: CARD_SESSION_KEY, label: "Card", kind: "direct", updatedAt: Date.now() },
  ],
};

function openCard(page: Page, context?: { page: string }) {
  return evaluateControlUiContext(
    page,
    (app, params) => app.assistantDock.openSession(params, {}),
    { sessionKey: CARD_SESSION_KEY, agentId: "main", label: "Card", ...(context && { context }) },
  );
}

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
      await expect.poll(width).toBeUndefined();
      await page.setViewportSize({ width: 820, height: 560 });
      await expect.poll(width).toBe(360);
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

      await page.setViewportSize({ width: 820, height: 560 });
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
      await page.setViewportSize(tablet.viewport);
      await page.goBack();
      await card.waitFor();
    });
  });

  it.each(["Ask OpenClaw", "plugin"])(
    "opens %s full width on a tablet and keeps both drafts through Back",
    async (target) => {
      await suite.withPage(tablet, async ({ page }) => {
        const gateway = await installMockGateway(page, tabletScenario);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
        const draft = page.locator(".agent-chat__composer-combobox textarea:visible");
        await draft.fill("Keep the original schedule");
        if (target === "plugin") {
          await openCard(page, { page: "board" });
          await page.locator(".chat-attachment-thumb:visible", { hasText: "Card" }).waitFor();
        } else {
          await page.evaluate(
            (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
            CUSTODIAN_PANEL_TOGGLE_EVENT,
          );
        }
        const other =
          target === "plugin" ? draft : page.locator(".custodian-surface textarea:visible");
        await other.fill("Check the time");
        expect(await page.locator(".assistant-panel").isVisible()).toBe(false);
        await page.goBack();
        await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
        await expect.poll(() => draft.inputValue()).toBe("Keep the original schedule");
        await page.goForward();
        await expect.poll(() => other.inputValue()).toBe("Check the time");
        if (target === "Ask OpenClaw") {
          await page.locator(".custodian-surface .chat-send-btn").click();
          const turn = await gateway.waitForRequest("openclaw.chat", {
            match: { message: "Check the time" },
          });
          expect(turn.params).toMatchObject({ context: { page: "chat" } });
        } else {
          expect(
            await evaluateControlUiContext(page, (app) => app.assistantDock.openSessionKey),
          ).toBe(CARD_SESSION_KEY);
          await evaluateControlUiContext(page, (app) => app.assistantDock.close());
          await expect.poll(() => draft.inputValue()).toBe("Keep the original schedule");
        }
      });
    },
  );

  it("returns to the draft after renaming a full-page plugin conversation", async () => {
    await suite.withPage(tablet, async ({ page }) => {
      const sessionKey = "agent:main:12345678-1234-4123-8234-123456789abc";
      const gateway = await installMockGateway(page, {
        sessionKey: WORK_SESSION_KEY,
        sessions: [
          createControlUiSessionRow(WORK_SESSION_KEY, "Work", 1),
          createControlUiSessionRow(sessionKey, "Card", 2),
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
      const draft = page.getByRole("textbox", { name: "Chat composer", exact: true });
      await draft.fill("Keep the schedule");
      await evaluateControlUiContext(
        page,
        (app, key) =>
          app.assistantDock.openSession({ sessionKey: key, agentId: "main", label: "Card" }, {}),
        sessionKey,
      );
      await expect
        .poll(() => evaluateControlUiContext(page, (app) => app.assistantDock.openSessionKey))
        .toBe(sessionKey);
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        reason: "title",
        session: createControlUiSessionRow(sessionKey, "New title", Date.now()),
      });
      await expect.poll(() => page.url()).toContain("/chat/main/new-title-12345678");
      await evaluateControlUiContext(page, (app) => app.assistantDock.close());
      await expect.poll(() => draft.inputValue()).toBe("Keep the schedule");
    });
  });

  it("attaches a tablet plugin card to the requested agent in global scope", async () => {
    await suite.withPage(tablet, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: "global",
        sessionScope: "global",
        methodResponses: {
          "agents.list": agentRoster({ main: "Main", research: "Research" }, "main", "global"),
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "global"));
      const draft = page.getByRole("textbox", { name: "Chat composer", exact: true });
      await draft.fill("Keep in Main");
      await evaluateControlUiContext(page, (app) => {
        app.assistantDock.openSession(
          {
            sessionKey: "global",
            agentId: "research",
            label: "Roster",
            context: { page: "board" },
          },
          {},
        );
      });
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/research" });
      await expect
        .poll(() => page.getByRole("button", { name: "Remove Roster", exact: true }).isVisible())
        .toBe(true);
      expect(await evaluateControlUiContext(page, (app) => app.assistantDock.openSessionKey)).toBe(
        "global",
      );
      await evaluateControlUiContext(page, (app) => {
        const latest = {};
        app.assistantDock.openSession(
          { sessionKey: "agent:research:main", agentId: "research", label: "Roster" },
          latest,
        );
        app.assistantDock.close(latest);
      });
      await expect.poll(() => draft.inputValue()).toBe("Keep in Main");
    });
  });

  it("leaves the other split selected when a tablet plugin closes", async () => {
    await suite.withPage(tablet, async ({ page }) => {
      const other = "agent:main:plans";
      const sessions = [
        { key: WORK_SESSION_KEY, derivedTitle: "Schedule", kind: "direct", updatedAt: 1 },
        createControlUiSessionRow(other, "Plans", 2),
      ];
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions, 0),
      });
      const gateway = await installMockGateway(page, {
        ...tabletScenario,
        sessions: [...sessions, createControlUiSessionRow(CARD_SESSION_KEY, "Card", 3)],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
      const input = page.getByRole("textbox", { name: "Chat composer", exact: true });
      await input.waitFor();
      await openCard(page);
      await page.getByRole("button", { name: "Remove Schedule", exact: true }).waitFor();
      await page.setViewportSize({ width: 1440, height: 960 });
      await input.last().fill("Keep the plans");
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/plans" });
      await evaluateControlUiContext(page, (app) => app.assistantDock.close());
      await page.setViewportSize(tablet.viewport);
      await expect.poll(() => input.inputValue()).toBe("Keep the plans");
      await input.press("Enter");
      expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
        sessionKey: other,
      });
    });
  });

  it("keeps the source chat on repeated tablet plugin sends until removed", async () => {
    await suite.withPage(tablet, async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
      });
      const secondKey = "agent:main:plans";
      const gateway = await installMockGateway(page, {
        ...tabletScenario,
        sessions: [...tabletScenario.sessions, { key: secondKey, label: "Plans", kind: "direct" }],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, WORK_SESSION_KEY));
      const draft = page.getByRole("textbox", { name: "Chat composer", exact: true });
      await draft.waitFor();
      await openCard(page);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/card" });
      const send = async (message: string) => {
        const after = (await gateway.getRequests("chat.send")).length;
        await draft.fill(message);
        await draft.press("Enter");
        const params = requireRecord((await gateway.waitForRequest("chat.send", { after })).params);
        await gateway.emitChatFinal({
          sessionKey: CARD_SESSION_KEY,
          runId: requireString(params.idempotencyKey, "run ID"),
          text: "Done",
        });
        return params;
      };
      const source = { page: "chat", sessionKey: WORK_SESSION_KEY };
      expect(await send("Check the schedule")).toMatchObject({ workContext: source });
      await evaluateControlUiContext(page, (app) => app.assistantDock.close());
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
      await navigateToControlUiSession(page, CARD_SESSION_KEY);
      expect(await send("Check independently")).not.toHaveProperty("workContext");
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
      await openCard(page);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/card" });
      await openCard(page);
      expect(await send("Check the date too")).toMatchObject({ workContext: source });
      await page.setViewportSize({ width: 820, height: 560 });
      await openCard(page, { page: "board" });
      await page.getByRole("button", { name: "Remove Card", exact: true }).waitFor();
      const card = await send("Use the card");
      expect(card.workContext).toMatchObject({ page: "board" });
      expect(card.workContext).not.toHaveProperty("sessionKey");
      await evaluateControlUiContext(page, (app) => app.assistantDock.close());
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
      await page.setViewportSize(tablet.viewport);
      await navigateToControlUiSession(page, secondKey);
      await openCard(page);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/card" });
      expect(await send("Review the plans")).toMatchObject({
        workContext: { sessionKey: secondKey },
      });
      await page.getByRole("button", { name: "Remove Plans", exact: true }).click();
      await openCard(page);
      expect(await send("Start fresh")).not.toHaveProperty("workContext");
      await openCard(page, { page: "board" });
      await page.getByRole("button", { name: "Remove Card", exact: true }).waitFor();
      const key = () => evaluateControlUiContext(page, (app) => app.assistantDock.openSessionKey);
      expect(await key()).toBe(CARD_SESSION_KEY);
      await evaluateControlUiContext(
        page,
        (app, sessionKey) => {
          const latest = {};
          app.assistantDock.openSession({ sessionKey, agentId: "main", label: "Card" }, latest);
          app.assistantDock.close(latest);
        },
        CARD_SESSION_KEY,
      );
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/plans" });
      expect(await key()).toBeNull();

      await evaluateControlUiContext(
        page,
        (app, sessionKey) =>
          new Promise<void>((resolve) => {
            const stop = app.router.subscribe(({ location }) => {
              if (location.pathname === "/chat/main/card") {
                stop();
                queueMicrotask(() => {
                  app.assistantDock.close();
                  resolve();
                });
              }
            });
            app.assistantDock.openSession({ sessionKey, agentId: "main", label: "Card" }, {});
          }),
        CARD_SESSION_KEY,
      );
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/plans" });
      expect(await key()).toBeNull();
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
      await page.evaluate(
        (name) => window.dispatchEvent(new CustomEvent(name, { detail: { open: true } })),
        CUSTODIAN_PANEL_TOGGLE_EVENT,
      );
      await page.locator(".custodian-surface textarea:visible").waitFor();
      expect(await sheet.isVisible()).toBe(false);
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work" });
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
