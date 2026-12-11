// Control UI tests cover event-reactive custodian presence against a mocked Gateway.
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import type { ChannelsStatusSnapshot, WizardStep } from "../api/types.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import {
  installMockGateway,
  controlUiSessionUrl,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { QUICK_ACTIONS_QUESTION } from "../test-helpers/custodian-quick-actions.ts";
import { polledCount } from "./chat-presentation.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI custodian event nudge mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

function install(page: Page, scenario: ControlUiMockGatewayScenario = {}) {
  return installMockGateway(page, {
    ...scenario,
    featureMethods: ["chat.metadata", "chat.startup", "openclaw.chat", "openclaw.chat.history"],
    methodResponses: {
      "openclaw.chat.history": { turns: [] },
      ...scenario.methodResponses,
    },
  });
}
function wizardReply(reply: string, step: WizardStep) {
  return {
    sessionId: "e2e-rich-wizard",
    reply,
    action: "none",
    wizardInputPending: true,
    step,
    ...(step.sensitive ? { sensitive: true } : {}),
  };
}
async function disconnected(
  gateway: Awaited<ReturnType<typeof install>>,
  channel: "discord" | "telegram",
) {
  await gateway.emitGatewayEvent("health", {
    channelLabels: { [channel]: channel === "discord" ? "Discord" : "Telegram" },
    channels: { [channel]: { configured: true, connected: false, running: true } },
  });
}
async function expectBlockedNudge(page: Page, gateway: Awaited<ReturnType<typeof install>>) {
  await disconnected(gateway, "discord");
  const nudge = page.getByRole("button", {
    name: "Discord just disconnected — ask me what happened",
  });
  await nudge.waitFor();
  await expect.poll(() => nudge.isDisabled()).toBe(true);
  await nudge.evaluate((element) => (element as HTMLButtonElement).click());
  await settleUi(page);
  expect(await gateway.getRequests("openclaw.chat")).toHaveLength(1);
}
const interactionStyle = (element: Element) => {
  const style = getComputedStyle(element);
  return {
    backgroundColor: style.backgroundColor,
    borderColor: style.borderColor,
    cursor: style.cursor,
  };
};
async function expectDisabledHover(button: Locator) {
  const resting = await button.evaluate(interactionStyle);
  await button.hover();
  expect(await button.evaluate(interactionStyle)).toEqual(resting);
  expect(resting.cursor).toBe("not-allowed");
}

async function settleUi(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

suite.define(() => {
  it("starts the first conversation once from the explicit Talk choice", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionInfo: { activeLeafEntryId: null, hasMessages: false },
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "explicit-talk",
            reply: "Your agent is ready.",
            action: "none",
            question: QUICK_ACTIONS_QUESTION,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
      await talk.waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.screenshot({ path: `${suite.artifactDir}/explicit-talk-choice.png` });
      await gateway.setMethodResponse("openclaw.chat", {
        sessionId: "explicit-talk",
        reply: "Opening your agent’s chat.",
        action: "open-agent",
        agentId: "main",
      });
      await talk.click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/main");
      await settleUi(page);
      await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(1);
      await page.getByText("Wake up, my friend!", { exact: true }).first().waitFor();
      await page.screenshot({ path: `${suite.artifactDir}/explicit-talk-chat.png` });
      const [send] = await gateway.getRequests("chat.send");
      expect(send?.params).toMatchObject({
        message: "Wake up, my friend!",
        expectedLeafEntryId: null,
        firstTurnOnly: true,
      });
      expect(await page.getByRole("button", { name: "Wake my agent", exact: true }).count()).toBe(
        0,
      );
      await page.reload();
      await settleUi(page);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it.each(["session-disabled", "model-unavailable"] as const)(
    "does not start a turn when chat is %s",
    async (reason) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionInfo: { activeLeafEntryId: null, hasMessages: false },
          ...(reason === "session-disabled"
            ? {
                sessionInfo: {
                  activeLeafEntryId: null,
                  hasMessages: false,
                  sendDisabledReason: "This conversation is read-only.",
                },
              }
            : { models: [] }),
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclaw.chat",
            "openclaw.chat.history",
          ],
          methodResponses: {
            "openclaw.chat.history": { turns: [] },
            "openclaw.chat": {
              sessionId: "disabled-talk",
              reply: "Choose what to do.",
              action: "none",
              question: QUICK_ACTIONS_QUESTION,
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}custodian`);
        const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
        await talk.waitFor();
        await gateway.setMethodResponse("openclaw.chat", {
          sessionId: "disabled-talk",
          reply: "Opening your agent’s chat.",
          action: "open-agent",
          agentId: "main",
        });
        await talk.click();
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
        await settleUi(page);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await page.screenshot({ path: `${suite.artifactDir}/explicit-talk-${reason}.png` });
      });
    },
  );

  it.each([false, true])("does not send from an unrequested handoff (hatch: %s)", async (hatch) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionInfo: { activeLeafEntryId: null, hasMessages: false },
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "ordinary-handoff",
            reply: "Opening your agent’s chat.",
            action: "open-agent",
            agentId: "main",
            ...(hatch ? { agentDraft: "hatch" } : {}),
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/main");
      await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("opens an existing conversation without adding another first message", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionInfo: { activeLeafEntryId: "existing-message", hasMessages: true },
        historyMessages: [{ role: "user", content: "My conversation already started." }],
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "existing-talk",
            reply: "Ready.",
            action: "none",
            question: QUICK_ACTIONS_QUESTION,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
      await talk.waitFor();
      await gateway.setMethodResponse("openclaw.chat", {
        sessionId: "existing-talk",
        reply: "Opening your agent’s chat.",
        action: "open-agent",
        agentId: "main",
      });
      await talk.click();
      await page.getByText("My conversation already started.", { exact: true }).waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("preserves a restored first-message draft instead of sending a greeting", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionInfo: { activeLeafEntryId: null, hasMessages: false },
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "draft-talk",
            reply: "Ready.",
            action: "none",
            question: QUICK_ACTIONS_QUESTION,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat/main`);
      const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
      await composer.fill("My own first question");
      await evaluateControlUiContext(page, (app) => app.navigate("custodian"));
      const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
      await talk.waitFor();
      await gateway.setMethodResponse("openclaw.chat", {
        sessionId: "draft-talk",
        reply: "Opening your agent’s chat.",
        action: "open-agent",
        agentId: "main",
      });
      await talk.click();
      await expect.poll(() => composer.inputValue()).toBe("My own first question");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("retries a failed handoff without replaying the setup turn", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const agents = {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "main", name: "OpenClaw", model: { primary: "openai/gpt-5.5" } }],
      };
      const gateway = await installMockGateway(page, {
        sessionInfo: { activeLeafEntryId: null, hasMessages: false },
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "agents.list": agents,
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "retry-talk",
            reply: "Ready.",
            action: "none",
            question: QUICK_ACTIONS_QUESTION,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
      await talk.waitFor();
      await gateway.setMethodResponse("openclaw.chat", {
        sessionId: "retry-talk",
        reply: "Opening your agent’s chat.",
        action: "open-agent",
        agentId: "main",
      });
      await gateway.setMethodResponse("agents.list", {
        __mockError: {
          code: "UNAVAILABLE",
          message: "The Gateway’s agent list is temporarily unavailable.",
        },
      });
      await talk.click();
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await retry.waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.screenshot({ path: `${suite.artifactDir}/explicit-talk-handoff-error.png` });
      await gateway.setMethodResponse("agents.list", agents);
      await retry.evaluate((element) => {
        (element as HTMLButtonElement).click();
        (element as HTMLButtonElement).click();
      });
      await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(1);
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(2);
    });
  });

  it("keeps the selected conversation when Talk has no explicit agent selector", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const key = "agent:main:kept-conversation";
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessionInfo: { activeLeafEntryId: "kept-entry", hasMessages: true },
        sessionTranscripts: {
          [key]: { messages: [{ role: "user", content: "Continue this existing task." }] },
          "agent:main:main": { messages: [] },
        },
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        methodResponses: {
          "openclaw.chat.history": { turns: [] },
          "openclaw.chat": {
            sessionId: "selected-talk",
            reply: "Ready.",
            action: "none",
            question: QUICK_ACTIONS_QUESTION,
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await page.getByText("Continue this existing task.", { exact: true }).waitFor();
      await evaluateControlUiContext(page, (app) => app.navigate("custodian"));
      const talk = page.getByRole("radio", { name: /^Talk to my agent/ });
      await talk.waitFor();
      await gateway.setMethodResponse("openclaw.chat", {
        sessionId: "selected-talk",
        reply: "Opening your agent’s chat.",
        action: "open-agent",
      });
      await talk.click();
      await page.getByText("Continue this existing task.", { exact: true }).waitFor();
      expect(await evaluateControlUiContext(page, (app) => app.gateway.snapshot.sessionKey)).toBe(
        key,
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("does not reopen agent chat when a deferred setup reply arrives after exit", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await install(page, {
        deferredMethods: ["openclaw.chat"],
        methodResponses: {},
      });

      const response = await page.goto(`${suite.server.baseUrl}custodian?onboarding=1`);
      expect(response?.status()).toBe(200);
      await gateway.waitForRequest("openclaw.chat");
      await page.getByRole("button", { name: "Exit setup" }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/main");
      const destination = page.url();
      const agentListRequests = (await gateway.getRequests("agents.list")).length;

      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "late-e2e-custodian",
        reply: "Your agent is hatching — handing you over now.",
        action: "open-agent",
        agentId: "main",
        agentDraft: "hatch",
      });
      await expect.poll(() => page.url()).toBe(destination);
      expect(new URL(page.url()).searchParams.has("draft")).toBe(false);
      expect((await gateway.getRequests("agents.list")).length).toBe(agentListRequests);
    });
  });

  it("shows one consequential nudge and sends its canonical message", async () => {
    await suite.withPage(
      {
        colorScheme: "dark",
        reducedMotion: "reduce",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { height: 900, width: 1280 },
      },
      async ({ page }) => {
        const gateway = await install(page, {
          methodResponses: {
            "openclaw.chat": {
              sessionId: "e2e-custodian",
              reply: "I'm watching the system.",
              action: "none",
            },
          },
        });

        const response = await page.goto(`${suite.server.baseUrl}custodian`);
        expect(response?.status()).toBe(200);
        await page.getByRole("heading", { name: "OpenClaw", exact: true }).waitFor();
        await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(1);

        await gateway.emitGatewayEvent("config.changed", {
          hash: "config-hash",
          path: "/tmp/openclaw.json",
          ts: Date.now(),
        });
        await settleUi(page);
        expect(await page.locator(".custodian__nudge").count()).toBe(0);

        await disconnected(gateway, "telegram");

        const nudge = page.getByRole("button", {
          name: "Telegram just disconnected — ask me what happened",
        });
        await nudge.waitFor();

        await gateway.deferNext("openclaw.chat");
        await nudge.click();
        await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(2);
        const requests = await gateway.getRequests("openclaw.chat");
        expect(requests[1]?.params).toMatchObject({
          message: "what happened with telegram?",
          sessionId: "e2e-custodian",
        });
        await page
          .locator(".chat-group.user", { hasText: "what happened with telegram?" })
          .waitFor();
        await expect
          .poll(() =>
            page
              .locator(".custodian__thinking-row canvas")
              .evaluate((canvas: HTMLCanvasElement) => {
                const pixels = canvas
                  .getContext("2d")!
                  .getImageData(0, 0, canvas.width, canvas.height).data;
                return pixels.some((value, index) => index % 4 === 3 && value > 0);
              }),
          )
          .toBe(true);
        await gateway.resolveDeferred("openclaw.chat", {
          sessionId: "e2e-custodian",
          reply: "I'm watching the system.",
          action: "none",
        });
        await polledCount(page.locator(".chat-group.assistant")).toBe(2);
        expect(await nudge.count()).toBe(0);

        await gateway.emitGatewayEvent("health", {
          configReload: { hotReloadStatus: "disabled" },
        });
        await settleUi(page);
        expect(await page.locator(".custodian__nudge").count()).toBe(0);
      },
    );
  });

  it("keeps the composer docked and shows Retry when startup fails", async () => {
    const viewport = { height: 844, width: 390 };
    await suite.withPage({ ...createControlUiE2eContextOptions(), viewport }, async ({ page }) => {
      const gateway = await install(page, { deferredMethods: ["openclaw.chat"] });
      await page.goto(`${suite.server.baseUrl}custodian`);
      await gateway.waitForRequest("openclaw.chat");
      const composer = page.locator(".agent-chat__composer-shell");
      await page.locator(".custodian__thinking-row").waitFor();
      await page.evaluate(() => document.fonts.ready);
      await settleUi(page);
      const pendingTop = await composer.evaluate((el) => el.getBoundingClientRect().top);
      await gateway.rejectDeferred("openclaw.chat", {
        code: "UNAVAILABLE",
        message: "The AI service is unavailable.",
        retryable: true,
      });
      const alert = page.getByRole("alert");
      await alert.getByRole("button", { name: "Retry", exact: true }).waitFor();
      await settleUi(page);
      const top = await composer.evaluate((el) => el.getBoundingClientRect().top);
      const alertBottom = await alert.evaluate((el) => el.getBoundingClientRect().bottom);
      expect(Math.abs(top - pendingTop)).toBeLessThanOrEqual(1);
      expect(top - alertBottom).toBeLessThanOrEqual(32);
    });
  });

  it("keeps event nudges out of sensitive wizard input", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await install(page, {
        methodResponses: {
          "openclaw.chat": {
            sessionId: "e2e-sensitive-custodian",
            reply: "Paste your API key.",
            action: "none",
            sensitive: true,
          },
        },
      });

      await page.goto(`${suite.server.baseUrl}custodian`);
      await page.getByPlaceholder("Enter sensitive value").waitFor();
      await expectBlockedNudge(page, gateway);
      expect(await page.getByText("what happened with discord?").count()).toBe(0);
    });
  });

  it("keeps nudges out of a closed question and sends a parseable skip answer", async () => {
    const options = { ...createControlUiE2eContextOptions(), reducedMotion: "reduce" as const };
    await suite.withPage(options, async ({ page }) => {
      const gateway = await install(page, {
        methodResponses: {
          "openclaw.chat": {
            sessionId: "e2e-wizard-custodian",
            reply: "Choose one.",
            action: "none",
            question: {
              id: "access",
              header: "Access",
              question: "How should OpenClaw work?",
              options: [{ label: "Full access" }, { label: "Ask first" }],
              isOther: false,
            },
          },
        },
      });

      await page.goto(`${suite.server.baseUrl}custodian`);
      const skip = page.getByRole("button", { name: "Skip for now" });
      await skip.waitFor();
      await expectBlockedNudge(page, gateway);

      await gateway.deferNext("openclaw.chat");
      await skip.click();

      await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(2);
      const requests = await gateway.getRequests("openclaw.chat");
      expect(requests[1]?.params).toMatchObject({
        message: "cancel",
        sessionId: "e2e-wizard-custodian",
      });
      await page.locator(".chat-group.user", { hasText: "Skip for now" }).waitFor();
      const card = page.locator("openclaw-option-card");
      await expect.poll(() => card.count()).toBe(0);
      const composer = page.locator(".custodian-surface textarea");
      expect(await composer.evaluate((element) => element === document.activeElement)).toBe(true);
      await composer.fill("Tell me about scheduling.");
      await gateway.rejectDeferred("openclaw.chat", {
        code: "INVALID_REQUEST",
        message: "Please choose again.",
      });
      await skip.waitFor();
      await page.getByRole("alert").filter({ hasText: "Please choose again." }).waitFor();
      expect(await composer.inputValue()).toBe("Tell me about scheduling.");
      await gateway.deferNext("openclaw.chat");
      await skip.click();
      await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(3);
      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "e2e-wizard-custodian",
        reply: "Moving on.",
        action: "none",
      });
      await page.getByText("Moving on.").waitFor();
      expect(await page.locator("openclaw-option-card").count()).toBe(0);
    });
  });

  it("renders rich wizard controls and sends typed answers", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        colorScheme: "dark",
        viewport: { height: 900, width: 1280 },
      },
      async ({ page }) => {
        const gateway = await install(page, {
          featureCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_WIZARD_CANCEL],
          methodResponses: {
            "openclaw.chat": wizardReply("Choose a channel.", {
              id: "channel",
              type: "select",
              message: "Which channel?",
              options: ["Discord", "Slack", "Telegram", "WhatsApp", "Twitch"].map((label) => ({
                label,
                value: label.toLowerCase(),
              })),
            }),
          },
        });

        await page.goto(`${suite.server.baseUrl}custodian`);
        await page.addStyleTag({
          content: ".custodian__wizard-step * { transition: none !important; }",
        });
        const channelPicker = page.getByRole("button", { name: "Which channel?", exact: true });
        await channelPicker.click();
        await polledCount(page.getByRole("option")).toBe(5);
        await gateway.setMethodResponse(
          "openclaw.chat",
          wizardReply("Choose features.", {
            id: "features",
            type: "multiselect",
            message: "Which features?",
            options: [
              { label: "Chat", value: "chat" },
              { label: "Moderation", value: "moderation" },
              { label: "Announcements", value: "announcements" },
            ],
          }),
        );
        await page.getByRole("option", { name: "Twitch", exact: true }).click();
        await page.getByLabel("Announcements").waitFor();
        expect(await page.locator("openclaw-option-card").count()).toBe(0);
        expect(await page.locator(".agent-chat__composer-shell").count()).toBe(0);

        const featureOption = page.locator(".wizard-step__option", { hasText: "Announcements" });
        const continueButton = page.getByRole("button", { name: "Continue" });
        const cancelButton = page.getByRole("button", { name: "Cancel" });

        const optionRestingStyle = await featureOption.evaluate(interactionStyle);
        await featureOption.hover();
        const optionHoverStyle = await featureOption.evaluate(interactionStyle);
        expect(optionRestingStyle.cursor).toBe("default");
        expect(optionHoverStyle.borderColor).not.toBe(optionRestingStyle.borderColor);

        expect(
          await Promise.all(
            [continueButton, cancelButton].map((button) =>
              button.evaluate((element) => ({
                cursor: getComputedStyle(element).cursor,
                height: element.getBoundingClientRect().height,
              })),
            ),
          ),
        ).toEqual([
          { cursor: "default", height: 44 },
          { cursor: "default", height: 44 },
        ]);
        for (const viewport of [
          { width: 390, height: 844, name: "phone" },
          { width: 768, height: 1024, name: "tablet" },
          { width: 1440, height: 900, name: "desktop" },
        ]) {
          await page.setViewportSize(viewport);
          await settleUi(page);
          // Read both boxes in one browser frame so scroll anchoring during a
          // viewport change cannot make two individually sampled boxes disagree.
          const [cancelBox, continueBox] = await page
            .locator(".wizard-step__actions--split")
            .evaluate((actions) =>
              [".custodian__wizard-cancel", ".btn.primary"].map((selector) => {
                const element = actions.querySelector(selector);
                if (!(element instanceof HTMLElement)) {
                  return null;
                }
                const { height, width, x, y } = element.getBoundingClientRect();
                return { height, width, x, y };
              }),
            );
          expect(cancelBox).not.toBeNull();
          expect(continueBox).not.toBeNull();
          expect(cancelBox!.x).toBeLessThan(continueBox!.x);
          expect(
            Math.abs(cancelBox!.y - continueBox!.y),
            JSON.stringify({ viewport, cancelBox, continueBox }),
          ).toBeLessThan(1);
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            ),
          ).toBe(true);
        }

        await gateway.setMethodResponse(
          "openclaw.chat",
          wizardReply("Enter the secret.", {
            id: "secret",
            type: "text",
            message: "Twitch client secret",
            sensitive: true,
          }),
        );
        await page.getByLabel("Chat").check();
        await page.getByLabel("Announcements").check();
        await gateway.deferNext("openclaw.chat");
        await continueButton.click();
        await expect.poll(() => continueButton.isDisabled()).toBe(true);
        await expectDisabledHover(continueButton);
        await gateway.resolveDeferred("openclaw.chat");
        const secretInput = page.getByRole("textbox", {
          name: "Twitch client secret",
        });
        await secretInput.waitFor();
        expect(await secretInput.getAttribute("type")).toBe("password");
        await page.getByRole("button", { name: "Reveal value" }).click();
        expect(await secretInput.getAttribute("type")).toBe("text");
        await page.getByRole("button", { name: "Hide value" }).click();
        expect(await secretInput.getAttribute("type")).toBe("password");

        await gateway.setMethodResponse(
          "openclaw.chat",
          wizardReply("Name this connection.", {
            id: "label",
            type: "text",
            message: "Connection name",
          }),
        );
        await secretInput.fill("fake-client-secret");
        await page.getByRole("button", { name: "Submit" }).click();
        const labelInput = page.getByRole("textbox", { name: "Connection name" });
        await labelInput.waitFor();

        await gateway.deferNext("openclaw.chat");
        await labelInput.fill("Twitch ops");
        await page.getByRole("button", { name: "Submit" }).click();
        await expect
          .poll(async () => (await labelInput.count()) === 0 || (await labelInput.isDisabled()))
          .toBe(true);
        if ((await labelInput.count()) > 0) {
          expect(await labelInput.evaluate((element) => getComputedStyle(element).cursor)).toBe(
            "not-allowed",
          );
        } else {
          expect(
            await page
              .locator(".custodian__structured-response", { hasText: "Twitch ops" })
              .count(),
          ).toBe(1);
        }

        await gateway.resolveDeferred(
          "openclaw.chat",
          wizardReply("Confirm setup.", {
            id: "confirm",
            type: "confirm",
            message: "Connect Twitch now?",
          }),
        );
        const confirmation = page.getByRole("region", { name: "Connect Twitch now?", exact: true });
        const noButton = confirmation.getByRole("button", { name: "No", exact: true });
        const yesButton = confirmation.getByRole("button", { name: "Yes", exact: true });
        await noButton.waitFor();

        await gateway.deferNext("openclaw.chat");
        await yesButton.click();
        await expect.poll(() => noButton.isDisabled()).toBe(true);
        await expect.poll(() => yesButton.isDisabled()).toBe(true);
        await expect.poll(() => cancelButton.isDisabled()).toBe(true);
        for (const button of [noButton, yesButton, cancelButton]) {
          await expectDisabledHover(button);
        }

        await gateway.resolveDeferred("openclaw.chat", {
          sessionId: "e2e-rich-wizard",
          reply: "Setup complete.",
          action: "none",
        });
        await page.getByText("Setup complete.").waitFor();

        const requests = await gateway.getRequests("openclaw.chat");
        expect(requests.map((request) => request.params)).toEqual([
          expect.objectContaining({ sessionId: expect.any(String) }),
          ...[
            { stepId: "channel", value: "twitch" },
            { stepId: "features", value: ["chat", "announcements"] },
            { stepId: "secret", value: "fake-client-secret" },
            { stepId: "label", value: "Twitch ops" },
            { stepId: "confirm", value: true },
          ].map((wizardAnswer) => expect.objectContaining({ wizardAnswer })),
        ]);
        expect(
          requests
            .slice(1)
            .every(
              (request) =>
                typeof request.params === "object" &&
                request.params !== null &&
                !Object.hasOwn(request.params, "message"),
            ),
        ).toBe(true);
        expect(await page.getByText("Sensitive reply sent").count()).toBe(1);
        expect(await page.getByText("fake-client-secret").count()).toBe(0);
        expect(await page.locator(".agent-chat__composer-shell").count()).toBe(1);
      },
    );
  });

  it("keeps health-event nudges silent during onboarding", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await install(page, {
        methodResponses: {
          "channels.status": {
            ts: 0,
            channelOrder: ["telegram"],
            channelLabels: { telegram: "Telegram" },
            channels: { telegram: { configured: true, running: true, connected: true } },
            channelAccounts: { telegram: [] },
            channelDefaultAccountId: {},
          } satisfies ChannelsStatusSnapshot,
          "openclaw.chat": {
            sessionId: "e2e-onboarding-custodian",
            reply: "Let's finish setup.",
            action: "none",
          },
        },
      });

      const response = await page.goto(`${suite.server.baseUrl}custodian?onboarding=1`);
      expect(response?.status()).toBe(200);
      // Onboarding chrome keeps only the header actions; no identity heading.
      await page.locator(".custodian__header--minimal").waitFor();
      await disconnected(gateway, "telegram");
      await settleUi(page);
      expect(await page.locator(".custodian__nudge").count()).toBe(0);
    });
  });
});
