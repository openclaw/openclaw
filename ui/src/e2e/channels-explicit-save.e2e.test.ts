import type { Page } from "playwright";
import { expect, it } from "vitest";
import { buildChannelWizardMocks } from "../../../scripts/control-ui-mock-channels.ts";
import { emptyPairingSnapshot } from "../pages/channels/pairing.test-support.ts";
import { answerConfirmModal } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import {
  configSchema,
  configSnapshot,
  objectSchema,
} from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Channels explicit save",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const PARTIAL = "123456:PARTIAL";
const config = {
  channels: { telegram: { enabled: true, dmPolicy: "pairing" } },
};
const snapshot = {
  config,
  sourceConfig: config,
  runtimeConfig: config,
  raw: JSON.stringify(config),
  hash: "channel-config",
  configRevisionHash: "channel-config",
  appliedConfigHash: "channel-config",
  issues: [],
  valid: true,
};
const schema = configSchema(
  objectSchema("", {
    channels: objectSchema("", {
      telegram: objectSchema("Telegram", {
        botToken: { type: "string", title: "Bot Token" },
        textChunkLimit: { type: "integer", title: "Text chunk limit" },
      }),
    }),
  }),
  {
    "channels.telegram.botToken": { sensitive: true, advanced: false },
    "channels.telegram.textChunkLimit": { advanced: false },
  },
);

const storedConfig = {
  channels: { telegram: { enabled: true, dmPolicy: "pairing", botToken: "__OPENCLAW_REDACTED__" } },
};
const storedSnapshot = {
  ...snapshot,
  config: storedConfig,
  sourceConfig: storedConfig,
  runtimeConfig: storedConfig,
  parsed: storedConfig,
  raw: JSON.stringify(storedConfig),
};
// What the Gateway sends when the file holds "Bearer ${TOKEN}": redacted like plaintext, no text.
const templateSnapshot = { ...storedSnapshot, raw: null };

async function openChannels(
  page: Page,
  current: Record<string, unknown> = snapshot,
  formSchema = schema,
) {
  const wizard = buildChannelWizardMocks();
  const gateway = await installMockGateway(page, {
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      "config.patch",
      "wizard.start",
      "wizard.next",
    ],
    methodResponses: {
      "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
      "plugins.controlUi.list": { plugins: [], diagnostics: [], revision: "empty" },
      "channels.status": {
        ts: Date.now(),
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: { telegram: { configured: true, running: true, connected: true } },
        channelAccounts: {},
        channelDefaultAccountId: {},
        channelMeta: [{ id: "telegram", label: "Telegram" }],
      },
      "wizard.start": wizard.start,
      "wizard.next": wizard.next,
      "channels.pairing.list": emptyPairingSnapshot(),
      "config.get": current,
      "config.schema": formSchema,
      "config.patch": { ok: true, config, hash: "channel-config" },
    },
  });
  await page.goto(`${suite.server.baseUrl}settings/profile`);
  await page.getByRole("link", { name: "Channels", exact: true }).first().click();
  await page.locator(".channels-item").filter({ hasText: "Telegram" }).first().click();
  const detail = page.locator(".channels-detail");
  const token = detail.locator('input[type="password"]').first();
  await detail.locator("form input").first().waitFor();
  return { gateway, detail, token };
}

/** Answers the unsaved-changes prompt; the dialog behind it has its own Discard and Save. */
async function choose(page: Page, name: "Keep editing" | "Discard" | "Save") {
  await answerConfirmModal(page, /^Save changes to /u, name);
}

suite.define(() => {
  it.each(["success", "failure"] as const)(
    "keeps a later field edit through save %s",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1024, height: 700 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const base = { ...config.channels.telegram, historyLimit: 40, textChunkLimit: 3500 };
          const changed = { channels: { telegram: { ...base, historyLimit: 60 } } };
          const fields = objectSchema("Telegram", {
            historyLimit: { type: "integer", title: "History limit" },
            textChunkLimit: { type: "integer", title: "Text chunk limit" },
          });
          const { detail, gateway } = await openChannels(
            page,
            configSnapshot({ channels: { telegram: base } }, "r1", true),
            configSchema(objectSchema("", { channels: objectSchema("", { telegram: fields }) }), {
              "channels.telegram.historyLimit": { advanced: false },
              "channels.telegram.textChunkLimit": { advanced: false },
            }),
          );
          const history = detail.getByRole("spinbutton", { name: "History limit" });
          const chunk = detail.getByRole("spinbutton", { name: "Text chunk limit" });
          const save = detail.getByRole("button", { name: "Save", exact: true });
          await history.fill("60");
          await gateway.deferNext("config.patch");
          await save.click();
          const first = (await gateway.waitForRequest("config.patch")).params as {
            raw: string;
            baseHash: string;
          };
          expect(first.baseHash).toBe("r1");
          expect(JSON.parse(first.raw)).toEqual({ channels: { telegram: { historyLimit: 60 } } });
          const saving = detail.getByRole("button", { name: /saving/i });
          await expect.poll(() => saving.isDisabled()).toBe(true);
          expect(await history.isEditable()).toBe(false);
          expect(await chunk.isEditable()).toBe(true);
          await chunk.fill("2400");
          await chunk.press("Enter");
          expect(await gateway.getRequests("config.patch")).toHaveLength(1);
          if (outcome === "success") {
            await gateway.setMethodResponse("config.get", configSnapshot(changed, "r2", true));
            await gateway.resolveDeferred("config.patch", {
              ok: true,
              config: changed,
              hash: "r2",
            });
          } else {
            await gateway.rejectDeferred("config.patch", {
              code: "UNAVAILABLE",
              message: "Could not save settings",
            });
            await expect
              .poll(() => detail.getByRole("alert").textContent())
              .toContain("Could not save settings");
          }
          await expect.poll(() => save.isEnabled()).toBe(true);
          expect(await chunk.inputValue()).toBe("2400");
          expect(await detail.getByRole("status").textContent()).toBe("Unsaved changes");
          expect(await gateway.getRequests("config.patch")).toHaveLength(1);
          const final = {
            channels: { telegram: { ...changed.channels.telegram, textChunkLimit: 2400 } },
          };
          await gateway.setMethodResponse("config.get", configSnapshot(final, "r3", true));
          await gateway.setMethodResponse("config.patch", { ok: true, config: final, hash: "r3" });
          await save.click();
          const next = (await gateway.waitForRequest("config.patch", { after: 1 })).params as {
            raw: string;
            baseHash: string;
          };
          expect(next.baseHash).toBe(outcome === "success" ? "r2" : "r1");
          expect(JSON.parse(next.raw)).toEqual({
            channels: {
              telegram:
                outcome === "success"
                  ? { textChunkLimit: 2400 }
                  : { historyLimit: 60, textChunkLimit: 2400 },
            },
          });
          await expect.poll(() => detail.getByRole("status").textContent()).toBe("Saved");
          expect(await chunk.inputValue()).toBe("2400");
          expect(await gateway.getRequests("config.patch")).toHaveLength(2);
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
        },
      );
    },
  );
  it("holds a partial credential until Save, across closing and leaving", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page);
      const writes = async () =>
        (await gateway.getRequests("config.set")).length +
        (await gateway.getRequests("config.patch")).length;
      const status = detail.getByRole("status");

      await token.fill(PARTIAL);
      await expect.poll(() => status.textContent()).toBe("Unsaved changes");
      await expect.poll(() => status.isVisible()).toBe(true);
      await page.waitForTimeout(1500);
      expect(await writes()).toBe(0);

      await detail.getByRole("button", { name: "Close", exact: true }).click();
      const confirmation = page.getByRole("dialog", {
        name: "Save changes to Telegram?",
        exact: true,
      });
      await expect
        .poll(() => confirmation.textContent())
        .toContain("Your changes to Telegram aren’t saved. Discarding removes them.");
      await choose(page, "Keep editing");
      expect(await token.inputValue()).toBe(PARTIAL);
      expect(await writes()).toBe(0);

      await page.goBack();
      const review = page.getByRole("button", { name: "Review", exact: true });
      await review.waitFor();
      expect(await writes()).toBe(0);
      await page.getByRole("link", { name: "Channels", exact: true }).first().click();
      const row = page.locator(".channels-item").filter({ hasText: "Telegram" }).first();
      await expect.poll(() => row.textContent()).toContain("Unsaved changes");
      expect(await detail.count()).toBe(0);
      await review.click();
      await token.waitFor();
      expect(await token.inputValue()).toBe(PARTIAL);
      expect(await writes()).toBe(0);

      await gateway.deferNext("config.patch");
      await detail.getByRole("button", { name: "Save", exact: true }).click();
      const request = await gateway.waitForRequest("config.patch");
      const params = request.params as { raw: string; baseHash: string };
      expect(params.baseHash).toBe("channel-config");
      expect(JSON.parse(params.raw)).toEqual({ channels: { telegram: { botToken: PARTIAL } } });
      await gateway.resolveDeferred("config.patch", {
        config: { channels: { telegram: { ...config.channels.telegram, botToken: PARTIAL } } },
        hash: "channel-config-2",
      });
      await expect.poll(() => status.textContent()).toBe("Saved");
    });
  });

  for (const gesture of ["Escape", "backdrop"] as const) {
    it(`keeps the dialog open after ${gesture} and Keep editing, and closes it on Discard`, async () => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const { gateway, detail, token } = await openChannels(page);
        const dismiss = async () => {
          if (gesture === "Escape") {
            await token.press("Escape");
          } else {
            // Outside the 680px dialog, on the backdrop.
            await page.mouse.click(12, 450);
          }
        };
        await token.fill(PARTIAL);

        await dismiss();
        await choose(page, "Keep editing");
        await expect.poll(() => detail.isVisible()).toBe(true);
        expect(await token.inputValue()).toBe(PARTIAL);
        await token.fill(`${PARTIAL}2`);
        expect(await token.inputValue()).toBe(`${PARTIAL}2`);

        await dismiss();
        await choose(page, "Discard");
        await expect.poll(() => detail.count()).toBe(0);
        const row = page.locator(".channels-item").filter({ hasText: "Telegram" }).first();
        expect(await row.textContent()).not.toContain("Unsaved changes");
        await row.click();
        await token.waitFor();
        expect(await token.inputValue()).not.toContain(PARTIAL);
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
      });
    });
  }

  it.each(["Save", "Discard"] as const)(
    "closes on %s before the follow-up read finishes",
    async (choice) => {
      await suite.withPage(
        { viewport: { width: 1120, height: 800 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const { gateway, detail } = await openChannels(page);
          const limit = detail.getByRole("spinbutton");
          const close = detail.getByRole("button", { name: "Close", exact: true });
          const row = page.locator(".channels-item").filter({ hasText: "Telegram" }).first();
          await limit.fill("3000");
          await gateway.deferNext("config.patch");
          await close.click();
          await choose(page, "Save");
          const patch = await gateway.waitForRequest("config.patch");
          expect(JSON.parse((patch.params as { raw: string }).raw)).toEqual({
            channels: { telegram: { textChunkLimit: 3000 } },
          });
          expect(await detail.isVisible()).toBe(true);
          const followup = choice === "Save" ? "channels.status" : "config.get";
          if (choice === "Discard") {
            await gateway.rejectDeferred("config.patch", {
              code: "INVALID_REQUEST",
              message: "Invalid text chunk limit",
            });
            await expect
              .poll(() => detail.getByRole("alert").textContent())
              .toContain("Invalid text chunk limit");
            expect(await limit.inputValue()).toBe("3000");
          }
          const after = await gateway.deferNext(followup);
          if (choice === "Save") {
            const saved = configSnapshot(
              { channels: { telegram: { ...config.channels.telegram, textChunkLimit: 3000 } } },
              "channel-config-2",
              true,
            );
            await gateway.setMethodResponse("config.get", saved);
            await gateway.resolveDeferred("config.patch", {
              ok: true,
              config: saved.config,
              hash: saved.hash,
            });
          } else {
            await close.click();
            await choose(page, "Discard");
          }
          await gateway.waitForRequest(followup, { after });
          await expect.poll(() => detail.count()).toBe(0);
          expect(await row.textContent()).not.toContain("Unsaved changes");
          await expect.poll(() => row.evaluate((button) => button.matches(":focus"))).toBe(true);
          await page.keyboard.press("Enter");
          await limit.waitFor();
          expect(await limit.inputValue()).toBe(choice === "Save" ? "3000" : "");
          await limit.fill("2000");
          await gateway.rejectDeferred(followup, {
            code: "UNAVAILABLE",
            message: "Refresh unavailable",
          });
          const error =
            choice === "Save"
              ? detail.getByRole("alert")
              : page.locator(".settings-save-indicator__reason");
          await expect.poll(() => error.textContent()).toContain("Refresh unavailable");
          expect(await detail.getByRole("status").textContent()).toBe("Unsaved changes");
          expect(await limit.inputValue()).toBe("2000");
          expect(await gateway.getRequests("config.patch")).toHaveLength(1);
        },
      );
    },
  );

  it("asks before Run setup, and starts setup once the edits are saved", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page);
      const runSetup = detail.getByRole("button", { name: "Run setup", exact: true });
      await token.fill(PARTIAL);

      await runSetup.click();
      await choose(page, "Keep editing");
      await expect.poll(() => detail.isVisible()).toBe(true);
      expect(await token.inputValue()).toBe(PARTIAL);
      expect(await gateway.getRequests("wizard.start")).toHaveLength(0);

      await runSetup.click();
      await choose(page, "Save");
      const request = await gateway.waitForRequest("config.patch");
      expect(JSON.parse((request.params as { raw: string }).raw)).toEqual({
        channels: { telegram: { botToken: PARTIAL } },
      });
      await gateway.waitForRequest("wizard.start");
      await page.locator(".channels-wizard").waitFor();
      expect(await detail.count()).toBe(0);
    });
  });

  it("replaces a stored token only with what was typed", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page, storedSnapshot);
      const status = detail.getByRole("status");
      expect(await token.inputValue()).toBe("");
      expect(await token.getAttribute("readonly")).toBeNull();
      expect(await token.getAttribute("placeholder")).toBe("••••••••");

      await token.fill(PARTIAL);
      await expect.poll(() => status.textContent()).toBe("Unsaved changes");
      await token.fill("");
      await expect
        .poll(() => detail.getByRole("status").filter({ hasText: "Unsaved changes" }).count())
        .toBe(0);
      expect(await gateway.getRequests("config.patch")).toHaveLength(0);

      await token.fill(PARTIAL);
      await gateway.deferNext("config.patch");
      await detail.getByRole("button", { name: "Save", exact: true }).click();
      const request = await gateway.waitForRequest("config.patch");
      expect(JSON.parse((request.params as { raw: string }).raw)).toEqual({
        channels: { telegram: { botToken: PARTIAL } },
      });
      await gateway.resolveDeferred("config.patch", {
        ok: true,
        config: storedConfig,
        hash: "channel-config-2",
      });
      await expect.poll(() => status.textContent()).toBe("Saved");
    });
  });

  it("keeps a stored token read-only when the file holds a template", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page, templateSnapshot);
      expect(await token.getAttribute("readonly")).not.toBeNull();
      await token.click();
      await page.keyboard.type(PARTIAL);
      expect(await token.inputValue()).toBe("");
      expect(await detail.getByRole("status").filter({ hasText: "Unsaved changes" }).count()).toBe(
        0,
      );
      expect(await gateway.getRequests("config.patch")).toHaveLength(0);
    });
  });

  it("keeps the edit when Save fails, and discards it only when asked", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page);
      await token.fill(PARTIAL);
      await gateway.deferNext("config.patch");
      await detail.getByRole("button", { name: "Save", exact: true }).click();
      await gateway.waitForRequest("config.patch");
      await gateway.rejectDeferred("config.patch", {
        code: "INVALID_REQUEST",
        message: "Bot token format is invalid",
      });
      await expect.poll(() => detail.getByRole("alert").textContent()).toContain("invalid");
      expect(await token.inputValue()).toBe(PARTIAL);
      expect(await detail.getByRole("status").textContent()).toBe("Unsaved changes");
      expect(await gateway.getRequests("config.set")).toHaveLength(0);

      // Discard in the footer drops the edit and what its rejected Save reported, in place.
      await detail.getByRole("button", { name: "Discard", exact: true }).click();
      await expect.poll(() => detail.getByRole("alert").count()).toBe(0);
      expect(await detail.isVisible()).toBe(true);
      expect(await token.inputValue()).not.toBe(PARTIAL);
      expect(await detail.getByRole("status").count()).toBe(0);
      expect(await detail.getByRole("button", { name: "Save", exact: true }).count()).toBe(0);
      await detail.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => detail.count()).toBe(0);
    });
  });
});
