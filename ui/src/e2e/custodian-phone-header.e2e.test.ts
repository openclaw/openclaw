import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Custodian phone header mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});
const phone = {
  ...createControlUiE2eContextOptions(),
  viewport: { width: 390, height: 844 },
};
const wizard = {
  sessionId: "e2e-phone-header",
  reply: "Paste the provider credential to continue.",
  action: "none",
  sensitive: true,
  wizardInputPending: true,
  step: { id: "credential", type: "text", message: "Credential", sensitive: true },
};

function install(page: Page, scenario: ControlUiMockGatewayScenario = {}) {
  return installMockGateway(page, {
    ...scenario,
    featureCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_WIZARD_CANCEL],
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "openclaw.chat",
      "openclaw.chat.history",
      "openclaw.changes.list",
    ],
    methodResponses: {
      "openclaw.chat.history": { turns: [] },
      "openclaw.changes.list": {
        entries: [
          {
            id: "config-audit:phone",
            at: 1_700_000_000_000,
            kind: "config-write",
            source: "config-rpc",
            summary: "Updated the default model",
          },
        ],
      },
      "openclaw.chat": wizard,
      ...scenario.methodResponses,
    },
  });
}

async function expectInViewport(page: Page, locator: Locator) {
  await locator.waitFor();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
}

suite.define(() => {
  it("keeps the literal operation visible after Skip retires its controls", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const question = "Apply this operation: set config agents.defaults.userTimezone to UTC?";
      const gateway = await install(page, { deferredMethods: ["openclaw.chat"] });
      await page.goto(suite.server.baseUrl + "custodian");
      await gateway.waitForRequest("openclaw.chat");
      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "custodian-retired-approval",
        reply: question,
        action: "none",
        question: {
          id: "operation-approval",
          header: "Apply change",
          question,
          options: [
            { label: "Yes", reply: "yes" },
            { label: "No", reply: "no" },
          ],
          isOther: true,
        },
      });
      const card = page.locator(".custodian__option-card");
      await gateway.deferNext("openclaw.chat", { message: "no" });
      await card.getByRole("button", { name: "Skip for now", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(2);
      expect((await gateway.getRequests("openclaw.chat")).at(-1)?.params).toMatchObject({
        message: "no",
        sessionId: "custodian-retired-approval",
      });
      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "custodian-retired-approval",
        reply: "Skipped. No change was made.",
        action: "none",
      });
      const skipped = page.getByText("Skipped. No change was made.", { exact: true });
      await skipped.waitFor();
      const frame = await takeControlUiScreenshotFrame(
        page,
        page.locator(".custodian-surface"),
        [skipped],
        { scrollTo: skipped, animations: "disabled" },
      );
      await writeFile(join(suite.artifactDir, "approval-skipped-phone.png"), frame.png);
      expect(await card.locator(".option-card__question").textContent()).toBe(question);
      expect(await card.getByRole("radio", { name: "Yes", exact: true }).isDisabled()).toBe(true);
      expect(await card.getByRole("radio", { name: "No", exact: true }).isDisabled()).toBe(true);
      expect(
        await card.getByRole("button", { name: "Skip for now", exact: true }).isDisabled(),
      ).toBe(true);
    });
  });

  it.each([
    [390, 160, 0],
    [390, 17_000, 0],
    [820, 17_000, 0],
    [1280, 17_000, 0],
    [390, 160, 80],
  ])(
    "keeps exact approval text readable at %i px with %i characters and %i spaces",
    async (width, length, padding) => {
      await suite.withPage({ ...phone, viewport: { width, height: 844 } }, async ({ page }) => {
        const question = `Apply this operation: set messages.responsePrefix to A  B${padding ? " ".repeat(padding) + "C" : ""}\n${"x".repeat(length)}?`;
        const gateway = await install(page, {
          methodResponses: {
            "openclaw.chat": {
              sessionId: "custodian-exact-approval",
              reply: `Review the complete value before applying it.\n\n${question}`,
              action: "none",
              question: {
                id: "operation-approval",
                header: "Apply change?",
                question,
                options: [
                  { label: "Yes", reply: "yes" },
                  { label: "No", reply: "no" },
                ],
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "custodian");
        const card = page.locator(".custodian__option-card");
        const text = card.locator(".option-card__question");
        await text.waitFor();
        if (length === 160 && padding === 0) {
          const chip = card.locator(".option-card__chip");
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".custodian-surface"),
            [chip],
            { scrollTo: chip, animations: "disabled" },
          );
          await writeFile(join(suite.artifactDir, "approval-value-phone.png"), frame.png);
        }
        // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- Rendered text exposes collapsed whitespace in the approval value.
        expect(await text.innerText()).toBe(question);
        expect(
          await text.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            const ink = document.createRange();
            ink.selectNodeContents(element);
            const fragments = Array.from(ink.getClientRects());
            return (
              fragments.length > 0 &&
              fragments.every(
                (fragment) =>
                  fragment.left >= bounds.left - 1 && fragment.right <= bounds.right + 1,
              ) &&
              bounds.left >= 0 &&
              bounds.right <= window.innerWidth &&
              document.documentElement.scrollWidth <= window.innerWidth
            );
          }),
        ).toBe(true);
        const yes = card.getByRole("radio", { name: "Yes", exact: true });
        const no = card.getByRole("radio", { name: "No", exact: true });
        await no.scrollIntoViewIfNeeded();
        await expectInViewport(page, yes);
        await expectInViewport(page, no);
        const prior = (await gateway.getRequests("openclaw.chat")).length;
        await no.click();
        await expect
          .poll(async () => (await gateway.getRequests("openclaw.chat")).length)
          .toBe(prior + 1);
        expect((await gateway.getRequests("openclaw.chat")).at(-1)?.params).toMatchObject({
          message: "no",
          sessionId: "custodian-exact-approval",
        });
      });
    },
  );

  it("reveals the completed New agent welcome above the composer after loading history", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const gateway = await install(page, {
        operatorScopes: ["operator.admin", "operator.read", "operator.write"],
        deferredMethods: ["openclaw.chat"],
        methodResponses: {
          "openclaw.chat.history": {
            turns: Array.from({ length: 16 }, (_, index) => ({
              role: index % 2 ? "assistant" : "user",
              text: "Earlier fieldwork conversation " + index,
              at: 1_700_000_000_000 + index,
            })),
          },
        },
      });
      await page.goto(suite.server.baseUrl + "custodian?intent=new-agent");
      await gateway.waitForRequest("openclaw.chat");
      const messages = page.locator(".custodian__messages");
      await messages.getByText("Earlier fieldwork conversation 15", { exact: true }).waitFor();
      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "e2e-new-agent-roles",
        reply:
          "Pick a role or describe your own.\n\n1. Chief of staff\n2. Researcher\n3. Writer\n4. Reviewer\n5. A small team\n6. Something custom",
        action: "none",
      });
      const lastRole = messages.getByText("Something custom", { exact: true });
      await lastRole.waitFor();
      await expect
        .poll(() =>
          lastRole.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            const region = element.closest(".custodian__messages")!.getBoundingClientRect();
            return bounds.top >= region.top && bounds.bottom <= region.bottom;
          }),
        )
        .toBe(true);
      await messages.evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.locator(".custodian-surface textarea").fill("Keep this draft");
      expect(await messages.evaluate((element) => element.scrollTop)).toBe(0);
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(1);
    });
  });

  it("moves History to the top bar and keeps the wizard's cancel on screen", async () => {
    await suite.withPage(phone, async ({ page }) => {
      await install(page);
      await page.goto(`${suite.server.baseUrl}custodian`);

      const history = page.locator(".topbar").getByRole("button", { name: "History", exact: true });
      await expectInViewport(page, history);
      expect(await page.locator(".custodian__header .btn").count()).toBe(0);
      await page
        .getByRole("heading", { name: "OpenClaw", level: 1 })
        .waitFor({ state: "attached" });

      await history.click();
      await page
        .getByRole("region", { name: "Recent changes" })
        .getByText("Updated the default model")
        .waitFor();
      expect(await history.getAttribute("aria-expanded")).toBe("true");
      await history.click();
      await page.getByRole("region", { name: "Recent changes" }).waitFor({ state: "detached" });

      const cancel = page.locator(".custodian__wizard-cancel");
      await expectInViewport(page, cancel);
      await cancel.click();
      await page.locator(".custodian__wizard-cancel").waitFor();

      await page.setViewportSize({ width: 641, height: 844 });
      await page.locator(".custodian__header .custodian__history-toggle").waitFor();
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expectInViewport(page, history);

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator(".custodian__header .custodian__history-toggle").waitFor();
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
    });
  });

  it("keeps long change paths and Send inside the phone column", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const path =
        "channels.discord.accounts.production.guilds.123456789012345678.channels.234567890123456789.requireMention";
      await install(page, {
        methodResponses: {
          "openclaw.chat": { sessionId: "atlas-history", reply: "Ready.", action: "none" },
          "openclaw.changes.list": {
            entries: [
              {
                id: "config-audit:long-path",
                at: 1_700_000_000_000,
                kind: "config-write",
                source: "config-rpc",
                summary: "Configuration updated: " + path,
                changedPaths: [path],
              },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      const composer = page.locator(".custodian-surface textarea");
      await composer.fill("Unsent draft");
      const send = page.locator(".custodian-surface .chat-send-btn");
      const history = page.getByRole("button", { name: "History", exact: true });
      await history.click();
      const panel = page.getByRole("region", { name: "Recent changes" });
      await panel.locator("summary").click();
      const code = panel.locator("code");
      await expectInViewport(page, panel);
      await expectInViewport(page, code);
      expect(await code.textContent()).toBe(path);
      const gutters = await send.evaluate((button) => {
        const field = button.closest(".agent-chat__input")!.getBoundingClientRect();
        const action = button.getBoundingClientRect();
        return [field.right - action.right, field.bottom - action.bottom];
      });
      expect(gutters[0]).toBe(gutters[1]);
      await expectInViewport(page, send);
      await history.click();
      expect(await composer.inputValue()).toBe("Unsent draft");
    });
  });

  it.each(["touch", "keyboard"] as const)(
    "keeps wrapped choices identifiable with %s input",
    async (input) => {
      await suite.withPage({ ...phone, hasTouch: true }, async ({ page }) => {
        const prefix = "NorthernHemisphereSpectrographCalibrationSharedInstrumentProfile";
        const gateway = await install(page, {
          methodResponses: {
            "openclaw.chat": {
              sessionId: "custodian-question-width",
              reply: "Select a calibration profile.",
              action: "none",
              question: {
                id: "calibration",
                header: "Observatory calibration",
                question: "Which calibration profile should we use?",
                options: [
                  { label: prefix + "Amber", reply: "fixture-amber", recommended: true },
                  { label: prefix + "Violet", reply: "fixture-violet" },
                ],
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "custodian");
        const choices = page.getByRole("radio");
        await choices.first().waitFor();
        expect(await choices.count()).toBe(2);
        expect(await choices.locator("strong").allTextContents()).toEqual([
          prefix + "Amber",
          prefix + "Violet",
        ]);
        expect(await choices.first().locator(".option-card__recommended").isVisible()).toBe(true);
        await expectInViewport(page, choices.first());
        await expectInViewport(page, choices.last());
        const labelsFit = await choices.evaluateAll((buttons) =>
          buttons.every((button) => {
            const bounds = button.getBoundingClientRect();
            return Array.from(button.querySelectorAll("strong, .option-card__recommended")).every(
              (label) => {
                const ink = document.createRange();
                ink.selectNodeContents(label);
                const fragments = Array.from(ink.getClientRects());
                return (
                  fragments.length > 0 &&
                  fragments.every(
                    (fragment) =>
                      fragment.left >= bounds.left &&
                      fragment.right <= bounds.right &&
                      fragment.top >= bounds.top &&
                      fragment.bottom <= bounds.bottom,
                  )
                );
              },
            );
          }),
        );
        expect(labelsFit).toBe(true);
        const violet = page.getByRole("radio", { name: prefix + "Violet", exact: true });
        const prior = (await gateway.getRequests("openclaw.chat")).length;
        if (input === "touch") {
          await violet.tap();
        } else {
          await choices.first().focus();
          await page.keyboard.press("ArrowDown");
          expect(await violet.evaluate((el) => el === document.activeElement)).toBe(true);
          await page.keyboard.press("Space");
        }
        await expect
          .poll(async () => (await gateway.getRequests("openclaw.chat")).length)
          .toBe(prior + 1);
        expect((await gateway.getRequests("openclaw.chat")).at(-1)?.params).toMatchObject({
          message: "fixture-violet",
          sessionId: "custodian-question-width",
        });
      });
    },
  );

  it.each([
    {
      locale: "en",
      start: "left",
      label: "Continue",
      description: "Choose this option to continue your setup. You can make further changes later.",
    },
    {
      locale: "fa",
      start: "right",
      label: "ادامه",
      description: "این توضیح فارسی در چند خط نمایش داده می‌شود و باید با عنوان گزینه هم‌تراز بماند.",
    },
    {
      locale: "ar",
      start: "right",
      label: "متابعة",
      description: "اختر هذا الخيار لمتابعة الإعداد الآن. يمكنك تعديل الإعدادات بعد الانتهاء.",
    },
  ] as const)(
    "aligns the onboarding choice label and wrapped description to reading start in $locale",
    async ({ locale, start, label, description }) => {
      await suite.withPage(phone, async ({ page }) => {
        await page.addInitScript(
          (value) => localStorage.setItem("openclaw.i18n.locale", value),
          locale,
        );
        await install(page, {
          methodResponses: {
            "openclaw.chat": {
              sessionId: "custodian-option-direction",
              reply: label,
              action: "none",
              question: {
                id: "option-direction",
                header: label,
                question: label,
                options: [
                  { label, description, reply: "continue", recommended: true },
                  { label: "Later", reply: "later" },
                ],
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "custodian?onboarding=1");
        await expect.poll(() => page.locator("html").getAttribute("lang")).toBe(locale);
        await expect(page.locator("html").getAttribute("dir")).resolves.toBe(
          start === "right" ? "rtl" : "ltr",
        );
        const choice = page.getByRole("radio").first();
        const title = choice.locator("strong");
        const copy = choice.locator(".option-card__description");
        expect(await title.textContent()).toBe(label);
        expect(await copy.textContent()).toBe(description);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const getOffsets = (locator: Locator) =>
          locator.evaluate((element, edge) => {
            const box = element.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(element);
            return Array.from(text.getClientRects())
              .filter((line) => line.width > 0)
              .map((line) => Math.abs(line[edge] - box[edge]));
          }, start);
        const titleOffsets = await getOffsets(title);
        const copyOffsets = await getOffsets(copy);
        expect(titleOffsets).toHaveLength(1);
        expect(copyOffsets.length).toBeGreaterThan(1);
        expect(Math.max(...titleOffsets, ...copyOffsets)).toBeLessThan(1);
      });
    },
  );

  it("keeps setup mode's exit and History in the page", async () => {
    await suite.withPage(phone, async ({ page }) => {
      await install(page);
      await page.goto(`${suite.server.baseUrl}custodian?onboarding=1`);

      await page.locator(".custodian__header--minimal").waitFor();
      await expectInViewport(page, page.locator(".custodian__header .custodian__history-toggle"));
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
      await expectInViewport(page, page.locator(".custodian__wizard-cancel"));

      const exit = page.getByRole("button", { name: "Exit setup", exact: true });
      await expectInViewport(page, exit);
      await exit.click();
      await page.waitForURL((url) => !url.pathname.endsWith("/custodian"));
    });
  });
});
