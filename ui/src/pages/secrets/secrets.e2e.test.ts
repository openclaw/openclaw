import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { SecretStoreEntry } from "../../../../packages/gateway-protocol/src/index.js";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";
import { evaluateControlUiContext } from "../../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
} from "../../test-helpers/control-ui-e2e.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI team secrets mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

function entry(name: string, content: string | string[]): SecretStoreEntry {
  return {
    name,
    scopeKind: "team",
    scopeId: "",
    createdAtMs: 1_786_352_400_000,
    updatedAtMs: 1_786_352_400_000,
    ...(typeof content === "string"
      ? { kind: "env", value: content }
      : { kind: "secret", allowedHosts: content }),
  };
}
const envEntry = entry("SERVICE_URL", "https://service.test");
const secretEntry = entry("SERVICE_API_KEY", ["api.example.com"]);
const longNameSecretEntry = {
  ...secretEntry,
  name: "EXAMPLE_PARTNER_CALENDAR_ICS_PRODUCTION_ACCESS_TOKEN",
};

async function tableBodyContrast(page: Page): Promise<number> {
  return await page
    .locator(".secrets-store__value")
    .first()
    .evaluate((element) => {
      const parse = (value: string) =>
        (value.match(/[\d.]+/gu) ?? []).slice(0, 3).map((channel) => Number(channel) / 255);
      const luminance = (channels: number[]) =>
        channels.reduce((sum, channel, index) => {
          const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          return sum + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0);
        }, 0);
      const group = element.closest(".settings-group");
      if (!group) {
        throw new Error("Missing settings group for contrast measurement");
      }
      const foreground = luminance(parse(getComputedStyle(element).color));
      const background = luminance(parse(getComputedStyle(group).backgroundColor));
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
}

const gatewayIdentity = (page: Page) =>
  evaluateControlUiContext(page, ({ gateway }) => ({
    clientInstanceId: gateway.snapshot.client?.instanceId,
    gatewayUrl: gateway.connection.gatewayUrl,
    phase: gateway.snapshot.phase,
  }));

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
const field = (scope: Locator, name: string) => scope.getByLabel(name, { exact: true });
const bulkValue = (scope: Locator) => scope.getByRole("textbox", { name: "Value", exact: true });
const modal = (page: Page, label: string) =>
  page.locator(`openclaw-modal-dialog[label="${label}"]`);
const notice = (page: Page, text: string | RegExp) =>
  page.getByRole("status").getByText(text).waitFor();
const openSecrets = (page: Page) => page.goto(`${suite.server.baseUrl}settings/secrets`);
const saved = { ok: true, reloaded: false };

async function openStore(
  page: Page,
  responses: {
    list: unknown;
    set?: unknown;
    delete?: unknown;
    import?: unknown;
    allowedHosts?: unknown;
  },
  advertisedOnly: string[] = [],
) {
  const methodResponses = Object.fromEntries(
    Object.entries(responses).map(([method, response]) => [`secrets.store.${method}`, response]),
  );
  const gateway = await installMockGateway(page, {
    featureMethods: [...Object.keys(methodResponses), ...advertisedOnly],
    methodResponses,
  });
  await openSecrets(page);
  return gateway;
}

async function openDialog(page: Page, label: string, title = label) {
  await button(page, label).click();
  return modal(page, title);
}

async function rowAction(page: Page, name: string, action: "edit" | "hosts" | "delete") {
  const row = page.getByRole("listitem", { name: new RegExp(name, "u") });
  await button(row, `Actions: ${name}`).click();
  await row.locator(`.oc-menu-item[data-value="${action}"]`).click();
  return row;
}

suite.define(() => {
  it.each([false, true])("keeps narrow row actions visible (touch: %s)", async (hasTouch) => {
    await suite.withPage({ viewport: { width: 1000, height: 900 }, hasTouch }, async ({ page }) => {
      await openStore(page, { list: { entries: [secretEntry] } }, [
        "secrets.store.set",
        "secrets.store.delete",
      ]);
      const row = page.getByRole("listitem", { name: secretEntry.name });
      const trigger = row.getByRole("button", { name: `Actions: ${secretEntry.name}` });
      await trigger.waitFor({ state: "visible" });
      await row.hover();
      await page.evaluate(() => document.fonts.ready);
      const [buttonBox, tableBox] = await Promise.all([
        trigger.boundingBox(),
        page.locator(".secrets-store__list").boundingBox(),
      ]);
      if (!buttonBox || !tableBox) {
        throw new Error("Expected row actions and table to have layout boxes");
      }
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(tableBox.x + tableBox.width);
    });
  });

  it.each([
    { width: 1440, height: 900, phone: false },
    { width: 390, height: 844, phone: true },
  ])("contains long secret names (phone: $phone)", async ({ width, height, phone }) => {
    await suite.withPage({ viewport: { width, height } }, async ({ page }) => {
      await openStore(page, { list: { entries: [longNameSecretEntry] } });
      const row = page.getByRole("listitem", { name: longNameSecretEntry.name });
      const name = row.locator(".secrets-store__name");
      expect(await name.textContent()).toBe(longNameSecretEntry.name);
      const layout = await name.evaluate((element) => {
        const style = getComputedStyle(element);
        const text = document.createRange();
        text.selectNodeContents(element);
        return {
          overflowX: style.overflowX,
          textOverflow: style.textOverflow,
          overflowWrap: style.overflowWrap,
          whiteSpace: style.whiteSpace,
          fitsHorizontally: element.scrollWidth <= element.clientWidth,
          wraps: text.getClientRects().length > 1,
        };
      });
      expect(layout).toMatchObject(
        phone
          ? { overflowWrap: "anywhere", fitsHorizontally: true, wraps: true }
          : { overflowWrap: "anywhere", fitsHorizontally: true },
      );
      if (phone) {
        for (const selector of ["html", ".secrets-store__list"]) {
          const fits = await page.locator(selector).evaluate((element) => {
            const box = element.getBoundingClientRect();
            return (
              element.scrollWidth <= element.clientWidth &&
              box.left >= 0 &&
              box.right <= window.innerWidth
            );
          });
          expect(fits, `${selector} stays inside the phone viewport`).toBe(true);
        }
      }
    });
  });

  it.each([390, 820, 1180, 1440])(
    "keeps an environment value readable beside its updater at %i px",
    async (width) => {
      await suite.withPage(
        {
          viewport: {
            width,
            height: width === 390 ? 844 : width === 820 ? 1180 : width === 1180 ? 820 : 900,
          },
          hasTouch: true,
        },
        async ({ page }) => {
          await page.addInitScript(
            (key) => localStorage.setItem(key, JSON.stringify({ textScale: 140 })),
            controlUiBundledSettingsStorageKey(suite.server.baseUrl),
          );
          const region = {
            ...entry("ATLAS_WORKSPACE_AUTOMATION_REGION", "eu-central-1"),
            updatedBy: "atlas.workspace.automation.service.account@example.invalid",
          };
          await openStore(page, { list: { entries: [region] } }, ["secrets.store.set"]);
          const row = page.getByRole("listitem", { name: region.name });
          const value = row.locator(".secrets-store__value");
          await value.waitFor({ state: "attached" });
          await page.evaluate(() => document.fonts.ready);
          const fits = await value.evaluate(
            (el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1,
          );
          expect(fits, "the full short environment value is painted").toBe(true);
          const name = row.locator(".secrets-store__env-name");
          expect(await name.textContent()).toBe(region.name);
          expect(await name.locator("span").last().textContent()).toBe("_REGION");
          const attribution = row.locator(".secrets-store__attribution");
          expect(
            await attribution.locator("time").evaluate((el) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top)))
                .size;
            }),
          ).toBe(1);
          await attribution.locator("summary").press("Enter");
          // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- innerText proves the rendered visible text.
          expect(await attribution.locator(":scope > span").innerText()).toContain(
            region.updatedBy,
          );
          await attribution.locator("summary").press("Enter");
          await button(row, "Actions: " + region.name).tap();
          await row.locator('.oc-menu-item[data-value="edit"]').click();
          expect(await field(modal(page, "Edit secret"), "Value").inputValue()).toBe(
            "eu-central-1",
          );
        },
      );
    },
  );

  it("validates and saves protected, environment, host-only, and atomic bulk entries", async () => {
    await suite.withPage({ colorScheme: "dark" }, async ({ page }) => {
      const gateway = await openStore(page, {
        list: { entries: [envEntry, secretEntry], ownerId: "e2e-owner-1" },
        set: { sequence: [{ ok: true, reloaded: true, warningCount: 2 }, saved] },
        import: saved,
        allowedHosts: saved,
      });
      expect(await tableBodyContrast(page)).toBeGreaterThanOrEqual(9.5);

      async function reject(dialog: Locator, text = "Enter a value.", saveLabel = "Save") {
        // Complete the modal's opening transition before submitting its form.
        await dialog.locator('dialog[data-phase="open"]').waitFor();
        await button(dialog, saveLabel).click();
        await dialog.getByRole("alert").getByText(text).waitFor();
        expect(await gateway.getRequests("secrets.store.set")).toHaveLength(0);
        expect(await gateway.getRequests("secrets.store.import")).toHaveLength(0);
        await button(dialog, "Cancel").click();
      }
      await rowAction(page, "SERVICE_API_KEY", "edit");
      await reject(modal(page, "Replace secret value"));

      await rowAction(page, "SERVICE_API_KEY", "hosts");
      const hostsDialog = modal(page, "Edit allowed hosts");
      await hostsDialog.locator('dialog[data-phase="open"]').waitFor();
      await hostsDialog.locator('textarea[name="allowed-hosts"]').fill("hooks.example.com");
      await button(hostsDialog, "Save").click();
      await notice(page, "Updated allowed hosts for SERVICE_API_KEY.");

      const protectedBulk = await openDialog(page, "Bulk add");
      await bulkValue(protectedBulk).fill("EMPTY_API_KEY=\nEMPTY_ENV=");
      await protectedBulk.getByText("1 protected secret detected").waitFor();
      await reject(
        protectedBulk,
        "EMPTY_API_KEY: Enter a value.",
        "Save 1 protected and 1 agent-readable entries",
      );

      const invalidName = await openDialog(page, "Add", "Add secret");
      await field(invalidName, "Name").fill("A".repeat(129));
      await reject(
        invalidName,
        "Use 1–128 characters: start with A–Z, then use A–Z, 0–9, or underscores.",
      );

      const pemValue = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
      const secret = await openDialog(page, "Add", "Add secret");
      await field(secret, "Name").fill("SERVICE_API_KEY");
      const valueInput = field(secret, "Value");
      await valueInput.fill(pemValue);
      await secret.locator("[data-sensitive-mask]").waitFor({ state: "visible" });
      expect(await secret.locator("[data-sensitive-mask-text]").textContent()).toBe(
        `${"*".repeat(27)}\n***\n${"*".repeat(25)}`,
      );
      await secret.locator(".oc-sensitive-toggle").click();
      await secret.locator("[data-sensitive-mask]").waitFor({ state: "hidden" });
      expect(await valueInput.inputValue()).toBe(pemValue);
      await secret.locator(".oc-sensitive-toggle").click();
      await secret.locator("[data-sensitive-mask]").waitFor({ state: "visible" });
      expect(await valueInput.inputValue()).toBe(pemValue);

      await page.emulateMedia({ forcedColors: "active" });
      expect(
        await secret
          .locator("[data-sensitive-mask]")
          .evaluate((el) => getComputedStyle(el).display),
      ).toBe("flex");
      expect(await valueInput.evaluate((el) => getComputedStyle(el).color)).toBe(
        "rgba(0, 0, 0, 0)",
      );
      await secret.locator(".oc-sensitive-toggle").click();
      await secret.locator("[data-sensitive-mask]").waitFor({ state: "hidden" });
      expect(await valueInput.evaluate((el) => getComputedStyle(el).color)).not.toBe(
        "rgba(0, 0, 0, 0)",
      );
      await secret.locator(".oc-sensitive-toggle").click();
      await secret.locator("[data-sensitive-mask]").waitFor({ state: "visible" });
      await page.emulateMedia({ forcedColors: "none" });
      await secret.locator('textarea[name="allowed-hosts"]').fill("api.example.com");
      await field(secret, "Name").press("Enter");
      await notice(
        page,
        "Saved SERVICE_API_KEY as Protected secret. Add a SecretRef or enable destination-bound Gateway egress to use it. Runtime warnings: 2.",
      );
      expect(await page.content()).not.toContain("BEGIN PRIVATE KEY");

      const addEnv = await openDialog(page, "Add", "Add secret");
      await field(addEnv, "Name").fill("EMPTY_ENV");
      await addEnv.getByText(/The agent can print, transmit, or persist it/u).waitFor();
      await button(addEnv, "Save").click();
      await notice(
        page,
        "Saved EMPTY_ENV as Agent-readable environment. It is available to Gateway-hosted agent commands from the next reply.",
      );

      const envBulk = await openDialog(page, "Bulk add");
      await bulkValue(envBulk).fill("EMPTY_BULK_ENV=");
      await envBulk.getByText("0 protected secrets detected").waitFor();
      await bulkValue(envBulk).fill('BULK_PRIVATE_KEY="line one\nline two"\nEMPTY_BULK_ENV=');
      await envBulk.getByText("1 protected secret detected").waitFor();
      await button(envBulk, "Save 1 protected and 1 agent-readable entries").click();
      await notice(
        page,
        "Entries saved: 2 (1 protected, 1 agent-readable). Protected secrets need a SecretRef or enabled destination-bound Gateway egress; agent-readable environment values reach Gateway-hosted agent commands from the next reply.",
      );

      expect((await gateway.getRequests("secrets.store.set")).map(({ params }) => params)).toEqual([
        {
          name: "SERVICE_API_KEY",
          value: pemValue,
          kind: "secret",
          allowedHosts: ["api.example.com"],
        },
        { name: "EMPTY_ENV", value: "", kind: "env" },
      ]);
      expect(
        (await gateway.getRequests("secrets.store.allowedHosts")).map(({ params }) => params),
      ).toEqual([
        {
          expectedOwnerId: "e2e-owner-1",
          name: "SERVICE_API_KEY",
          allowedHosts: ["hooks.example.com"],
        },
      ]);
      expect(
        (await gateway.getRequests("secrets.store.import")).map(({ params }) => params),
      ).toEqual([
        {
          expectedOwnerId: "e2e-owner-1",
          inheritExistingKind: true,
          entries: [
            { name: "BULK_PRIVATE_KEY", value: "line one\nline two", kind: "secret" },
            { name: "EMPTY_BULK_ENV", value: "", kind: "env" },
          ],
        },
      ]);
    });
  });

  it("reports atomic import errors without falling back to secrets.store.set", async () => {
    await suite.withPage({}, async ({ page }) => {
      const savedEntry = entry("AUDIT_URL", "https://service.example.test");
      const gateway = await openStore(
        page,
        {
          list: {
            sequence: [[], [savedEntry], [savedEntry]].map((entries) => ({
              entries,
              ownerId: "e2e-owner-1",
            })),
          },
          import: {
            __mockError: {
              code: "UNAVAILABLE",
              message:
                "Secret store entry was saved, but post-write runtime refresh failed. Resolve provider errors and retry secrets.reload.",
            },
          },
        },
        ["secrets.store.set"],
      );
      const dialog = await openDialog(page, "Bulk add");
      await dialog.locator('dialog[data-phase="open"]').waitFor();
      await bulkValue(dialog).fill("AUDIT_URL=https://service.example.test");
      await button(dialog, "Save 1 agent-readable entry").click();
      const failure = dialog.getByRole("alert");
      await failure.waitFor();
      expect(await failure.textContent()).toContain("entry was saved");
      expect(await page.getByRole("listitem", { name: "AUDIT_URL", exact: true }).count()).toBe(1);
      await button(dialog, "Cancel").click();
      await button(page, "Retry").click();
      await page.getByRole("listitem", { name: "AUDIT_URL", exact: true }).waitFor();
      expect(await gateway.getRequests("secrets.store.import")).toHaveLength(1);
      expect(await gateway.getRequests("secrets.store.set")).toHaveLength(0);
      expect(await gateway.getRequests("secrets.store.list")).toHaveLength(3);
    });
  });

  it("disables Bulk add until secrets.store.list resolves with a nonempty ownerId and recovers via Retry", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [
          "secrets.store.list",
          "secrets.store.set",
          "secrets.store.import",
          "secrets.store.allowedHosts",
        ],
        heldMethods: ["secrets.store.list"],
        methodResponses: {
          "secrets.store.list": { entries: [envEntry], ownerId: "e2e-owner-retry" },
          "secrets.store.import": saved,
        },
      });
      await openSecrets(page);
      await gateway.waitForRequest("secrets.store.list");

      const bulkBtn = button(page, "Bulk add");
      await expect.poll(() => bulkBtn.isDisabled()).toBe(true);

      await gateway.rejectDeferred("secrets.store.list", {
        message: "Initial inventory unavailable",
      });
      await page.getByRole("alert").getByText("Initial inventory unavailable").waitFor();
      expect(await bulkBtn.isDisabled()).toBe(true);
      expect(await gateway.getRequests("secrets.store.import")).toHaveLength(0);

      await button(page, "Retry").click();
      await page.getByRole("listitem", { name: envEntry.name, exact: true }).waitFor();
      await expect.poll(() => bulkBtn.isDisabled()).toBe(false);

      const bulkDialog = await openDialog(page, "Bulk add");
      await bulkDialog.locator('dialog[data-phase="open"]').waitFor();
      await bulkValue(bulkDialog).fill("PUBLIC_REGION=eu-central-1");
      await button(bulkDialog, "Save 1 agent-readable entry").click();
      await notice(page, /Entries saved: 1 \(0 protected, 1 agent-readable\)/u);
      expect(
        (await gateway.getRequests("secrets.store.import")).map(({ params }) => params),
      ).toEqual([
        {
          expectedOwnerId: "e2e-owner-retry",
          inheritExistingKind: true,
          entries: [{ name: "PUBLIC_REGION", value: "eu-central-1", kind: "env" }],
        },
      ]);
    });
  });

  it.each([false, true])(
    "handles confirmed deletion after reconnect (replace client: %s)",
    async (replace) => {
      await suite.withPage({}, async ({ page }) => {
        const gateway = await openStore(page, {
          list: { sequence: [[envEntry], [envEntry], []].map((entries) => ({ entries })) },
          delete: saved,
        });
        const deletions = () => gateway.getRequests("secrets.store.delete");
        const entryRow = await rowAction(page, "SERVICE_URL", "delete");
        const confirmation = modal(page, "Delete SERVICE_URL?");
        await confirmation.getByText("Delete SERVICE_URL?", { exact: true }).waitFor();
        const original = await gatewayIdentity(page);
        expect(original.clientInstanceId).toBeDefined();
        const listCount = (await gateway.getRequests("secrets.store.list")).length;
        if (replace) {
          await evaluateControlUiContext(page, (context) => {
            context.gateway.connect({ token: "replacement-secret-delete-proof" });
          });
        } else {
          await gateway.closeLatest(1012, "secret delete confirmation reconnect proof");
        }
        await expect
          .poll(async () => (await gateway.getRequests("secrets.store.list")).length)
          .toBeGreaterThan(listCount);
        await expect
          .poll(() => gatewayIdentity(page))
          .toMatchObject({
            gatewayUrl: original.gatewayUrl,
            phase: "connected",
            ...(replace ? {} : { clientInstanceId: original.clientInstanceId }),
          });
        if (replace) {
          expect((await gatewayIdentity(page)).clientInstanceId).not.toBe(
            original.clientInstanceId,
          );
          await expect.poll(() => button(entryRow, "Actions: SERVICE_URL").isEnabled()).toBe(true);
        }
        await button(confirmation, "Delete").click();
        if (replace) {
          await page
            .getByRole("alert")
            .getByText("Couldn’t delete the secret. Reload the list and try again.", {
              exact: true,
            })
            .waitFor();
          expect(await deletions()).toHaveLength(0);
          await entryRow.waitFor();
        } else {
          await expect.poll(async () => (await deletions()).length).toBe(1);
          await expect.poll(() => entryRow.count()).toBe(0);
          await notice(page, "Deleted SERVICE_URL.");
        }
      });
    },
  );
});
