import { readFile } from "node:fs/promises";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  DEFAULT_BACKGROUND_PREFERENCE,
  type BackgroundPreference,
} from "../../../packages/gateway-protocol/src/schema/background-preferences.ts";
import type { UserBackgroundAsset } from "../../../packages/gateway-protocol/src/schema/users-background.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
  waitForControlUiSettingsTakeover,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { configResponse } from "./appearance-prefs.test-support.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI personal backgrounds" });
const sectionSelector = "#settings-appearance-background";
const profileId = "background-demo";
const assetId = "private-background-demo";
const desktop = { width: 1280, height: 900 };
const largeDesktop = { width: 1440, height: 1000 };
const backgroundImage = "openclaw-session-background .session-background__image";
const chatImage = ".sidebar-region__background openclaw-session-background img";
const uploadSelector = "[data-background-upload]";
const thumbnailSelector = ".settings-background-option__sample img";
const expectCount = async (page: Page | Locator, selector: string, count: number) =>
  expect(await page.locator(selector).count()).toBe(count);
const expectPlacement = async (page: Page, label: string, checked: boolean) =>
  expect(await placement(page, label).isChecked()).toBe(checked);
const expectNoWrites = async (gateway: MockGatewayControls, methods: string[]) => {
  for (const method of methods) {
    expect(await gateway.getRequests(method)).toEqual([]);
  }
};
const preferenceFor = (kind: "none" | "theme"): BackgroundPreference => ({
  ...DEFAULT_BACKGROUND_PREFERENCE,
  source: { kind },
});
const backgroundReply = (
  asset: UserBackgroundAsset | null,
  preference: BackgroundPreference | null,
) => ({ status: "ok", asset, preference });
const preferenceReply = (entries: Record<string, unknown>) => ({ status: "ok", entries });
async function installBackground(
  page: Page,
  preference: BackgroundPreference | null,
  overrides: Parameters<typeof installMockGateway>[1] = {},
  asset: UserBackgroundAsset | null = null,
) {
  return installMockGateway(page, {
    presenceUsers,
    ...overrides,
    methodResponses: {
      "config.get": configResponse({}, "personal-background"),
      "users.prefs.get": preferenceReply(preference ? { "ui.background": preference } : {}),
      "users.background.get": backgroundReply(asset, preference),
      ...overrides.methodResponses,
    },
  });
}
async function visitAppearance(page: Page, waitForTakeover = false) {
  await page.goto(suite.server.baseUrl + "settings/appearance");
  if (waitForTakeover) {
    await waitForControlUiSettingsTakeover(page);
  }
  const section = page.locator(sectionSelector);
  await section.scrollIntoViewIfNeeded();
  return section;
}

function placement(page: Page, label: string): Locator {
  return page
    .locator(sectionSelector)
    .locator(".settings-row")
    .filter({
      has: page.locator(".settings-row__title", { hasText: label }),
    })
    .getByRole("switch");
}

const source = (scope: Page | Locator, kind: string) =>
  scope.locator(`[data-background-source="${kind}"]`);
const expectSelected = (scope: Page | Locator, kind: string) =>
  expect.poll(() => source(scope, kind).getAttribute("aria-pressed")).toBe("true");
const presenceUsers = [{ id: profileId, name: "Background demo", self: true }];
const backgroundMethods = [
  "users.background.get",
  "users.background.upload",
  "users.background.remove",
];
function imageAsset(jpeg: Buffer): UserBackgroundAsset {
  return { assetId, width: 2, height: 2, mime: "image/jpeg", byteLength: jpeg.length };
}
async function uploadImage(page: Page, section: Locator, name: string, buffer: Buffer) {
  const chooser = page.waitForEvent("filechooser");
  await section.locator(uploadSelector).click();
  await (await chooser).setFiles({ name, mimeType: "image/png", buffer });
}
async function openRoute(page: Page, routePath: string, routeId: "new-session" | "chat") {
  await page.goto(suite.server.baseUrl + routePath);
  await waitForControlUiRoute(page, { routeId });
}

async function imageFixture(page: Page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Canvas unavailable for image fixture");
    }
    context.fillStyle = "#18568a";
    context.fillRect(0, 0, 2, 2);
    return {
      png: canvas.toDataURL("image/png").split(",")[1]!,
      jpeg: canvas.toDataURL("image/jpeg", 0.85).split(",")[1]!,
    };
  });
  return {
    png: Buffer.from(encoded.png, "base64"),
    jpeg: Buffer.from(encoded.jpeg, "base64"),
  };
}

async function updateSnapshot(
  gateway: MockGatewayControls,
  preference: BackgroundPreference | null,
  asset: UserBackgroundAsset | null,
  mode: "light" | "dark" | null,
  theme = "claw",
) {
  await gateway.setMethodResponse(
    "users.prefs.get",
    preferenceReply({
      "ui.theme": theme,
      ...(mode ? { "ui.themeMode": mode } : {}),
      ...(preference ? { "ui.background": preference } : {}),
    }),
  );
  await gateway.setMethodResponse("users.background.get", backgroundReply(asset, preference));
}

async function changePreference(
  page: Page,
  gateway: MockGatewayControls,
  action: () => Promise<unknown>,
  preference: BackgroundPreference,
  expectedPreference: BackgroundPreference | null = null,
  asset: UserBackgroundAsset | null = null,
  mode: "light" | "dark" = "light",
) {
  const after = (await gateway.getRequests("users.prefs.set")).length;
  const params = {
    entries: { "ui.background": preference },
    expectedEntries: { "ui.background": expectedPreference },
  };
  // The fixture only commits an exact CAS match, as the real preference owner does.
  await gateway.setMethodResponse("users.prefs.set", {
    cases: [{ match: params, response: { status: "ok" } }, { response: { status: "conflict" } }],
  });
  await gateway.deferNext("users.prefs.set", params, { exactParams: true });
  await action();
  const request = await gateway.waitForRequest("users.prefs.set", { after });
  expect(request.params).toEqual(params);
  await updateSnapshot(gateway, preference, asset, mode);
  // Successful writes are readable before the Gateway acknowledges the commit.
  await gateway.resolveDeferred("users.prefs.set");
  await expect.poll(() => page.locator(uploadSelector).isEnabled()).toBe(true);
}

suite.define(() => {
  it("keeps the loaded photo painted when switching to a new or retained session", () =>
    suite.withPage({ viewport: desktop, colorScheme: "dark" }, async ({ page }) => {
      const keys = ["agent:main:design", "agent:main:notes"] as const;
      const sessions = keys.map((key, i) => ({
        key,
        kind: "direct",
        label: ["Design review", "Field notes"][i],
        updatedAt: Date.now() - i,
      }));
      await installBackground(
        page,
        {
          ...DEFAULT_BACKGROUND_PREFERENCE,
          source: { kind: "custom", assetId },
          showInSessions: true,
          visibility: 1,
          presentation: "full-bleed",
        },
        {
          sessionKey: keys[0],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "users.prefs.get",
            ...backgroundMethods,
          ],
          historyMessages: [
            chatMessage("user", "What should we check next?"),
            chatMessage("assistant", "Let’s compare the two views side by side."),
          ],
          methodResponses: {
            "sessions.list": { ts: 1, path: "", count: sessions.length, sessions, defaults: {} },
          },
        },
      );
      const jpeg = await readFile(
        new URL("../../../test/fixtures/media/roof-camera-sky.jpg", import.meta.url),
      );
      let reads = 0;
      await page.route("**/__openclaw__/users/background/*", (route) => {
        reads++;
        // A warm session switch must not depend on another network response.
        return route.fulfill(
          reads === 1 ? { contentType: "image/jpeg", body: jpeg } : { status: 503 },
        );
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, keys[0]));
      const photo = page.locator(`${chatImage}:visible`);
      await photo.evaluate((node) => (node as HTMLImageElement).decode());
      const src = await photo.getAttribute("src");
      const sample = await page.evaluateHandle((selector) => {
        let blank = 0;
        let frame = 0;
        const sampleFrame = () => {
          if (
            ![...document.querySelectorAll<HTMLImageElement>(selector)].some(
              (img) => img.checkVisibility({ opacityProperty: true }) && img.naturalWidth > 0,
            )
          ) {
            blank++;
          }
          frame = requestAnimationFrame(sampleFrame);
        };
        sampleFrame();
        return () => {
          cancelAnimationFrame(frame);
          return blank;
        };
      }, chatImage);
      for (const key of [keys[1], keys[0]]) {
        await page.locator(`.sidebar-recent-session[data-session-key="${key}"] a`).click();
        await expect
          .poll(() =>
            page
              .locator('openclaw-chat-pane[aria-hidden="false"]')
              .evaluate((el) => (el as HTMLElement & { sessionKey: string }).sessionKey),
          )
          .toBe(key);
        if (key === keys[1]) {
          await page.screenshot({ path: `${suite.artifactDir}/session-switch.png` });
        }
        expect(reads).toBe(1);
        expect(await photo.getAttribute("src")).toBe(src);
      }
      expect(await sample.evaluate((stop) => stop())).toBe(0);
    }));

  it("uses private upload controls and independent placements without covering the transcript", () =>
    suite.withPage(
      { colorScheme: "light", locale: "en-US", viewport: largeDesktop },
      async ({ page }) => {
        const gateway = await installBackground(page, null, {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "users.prefs.get",
            "users.prefs.set",
            ...backgroundMethods,
          ],
          historyMessages: [
            chatMessage("assistant", "## A readable conversation\n\nText.\n\n- Item."),
          ],
          methodResponses: {
            "config.get": configResponse({ themeMode: "light" }, "personal-background"),
            "users.prefs.get": preferenceReply({ "ui.theme": "claw", "ui.themeMode": "light" }),
            "users.prefs.set": { status: "ok" },
          },
        });
        const section = await visitAppearance(page, true);
        await gateway.waitForRequest("users.background.get");
        expect(await section.locator("[data-background-source]").count()).toBe(3);
        await expectSelected(section, "none");

        const image = await imageFixture(page);
        const asset = imageAsset(image.jpeg);
        const reads: string[] = [];
        await page.route("**/__openclaw__/users/background/*", async (route) => {
          reads.push(route.request().url());
          await route.fulfill({
            status: 200,
            contentType: "image/jpeg",
            body: image.jpeg,
            headers: { "Cache-Control": "private, no-store" },
          });
        });
        let preference: BackgroundPreference = {
          source: { kind: "custom", assetId },
          showOnNewSession: true,
          showInSessions: false,
          visibility: 0.5,
        };
        await gateway.deferNext("users.background.upload");
        const priorWrites = (await gateway.getRequests("users.prefs.set")).length;
        await uploadImage(page, section, "background.png", image.png);
        const upload = await gateway.waitForRequest("users.background.upload");
        expect(upload.params).toEqual({
          expectedAssetId: null,
          expectedPreference: null,
          imageBase64: image.png.toString("base64"),
        });
        await updateSnapshot(gateway, preference, asset, "light");
        await gateway.resolveDeferred(
          "users.background.upload",
          backgroundReply(asset, preference),
        );
        await expect.poll(() => section.locator("[data-background-upload]").isEnabled()).toBe(true);
        await expectSelected(section, "custom");
        expect((await gateway.getRequests("users.prefs.set")).length).toBe(priorWrites);
        await expectPlacement(page, "New session page", true);
        await expectPlacement(page, "Sessions", false);
        await expect
          .poll(() =>
            section
              .locator(thumbnailSelector)
              .evaluate(
                (element) =>
                  element instanceof HTMLImageElement &&
                  element.complete &&
                  element.naturalWidth > 0,
              ),
          )
          .toBe(true);

        await openRoute(page, "new", "new-session");
        await page.locator(".new-session-page openclaw-session-background img").waitFor();
        reads.length = 0;
        await page.goto(suite.server.baseUrl + "chat");
        await page.getByText("A readable conversation", { exact: true }).waitFor();
        await expectCount(page, chatImage, 0);
        expect(reads).toEqual([]);
        await visitAppearance(page);
        const change = async (
          action: () => Promise<unknown>,
          patch: Partial<BackgroundPreference>,
        ) => {
          const previous = preference;
          preference = { ...preference, ...patch };
          await changePreference(page, gateway, action, preference, previous, asset);
        };
        await change(() => placement(page, "Sessions").click(), { showInSessions: true });
        await expectPlacement(page, "New session page", true);
        await change(() => placement(page, "New session page").click(), {
          showOnNewSession: false,
          visibility: 0.5,
        });
        await expectPlacement(page, "Sessions", true);
        await openRoute(page, "new", "new-session");
        await expectCount(page, ".new-session-page openclaw-session-background img", 0);
        await visitAppearance(page);

        await change(() => source(section, "none").click(), { source: { kind: "none" } });
        await gateway.deferNext("themes.set", { id: "tide" });
        await page.locator(".settings-theme-card--tide").click();
        await gateway.waitForRequest("themes.set", { match: { id: "tide" } });
        await updateSnapshot(gateway, preference, asset, "light", "tide");
        await gateway.resolveDeferred("themes.set");
        await expect.poll(() => page.locator("html").getAttribute("data-theme")).toBe("tide-light");
        await expectSelected(section, "none");
        for (const [label, mode] of [
          ["Dark", "dark"],
          // Selecting the inherited Light mode clears its profile override.
          ["Light", null],
        ] as const) {
          const match = { mode };
          await gateway.deferNext("themes.set", match, { exactParams: true });
          await page.getByRole("radio", { name: label, exact: true }).click();
          await gateway.waitForRequest("themes.set", { match, exactParams: true });
          await updateSnapshot(gateway, preference, asset, mode, "tide");
          await gateway.resolveDeferred("themes.set");
          await expect
            .poll(() => page.locator("html").getAttribute("data-theme-mode"))
            .toBe(mode ?? "light");
          await expectSelected(section, "none");
        }
        await page.reload();
        await page.locator(sectionSelector).scrollIntoViewIfNeeded();
        await expectSelected(section, "none");
        await page.goto(suite.server.baseUrl + "chat");
        await page.getByText("A readable conversation", { exact: true }).waitFor();
        await expectCount(page, backgroundImage, 0);
        await expectNoWrites(gateway, ["config.patch"]);
      },
    ));

  it("starts with None and paints theme artwork only after opting in", () =>
    suite.withPage({ viewport: desktop }, async ({ page }) => {
      const gateway = await installBackground(page, null, {
        methodResponses: { "users.prefs.set": { status: "conflict" } },
      });
      await visitAppearance(page, true);
      await gateway.waitForRequest("users.background.get");
      await expectSelected(page, "none");
      const theme = preferenceFor("theme");
      await changePreference(page, gateway, () => source(page, "theme").click(), theme);
      await page.reload();
      await expectSelected(page, "theme");
      await openRoute(page, "new", "new-session");
      const artwork = page.locator(".session-background__image--theme");
      await artwork.waitFor({ state: "visible" });
      expect(await artwork.evaluate((node) => getComputedStyle(node).backgroundImage)).toMatch(
        /claw-light[^/]*.webp/u,
      );
      await visitAppearance(page);
      await changePreference(
        page,
        gateway,
        () => source(page, "none").click(),
        preferenceFor("none"),
        theme,
      );
      await openRoute(page, "new", "new-session");
      await expectCount(page, backgroundImage, 0);
    }));

  it.each(["none", "theme"] as const)(
    "refreshes retained-image metadata when another device removes it while %s is selected",
    (kind) =>
      suite.withPage({ viewport: desktop }, async ({ page }) => {
        const image = await imageFixture(page);
        const preference = preferenceFor(kind);
        const asset = imageAsset(image.jpeg);
        const gateway = await installBackground(
          page,
          preference,
          {
            featureMethods: [...defaultControlUiFeatureMethods, ...backgroundMethods],
          },
          asset,
        );
        await page.route("**/__openclaw__/users/background/*", (route) =>
          route.fulfill({ status: 200, contentType: "image/jpeg", body: image.jpeg }),
        );
        const section = await visitAppearance(page, true);
        const thumbnail = section.locator(thumbnailSelector);
        await thumbnail.waitFor();
        const before = (await gateway.getRequests("users.background.get")).length;
        await gateway.setMethodResponse("users.background.get", backgroundReply(null, preference));
        await gateway.emitGatewayEvent("users.prefs.changed", {
          profileId,
          keys: ["ui.background"],
        });
        await expect
          .poll(async () => (await gateway.getRequests("users.background.get")).length)
          .toBeGreaterThan(before);
        await expect.poll(() => thumbnail.count()).toBe(0);
        await expectCount(section, "[data-background-remove]", 0);
        expect(await source(section, kind).getAttribute("aria-pressed")).toBe("true");
        const chooser = page.waitForEvent("filechooser");
        await section.locator('[data-background-source="custom"]').click();
        await (await chooser).setFiles([]);
        await expectNoWrites(gateway, ["users.prefs.set"]);
      }),
  );

  it("keeps an existing background after an upload conflict and exposes recovery", () =>
    suite.withPage({ viewport: desktop }, async ({ page }) => {
      const preference = preferenceFor("none");
      const gateway = await installBackground(page, preference, {
        methodResponses: { "users.background.upload": { status: "conflict" } },
      });
      const section = await visitAppearance(page, true);
      const image = await imageFixture(page);
      await uploadImage(page, section, "replacement.png", image.png);
      await gateway.waitForRequest("users.background.upload");
      await page
        .locator(".app-toast--error[data-active=true]")
        .getByText(
          "Your background changed elsewhere. Check the current selection and try again.",
          {
            exact: true,
          },
        )
        .waitFor({ state: "visible" });
      expect(await source(section, "none").getAttribute("aria-pressed")).toBe("true");
      expect(await section.locator(uploadSelector).isEnabled()).toBe(true);
      await expectNoWrites(gateway, ["users.prefs.set"]);
    }));
});
