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
        allowFrom: { type: "array", uniqueItems: true, items: { type: "string" } },
      }),
    }),
  }),
  {
    "channels.telegram.botToken": { sensitive: true, advanced: false },
    "channels.telegram.textChunkLimit": { advanced: false },
    "channels.telegram.allowFrom.*": { advanced: false },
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

async function openChannels(page: Page, current: Record<string, unknown> = snapshot) {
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
      "channels.status": channelStatus(),
      "wizard.start": wizard.start,
      "wizard.next": wizard.next,
      "channels.pairing.list": emptyPairingSnapshot(),
      "config.get": current,
      "config.schema": schema,
      "config.patch": { ok: true, config, hash: "channel-config" },
    },
  });
  await page.goto(`${suite.server.baseUrl}settings/profile`);
  await page.getByRole("link", { name: "Channels", exact: true }).first().click();
  await page.locator(".channels-item").filter({ hasText: "Telegram" }).first().click();
  const detail = page.locator(".channels-detail");
  const token = detail.locator('input[type="password"]').first();
  await token.waitFor();
  return { gateway, detail, token };
}

/** Answers the unsaved-changes prompt; the dialog behind it has its own Discard and Save. */
async function choose(page: Page, name: "Keep editing" | "Discard" | "Save") {
  await answerConfirmModal(page, /^Save changes to /u, name);
}

function channelStatus(checked = false) {
  const active = { configured: true, running: true, connected: true };
  return {
    ts: Date.now(),
    channelOrder: ["telegram"],
    channelLabels: { telegram: "Telegram" },
    channels: { telegram: checked ? { ...active, probe: { ok: true } } : active },
    channelAccounts: {},
    channelDefaultAccountId: {},
    channelMeta: [{ id: "telegram", label: "Telegram" }],
  };
}

suite.define(() => {
  it("refreshes status after Save but probes only on Check connection", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail } = await openChannels(page);
      const limit = detail.getByRole("spinbutton");
      const check = detail.getByRole("button", { name: "Check connection" });
      const status = detail.getByRole("status");
      await limit.fill("3000");
      const saved = configSnapshot(
        { channels: { telegram: { ...config.channels.telegram, textChunkLimit: 3000 } } },
        "channel-config-2",
        true,
      );
      await gateway.setMethodResponse("config.get", saved);
      await gateway.setMethodResponse("config.patch", {
        ok: true,
        config: saved.config,
        hash: saved.hash,
      });
      const after = await gateway.deferNext("channels.status");
      await detail.getByRole("button", { name: "Save", exact: true }).click();
      const refresh = await gateway.waitForRequest("channels.status", { after });
      expect(refresh.params).toMatchObject({ probe: false });
      await expect.poll(() => status.textContent()).toBe("Saved");
      await limit.fill("2000");
      await gateway.resolveDeferred("channels.status", channelStatus());
      await check.waitFor();
      expect(await status.textContent()).toBe("Unsaved changes");
      expect(await limit.inputValue()).toBe("2000");
      await detail.getByRole("button", { name: "Discard", exact: true }).click();
      await expect.poll(() => limit.inputValue()).toBe("3000");
      await gateway.setMethodResponse("channels.status", channelStatus(true));
      await check.click();
      await detail.getByText("Connection check passed", { exact: true }).waitFor();
      expect((await gateway.getRequests("channels.status")).slice(after)).toMatchObject([
        { params: { probe: false } },
        { params: { probe: true } },
      ]);
    });
  });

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
      await expect.poll(() => detail.count()).toBe(0);
      const editedRow = page.locator(".channels-item").filter({ hasText: "Telegram" }).first();
      expect(await editedRow.textContent()).toContain("Unsaved changes");
      await editedRow.click();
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
    it(`parks edits on ${gesture} and discards them only explicitly`, async () => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const { gateway, detail, token } = await openChannels(page);
        const limit = detail.getByRole("spinbutton");
        await token.fill(PARTIAL);
        await limit.fill("1.5"); // Invalid integer: the native control, not the config draft, owns it.
        const original = await limit.elementHandle();
        const add = detail.locator(".cfg-array button[aria-controls]");
        await add.click();
        const nextEntry = detail.locator("[data-collection-draft-value]");
        await nextEntry.fill("not added yet");
        if (gesture === "Escape") {
          await limit.press("Escape");
        } else {
          await page.mouse.click(12, 450);
        }
        await expect.poll(() => detail.count()).toBe(0);
        const row = page.locator(".channels-item").filter({ hasText: "Telegram" }).first();
        expect(await row.textContent()).toContain("Unsaved changes");
        await row.click();
        expect(await token.inputValue()).toBe(PARTIAL);
        expect(await limit.inputValue()).toBe("1.5");
        expect(await limit.evaluate((el, previous) => el === previous, original)).toBe(true);
        expect(await nextEntry.inputValue()).toBe("not added yet");
        await detail.getByRole("button", { name: "Discard", exact: true }).click();
        expect(await token.inputValue()).toBe("");
        expect(await limit.inputValue()).toBe("");
        expect(await nextEntry.count()).toBe(0);
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        await detail.getByRole("button", { name: "Close", exact: true }).click();
        expect(await row.textContent()).not.toContain("Unsaved changes");
      });
    });
  }

  it.each(["Save", "Discard"] as const)(
    "resolves a rejected save on %s before the follow-up read finishes",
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
          await detail.getByRole("button", { name: "Save", exact: true }).click();
          const patch = await gateway.waitForRequest("config.patch");
          expect(JSON.parse((patch.params as { raw: string }).raw)).toEqual({
            channels: { telegram: { textChunkLimit: 3000 } },
          });
          await gateway.rejectDeferred("config.patch", {
            code: "INVALID_REQUEST",
            message: "Invalid text chunk limit",
          });
          await expect
            .poll(() => detail.getByRole("alert").textContent())
            .toContain("Invalid text chunk limit");
          expect(await limit.inputValue()).toBe("3000");
          const followup = choice === "Save" ? "channels.status" : "config.get";
          const after = await gateway.deferNext(followup);
          if (choice === "Save") {
            await gateway.deferNext("config.patch");
            await close.click();
            await choose(page, "Save");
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
          expect(await gateway.getRequests("config.patch")).toHaveLength(choice === "Save" ? 2 : 1);
        },
      );
    },
  );

  it("asks before Run setup, and starts setup once the edits are saved", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail, token } = await openChannels(page);
      await token.fill(PARTIAL);
      await detail.getByRole("button", { name: "Close", exact: true }).click();
      // Starting a different channel's setup must still protect the parked Telegram draft.
      const runSetup = page.getByRole("button", { name: /^Set up Slack$/iu });
      await runSetup.click();
      await choose(page, "Keep editing");
      expect(
        await page.locator(".channels-item").filter({ hasText: "Telegram" }).first().textContent(),
      ).toContain("Unsaved changes");
      expect(await gateway.getRequests("wizard.start")).toHaveLength(0);

      const after = await gateway.deferNext("channels.status");
      await runSetup.click();
      await choose(page, "Save");
      const request = await gateway.waitForRequest("config.patch");
      expect(JSON.parse((request.params as { raw: string }).raw)).toEqual({
        channels: { telegram: { botToken: PARTIAL } },
      });
      await gateway.waitForRequest("channels.status", { after });
      await gateway.waitForRequest("wizard.start");
      await page.locator(".channels-wizard").waitFor();
      await gateway.resolveDeferred("channels.status", channelStatus());
      expect(await detail.count()).toBe(0);
    });
  });

  it("shows the shared error toast when Run setup was refused before it started", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { gateway, detail } = await openChannels(page);
      const before = await gateway.deferNext("wizard.start");
      await detail.getByRole("button", { name: "Run setup", exact: true }).click();
      await gateway.waitForRequest("wizard.start", { after: before });
      const wizard = page.locator(".channels-wizard");
      await wizard.waitFor();
      await gateway.rejectDeferred("wizard.start", {
        code: "UNAVAILABLE",
        message: "The server could not start the request within 30 seconds. Please try again.",
        retryable: true,
        details: { reason: "request-start-timeout" },
      });

      const toast = page.locator('openclaw-toast-host .app-toast[role="alert"]');
      await toast.waitFor({ timeout: 4_000 });
      expect(await toast.locator(".app-toast__message").textContent()).toBe(
        "The server could not start the request within 30 seconds.",
      );
      expect(await toast.locator(".app-toast__description").textContent()).toBe(
        "Please try again.",
      );
      await wizard.waitFor({ state: "hidden" });
      expect(await toast.count()).toBe(1);
      expect(await gateway.getRequests("wizard.start")).toHaveLength(1);
      expect(await gateway.getRequests("wizard.cancel")).toHaveLength(0);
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
