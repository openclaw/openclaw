import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { NativeDeviceSettingsSnapshot } from "../app/native-device-settings.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createIosNativeDeviceSettingsSnapshot,
  createNativeDeviceSettingsSnapshot,
  createTauriDeviceSettingsSnapshot,
} from "../test-helpers/native-device-settings.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installNativeEmbed, installNativeWebChrome } from "./native-nav.test-support.ts";

type DeviceSettingsTestWindow = Window & {
  __OPENCLAW_NATIVE_DEVICE_SETTINGS__?: NativeDeviceSettingsSnapshot;
  nativeDeviceSettingsMessages?: unknown[];
  nativeDeviceSettingsReplies?: Array<(snapshot: NativeDeviceSettingsSnapshot) => void>;
};

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

async function installDeviceSettingsBridge(page: Page, snapshot: NativeDeviceSettingsSnapshot) {
  if (snapshot.device.platform === "macos") {
    await installNativeWebChrome(page);
  }
  await page.addInitScript((initial: NativeDeviceSettingsSnapshot) => {
    const messages: unknown[] = [];
    const replies: Array<(snapshot: NativeDeviceSettingsSnapshot) => void> = [];
    const nativeWindow = window as DeviceSettingsTestWindow;
    Object.assign(nativeWindow, {
      __OPENCLAW_NATIVE_DEVICE_SETTINGS__: initial,
      nativeDeviceSettingsMessages: messages,
      nativeDeviceSettingsReplies: replies,
    });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          openclawDeviceSettings: {
            postMessage(message: unknown) {
              messages.push(message);
              if (
                typeof message === "object" &&
                message !== null &&
                "type" in message &&
                message.type === "set"
              ) {
                return new Promise<NativeDeviceSettingsSnapshot>((resolve) => {
                  replies.push(resolve);
                });
              }
              return Promise.resolve(nativeWindow["__OPENCLAW_NATIVE_DEVICE_SETTINGS__"]);
            },
          },
        },
      },
    });
  }, snapshot);
}

async function replyToDeviceSetting(page: Page, snapshot: NativeDeviceSettingsSnapshot) {
  await page.evaluate((next: NativeDeviceSettingsSnapshot) => {
    const nativeWindow = window as DeviceSettingsTestWindow;
    const reply = nativeWindow.nativeDeviceSettingsReplies?.shift();
    if (!reply) {
      throw new Error("No native settings request is waiting for a reply");
    }
    nativeWindow["__OPENCLAW_NATIVE_DEVICE_SETTINGS__"] = next;
    reply(next);
  }, snapshot);
}

const suite = createControlUiE2eSuite({
  name: "Control UI native device settings E2E",
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

suite.define(() => {
  it.each([true, false])(
    "saves native Talk chimes without changing the reply preference in Live (reply available: %s)",
    async (canReply) => {
      await suite.withPage(
        { locale: "en-US", colorScheme: "light", viewport: { width: 1440, height: 1400 } },
        async ({ page }) => {
          const snapshot = createNativeDeviceSettingsSnapshot();
          Object.assign(snapshot.voice, {
            talkStartChimeEnabled: true,
            talkEndChimeEnabled: true,
            talkReplyChimeEnabled: true,
            talkReplyChimeAvailable: canReply,
          });
          await installDeviceSettingsBridge(page, snapshot);
          await installMockGateway(page, {
            operatorScopes: ["operator.read"],
            methodResponses: { "voicewake.get": { triggers: ["openclaw"] } },
          });
          await page.goto(`${suite.server.baseUrl}settings/talk`);
          const surface = page.locator(".talk-page");
          const deviceHeading = page.getByRole("heading", { name: "This Mac", exact: true });
          const device = surface.locator("section.settings-section", {
            has: deviceHeading,
          });
          await deviceHeading.waitFor();
          if (captureUiProof) {
            const dir = createControlUiE2eArtifactDir(`native-talk-chimes-${canReply}`);
            const frame = await takeControlUiScreenshotFrame(page, device, [deviceHeading], {
              elements: [device],
              animations: "disabled",
              scrollTo: device,
            });
            await writeFile(path.join(dir, "clean.png"), frame.png);
            const hasChimes = await device.getByRole("heading", { name: "Status chimes" }).count();
            const annotated = await rasterizeProofAnnotations(suite.browser, {
              viewport: page.viewportSize()!,
              scale: await page.evaluate(() => window.devicePixelRatio),
              image: frame.png,
              annotations: [
                {
                  kind: "outline",
                  rect: frame.elements[0]!.bounds,
                  text: hasChimes ? "Independent call-status cues" : "No call-status cue controls",
                  labelAt: { x: 930, y: 100 },
                  color: "#2459A6",
                },
              ],
            });
            await writeFile(path.join(dir, "annotated.png"), annotated);
          }
          const reply = device.getByRole("switch", { name: "Ready for reply", exact: true });
          expect(await reply.count()).toBe(1);
          await expect.poll(() => reply.isChecked()).toBe(canReply);
          expect(await reply.isDisabled()).toBe(!canReply);
          if (!canReply) {
            await device.getByText("Live is always listening", { exact: true }).waitFor();
          }
          const end = device.getByRole("switch", { name: "Call end", exact: true });
          expect(await end.isChecked()).toBe(true);
          await device.getByText("Call end", { exact: true }).click();
          await expect
            .poll(() =>
              page.evaluate(
                () => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages,
              ),
            )
            .toContainEqual({ type: "set", key: "voice.talkEndChimeEnabled", value: false });
          snapshot.voice.talkEndChimeEnabled = false;
          await replyToDeviceSetting(page, snapshot);
          await expect.poll(() => end.isChecked()).toBe(false);
          expect(snapshot.voice.talkReplyChimeEnabled).toBe(true);
          expect(
            await page.evaluate(
              () => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages,
            ),
          ).not.toContainEqual(
            expect.objectContaining({ type: "set", key: "voice.talkReplyChimeEnabled" }),
          );
        },
      );
    },
  );

  it("keeps the wrapped browser Permissions help link's focus outline visible", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, locale: "en-US" },
      async ({ page }) => {
        await installMockGateway(page);
        await page.goto(suite.server.baseUrl + "settings/device/permissions");
        const surface = page.locator("openclaw-device-permissions-page");
        await surface.getByText(/only available inside the OpenClaw app/).waitFor();
        const link = surface.getByRole("link", { name: "Learn more", exact: true });
        await link.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        expect(
          await link.evaluate((anchor) => {
            const header = anchor.closest(".content-header")!;
            const style = getComputedStyle(anchor);
            const ringStart =
              anchor.getBoundingClientRect().left -
              Number.parseFloat(style.outlineWidth) -
              Number.parseFloat(style.outlineOffset);
            return (
              anchor.matches(":focus-visible") &&
              (getComputedStyle(header).overflowX === "visible" ||
                ringStart >= header.getBoundingClientRect().left)
            );
          }),
        ).toBe(true);
      },
    );
  });

  it("shows the desktop companion setting and reconciles native sharing changes", async () => {
    const artifactDir = captureUiProof
      ? createControlUiE2eArtifactDir("tauri-desktop-sharing")
      : undefined;
    await suite.withPage(
      { locale: "en-US", colorScheme: "light", viewport: { width: 1440, height: 1000 } },
      async ({ page }) => {
        await installMockGateway(page, { operatorScopes: ["operator.read"] });
        await page.goto(`${suite.server.baseUrl}settings/device`);
        await page.getByText(/only available inside the OpenClaw app/).waitFor();
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(artifactDir, "before.png"),
          });
        }

        const snapshot = createTauriDeviceSettingsSnapshot("linux");
        await installDeviceSettingsBridge(page, snapshot);
        await page.reload();
        const devicePage = page.locator("openclaw-device-page");
        const sharing = devicePage.getByRole("switch", { name: "Desktop sharing", exact: true });
        await expect.poll(() => sharing.isChecked()).toBe(true);
        await devicePage.getByText("Running", { exact: true }).waitFor();
        expect(
          await page.locator('.settings-sidebar a[href="/settings/device/permissions"]').count(),
        ).toBe(0);
        expect(await devicePage.getByText("This computer", { exact: true }).count()).toBe(1);
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(artifactDir, "after.png"),
          });
        }

        await devicePage
          .locator(".settings-row__title")
          .filter({ hasText: /^Desktop sharing$/ })
          .click();
        await expect
          .poll(() =>
            page.evaluate(() => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages),
          )
          .toContainEqual({ type: "set", key: "capabilities.desktopSharingEnabled", value: false });
        await replyToDeviceSetting(page, {
          ...snapshot,
          revision: 2,
          capabilities: { desktopSharingEnabled: false },
          desktopSharing: { state: "off" },
        });
        await expect.poll(() => sharing.isChecked()).toBe(false);
        await devicePage.getByText("Off", { exact: true }).waitFor();
      },
    );
  });

  it("keeps embedded Settings links on their routes when read-only permissions arrive", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 375, height: 812 }, hasTouch: true },
      async ({ page }) => {
        await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
        await installDeviceSettingsBridge(page, createIosNativeDeviceSettingsSnapshot());
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.read"],
          awaitInitialRoster: false,
          methodDelays: { connect: "forever" },
        });
        await page.goto(`${suite.server.baseUrl}settings`);
        const list = page.locator(".settings-embed-list");
        const custodian = list.locator('a[href="/custodian"]');
        await custodian.waitFor();
        // Retain the targets picked before a group and a row within another group disappear.
        const device = await list
          .getByRole("link", { name: "This iPhone", exact: true })
          .elementHandle();
        const talk = await list.locator('a[href="/settings/talk"]').elementHandle();
        await gateway.setMethodDelay("connect", null);
        await custodian.waitFor({ state: "detached" });

        const attachedRoute = (link: Element) =>
          link.isConnected ? link.getAttribute("href") : null;
        expect.soft(await device.evaluate(attachedRoute)).toBe("/settings/device");
        expect.soft(await talk.evaluate(attachedRoute)).toBe("/settings/talk");
        await device.click();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/device");
      },
    );
  });

  for (const colorScheme of ["light", "dark"] as const) {
    it(`edits this iPhone in embedded settings in ${colorScheme}`, async () => {
      const artifactDir = captureUiProof
        ? createControlUiE2eArtifactDir("ios-device-settings")
        : undefined;
      const viewport = { width: 375, height: 812 };
      await suite.withPage(
        { viewport, colorScheme, hasTouch: true, locale: "en-US", serviceWorkers: "block" },
        async ({ page }) => {
          const snapshot = createIosNativeDeviceSettingsSnapshot();
          await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
          await installDeviceSettingsBridge(page, snapshot);
          await installMockGateway(page, { operatorScopes: ["operator.read"] });
          await page.goto(`${suite.server.baseUrl}settings`);
          const list = page.locator(".settings-embed-list");
          await list
            .locator(".settings-sidebar__group-label")
            .filter({ hasText: /^This iPhone$/ })
            .waitFor();
          await list.getByRole("link", { name: "This iPhone", exact: true }).click();
          await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/device");
          await page
            .locator(".native-embed-header")
            .getByRole("heading", { name: "This iPhone", exact: true })
            .waitFor();
          const devicePage = page.locator("openclaw-device-page");
          const appearance = devicePage.getByRole("combobox", { name: "Appearance", exact: true });
          await expect.poll(() => appearance.inputValue()).toBe("system");
          expect(await devicePage.locator(".settings-row__title").allTextContents()).toEqual([
            "Appearance",
            "Notifications",
            "Allow camera",
            "Keep awake",
            "Health summaries",
            "Diagnostics",
            "Licenses",
            "About",
            "Apple Watch",
          ]);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          ).toBe(true);
          const capture = async (stage: string) => {
            if (artifactDir) {
              await page.screenshot({
                animations: "disabled",
                fullPage: false,
                path: path.join(artifactDir, `${stage}-375x812-${colorScheme}.png`),
              });
            }
          };
          await capture("01-ios-device");
          await devicePage.getByText("Apple Watch", { exact: true }).scrollIntoViewIfNeeded();
          await capture("02-ios-device-panels");
          await appearance.scrollIntoViewIfNeeded();
          await appearance.selectOption("dark");
          await expect
            .poll(() =>
              page.evaluate(
                () => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages,
              ),
            )
            .toContainEqual({ type: "set", key: "app.appearance", value: "dark" });
          snapshot.app = { ...snapshot.app, appearance: "dark" };
          await replyToDeviceSetting(page, snapshot);
          await expect.poll(() => appearance.inputValue()).toBe("dark");
          await capture("03-ios-appearance-saved");
          await page.locator(".native-embed-header__back").click();
          await list.locator('a[href="/settings/device/permissions"]').click();
          const permissionsPage = page.locator("openclaw-device-permissions-page");
          const precise = permissionsPage.locator(".settings-row").filter({
            has: page.locator(".settings-row__title").filter({ hasText: /^Precise location$/ }),
          });
          await precise
            .getByRole("button", { name: "Open Settings: Precise location", exact: true })
            .waitFor();
          expect(await precise.getByRole("switch").count()).toBe(0);
          await capture("04-ios-permissions");
          await precise.scrollIntoViewIfNeeded();
          await capture("05-ios-precise-location");
        },
      );
    });
  }

  it("edits this Mac without Gateway admin scope and hides device settings in browsers", async () => {
    const artifactDir = captureUiProof
      ? createControlUiE2eArtifactDir("native-device-settings")
      : undefined;
    const viewport = { width: 1440, height: 1800 };
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        serviceWorkers: "block",
        viewport,
        ...(artifactDir ? { recordVideo: { dir: artifactDir, size: viewport } } : {}),
      },
      async ({ page }) => {
        const snapshot = createNativeDeviceSettingsSnapshot();
        await installDeviceSettingsBridge(page, snapshot);
        await installMockGateway(page, { operatorScopes: ["operator.read"] });
        expect((await page.goto(`${suite.server.baseUrl}settings/device`))?.status()).toBe(200);

        const sidebar = page.locator(".settings-sidebar");
        await sidebar
          .locator(".settings-sidebar__group-label")
          .filter({ hasText: /^\s*This Mac\s*$/ })
          .waitFor();
        await sidebar.locator('a[href="/settings/device"]').waitFor();
        const devicePage = page.locator("openclaw-device-page");
        const dockIcon = devicePage.getByRole("switch", { name: "Show Dock icon", exact: true });
        await expect.poll(() => dockIcon.isChecked()).toBe(true);
        expect(await dockIcon.isDisabled()).toBe(false);
        const messages = () =>
          page.evaluate(() => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages);
        await expect.poll(messages).toContainEqual({ type: "status" });

        const sharing = devicePage.getByRole("switch", { name: "Desktop sharing", exact: true });
        const computerControl = devicePage.getByRole("switch", {
          name: "Allow computer control",
          exact: true,
        });
        await expect.poll(() => sharing.isChecked()).toBe(true);
        const sharingLabel = devicePage
          .locator(".settings-row__title")
          .filter({ hasText: /^Desktop sharing$/ });
        await sharingLabel.click();
        await expect.poll(messages).toContainEqual({
          type: "set",
          key: "capabilities.desktopSharingEnabled",
          value: false,
        });
        snapshot.capabilities.desktopSharingEnabled = false;
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => sharing.isChecked()).toBe(false);
        expect(await computerControl.isChecked()).toBe(true);
        await sharingLabel.click();
        await expect.poll(messages).toContainEqual({
          type: "set",
          key: "capabilities.desktopSharingEnabled",
          value: true,
        });
        snapshot.capabilities.desktopSharingEnabled = true;
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => sharing.isChecked()).toBe(true);

        const iconStyle = devicePage.getByRole("combobox", { name: "Dock icon", exact: true });
        await expect.poll(() => iconStyle.inputValue()).toBe("paper");
        expect(await iconStyle.locator("option").allTextContents()).toEqual(
          ["Original", "Heritage", "Clawmark", "Origami", "Pincer", "Open C"].map((name) =>
            expect.stringContaining(name),
          ),
        );
        await iconStyle.selectOption("origami");
        await expect
          .poll(messages)
          .toContainEqual({ type: "set", key: "app.iconStyle", value: "origami" });
        snapshot.app.iconStyle!.selectedId = "origami";

        await devicePage
          .locator(".settings-row__title")
          .filter({ hasText: /^Show Dock icon$/ })
          .click();
        await expect
          .poll(messages)
          .toContainEqual({ type: "set", key: "app.showDockIcon", value: false });
        snapshot.app.showDockIcon = false;
        snapshot.app.quickChatShortcut = "⌘⇧Space";
        await replyToDeviceSetting(page, snapshot);
        await replyToDeviceSetting(page, snapshot);
        await devicePage.getByText("⌘⇧Space", { exact: true }).waitFor();
        await expect.poll(() => dockIcon.isChecked()).toBe(false);
        await expect.poll(() => iconStyle.inputValue()).toBe("origami");
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            fullPage: true,
            path: path.join(artifactDir, "01-this-mac.png"),
          });
        }

        await sidebar.locator('a[href="/settings/device/permissions"]').click();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/device/permissions");
        const permissionsPage = page.locator("openclaw-device-permissions-page");
        const notifications = permissionsPage.locator(".settings-row").filter({
          has: page.locator(".settings-row__title").filter({ hasText: /^Notifications$/ }),
        });
        await notifications
          .getByRole("button", { name: "Grant…: Notifications", exact: true })
          .click();
        await expect
          .poll(messages)
          .toContainEqual({ type: "request-permission", id: "notifications" });
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            fullPage: true,
            path: path.join(artifactDir, "02-permissions.png"),
          });
        }

        await sidebar.locator('a[href="/settings/updates"]').click();
        await page.getByRole("button", { name: "Check for updates…", exact: true }).click();
        await expect.poll(messages).toContainEqual({ type: "check-for-updates" });
      },
    );

    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: ["voicewake.get", "voicewake.set"],
          deferredMethods: ["voicewake.get", "voicewake.set"],
        });
        for (const route of ["device", "device/permissions"]) {
          expect((await page.goto(`${suite.server.baseUrl}settings/${route}`))?.status()).toBe(200);
          await page.getByText(/only available inside the OpenClaw app/).waitFor();
          await page.locator('.settings-sidebar__item[href="/settings/devices"]').waitFor();
          expect(
            await page
              .locator(
                '.settings-sidebar__item[href="/settings/device"], .settings-sidebar__item[href="/settings/device/permissions"]',
              )
              .count(),
          ).toBe(0);
          expect(
            await page
              .locator(".settings-sidebar__group-label")
              .filter({ hasText: /^\s*This Mac\s*$/ })
              .count(),
          ).toBe(0);
        }
        await page.goto(`${suite.server.baseUrl}settings/talk`);
        const triggers = page.getByRole("textbox", { name: "Trigger words", exact: true });
        await gateway.waitForRequest("voicewake.get");
        await triggers.waitFor();
        expect(await triggers.isDisabled()).toBe(true);
        const editorWidth = () => triggers.evaluate((el) => el.getBoundingClientRect().width);
        const pendingWidth = await editorWidth();
        await gateway.resolveDeferred("voicewake.get", { triggers: ["openclaw"] });
        await expect.poll(() => triggers.inputValue()).toBe("openclaw");
        expect(await editorWidth()).toBe(pendingWidth);
        await triggers.fill("first phrase");
        await gateway.waitForRequest("voicewake.set");
        expect(await editorWidth()).toBe(pendingWidth);
        expect(await triggers.isEnabled()).toBe(true);
        expect(await triggers.evaluate((element) => element === document.activeElement)).toBe(true);
        await triggers.fill("second phrase");
        await gateway.deferNext("voicewake.set");
        await gateway.resolveDeferred("voicewake.set", { triggers: ["first phrase"] });
        await expect.poll(() => gateway.getRequests("voicewake.set")).toHaveLength(2);
        expect((await gateway.getRequests("voicewake.set"))[1]?.params).toEqual({
          triggers: ["second phrase"],
        });
        expect(await triggers.inputValue()).toBe("second phrase");
        expect(await triggers.evaluate((element) => element === document.activeElement)).toBe(true);
        await gateway.resolveDeferred("voicewake.set", { triggers: ["second phrase"] });
        await page
          .getByRole("status")
          .filter({ hasText: /^Saved$/ })
          .waitFor();
        expect(await triggers.inputValue()).toBe("second phrase");
      },
    );
  });

  it("settles canceled cookie edits and preserves newer drafts across native replies and navigation", async () => {
    const artifactDir = captureUiProof
      ? createControlUiE2eArtifactDir("native-cookie-consent")
      : undefined;
    const viewport = { width: 1440, height: 1800 };
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        serviceWorkers: "block",
        viewport,
        ...(artifactDir ? { recordVideo: { dir: artifactDir, size: viewport } } : {}),
      },
      async ({ page }) => {
        const snapshot = createNativeDeviceSettingsSnapshot();
        snapshot.browser.cookieSync.enabled = true;
        snapshot.browser.cookieSync.state = "idle";
        await installDeviceSettingsBridge(page, snapshot);
        await installMockGateway(page, { operatorScopes: ["operator.read"] });
        await page.goto(`${suite.server.baseUrl}settings/device`);
        const devicePage = page.locator("openclaw-device-page");
        const sidebar = page.locator(".settings-sidebar");
        const profile = devicePage.getByRole("textbox", { name: "Target profile", exact: true });
        const messages = () =>
          page.evaluate(() => (window as DeviceSettingsTestWindow).nativeDeviceSettingsMessages);
        const revisit = async () => {
          await sidebar.locator('a[href="/settings/device/permissions"]').click();
          await page.locator("openclaw-device-permissions-page").waitFor();
          await sidebar.locator('a[href="/settings/device"]').click();
          await profile.waitFor();
        };
        const addDomain = async (domain: string) => {
          await devicePage.getByRole("textbox", { name: "Add hostname", exact: true }).fill(domain);
          await devicePage.getByRole("button", { name: "Add hostname", exact: true }).click();
        };
        const expectProfileRequest = async (value: string) => {
          await expect
            .poll(messages)
            .toContainEqual({ type: "set", key: "browser.cookieSync.targetProfile", value });
        };

        await addDomain("cancelled.example.com");
        await expect.poll(messages).toContainEqual({
          type: "set",
          key: "browser.cookieSync.domains",
          value: ["example.com", "cancelled.example.com"],
        });
        await revisit();
        const cancelledDomain = devicePage.getByRole("button", {
          name: "Remove cancelled.example.com",
          exact: true,
        });
        await cancelledDomain.waitFor();
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(artifactDir, "01-pending-cookie-consent.png"),
          });
        }
        // Cancel returns the native owner's unchanged snapshot, without a matching-value ACK.
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => cancelledDomain.count()).toBe(0);

        await addDomain("approved.example.com");
        await expect.poll(messages).toContainEqual({
          type: "set",
          key: "browser.cookieSync.domains",
          value: ["example.com", "approved.example.com"],
        });
        snapshot.browser.cookieSync.domains.push("approved.example.com");
        await replyToDeviceSetting(page, snapshot);

        await profile.fill("cancelled-profile");
        await revisit();
        await expectProfileRequest("cancelled-profile");
        await expect.poll(() => profile.inputValue()).toBe("cancelled-profile");
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => profile.inputValue()).toBe("default");
        await expect.poll(() => cancelledDomain.count()).toBe(0);
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(artifactDir, "02-cancelled-cookie-consent.png"),
          });
        }

        await profile.fill("first-profile");
        await profile.press("Tab");
        await expectProfileRequest("first-profile");
        await profile.fill("second-profile");
        await revisit();
        await expectProfileRequest("second-profile");
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => profile.inputValue()).toBe("second-profile");
        snapshot.browser.cookieSync.targetProfile = "second-profile";
        await replyToDeviceSetting(page, snapshot);
        await expect.poll(() => profile.inputValue()).toBe("second-profile");
        if (artifactDir) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(artifactDir, "03-confirmed-newer-draft.png"),
          });
        }

        // An external update must be visible once the latest request has settled.
        snapshot.browser.cookieSync.targetProfile = "external-profile";
        await page.evaluate((next: NativeDeviceSettingsSnapshot) => {
          (window as DeviceSettingsTestWindow)["__OPENCLAW_NATIVE_DEVICE_SETTINGS__"] = next;
          window.dispatchEvent(
            new CustomEvent("openclaw:native-device-settings-changed", { detail: next }),
          );
        }, snapshot);
        await expect.poll(() => profile.inputValue()).toBe("external-profile");
      },
    );
  });
});
