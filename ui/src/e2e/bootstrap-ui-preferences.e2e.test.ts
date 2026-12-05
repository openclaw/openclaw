import path from "node:path";
import { expect, it } from "vitest";
import { createPlaybackMediaFixture } from "../../../test/fixtures/media-playback.js";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import {
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Document UI preferences",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("stops pending Read aloud, ignores late audio, and plays a fresh attempt", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const config = { tts: { maxTextLength: 4096 } };
      const speech = {
        provider: "openai",
        audioBase64: createPlaybackMediaFixture("mp3").toString("base64"),
        mimeType: "audio/mpeg",
      };
      const gateway = await installMockGateway(page, {
        awaitInitialRoster: false,
        deferredMethods: ["tts.speak"],
        historyMessages: [{ role: "assistant", content: "Synthetic speech cancellation." }],
        featureMethods: [...defaultControlUiFeatureMethods, "config.get", "tts.speak"],
        methodResponses: {
          "config.get": { config, runtimeConfig: config, hash: "synthetic-speech" },
        },
      });
      await page.addInitScript(() => {
        // Observe unattached native audio; the browser still owns playback and completion.
        const events = { clips: 0, ended: 0 };
        Reflect.set(window, "speechPlaybackEvents", events);
        window.Audio = new Proxy(Audio, {
          construct(target, args, receiver) {
            const audio: unknown = Reflect.construct(target, args, receiver);
            if (!(audio instanceof HTMLAudioElement)) {
              throw new Error("Native Audio did not create an audio element");
            }
            audio.addEventListener("play", () => {
              if (audio.src.startsWith("blob:")) {
                events.clips += 1;
              }
            });
            audio.addEventListener("ended", () => {
              if (audio.src.startsWith("blob:")) {
                events.ended += 1;
              }
            });
            return audio;
          },
        });
      });
      await page.goto(suite.server.baseUrl + "chat/main/dashboard/synthetic-speech");
      await page.getByText("Synthetic speech cancellation.", { exact: true }).hover();
      const readAloud = page.getByRole("button", { name: "Read aloud", exact: true });
      const stop = page.getByRole("button", { name: "Stop reading", exact: true });
      await readAloud.click();
      await gateway.waitForRequest("tts.speak");
      await stop.click();
      await readAloud.waitFor();
      await gateway.resolveDeferred("tts.speak", speech);
      const after = await gateway.deferNext("tts.speak");
      await readAloud.click();
      await gateway.waitForRequest("tts.speak", { after });
      await stop.waitFor();
      expect(await page.evaluate(() => Reflect.get(window, "speechPlaybackEvents"))).toEqual({
        clips: 0,
        ended: 0,
      });
      await gateway.resolveDeferred("tts.speak", speech);
      await page.waitForFunction(() => Reflect.get(window, "speechPlaybackEvents").ended === 1);
      await readAloud.waitFor();
      expect(await page.evaluate(() => Reflect.get(window, "speechPlaybackEvents"))).toEqual({
        clips: 1,
        ended: 1,
      });
      expect(await gateway.getRequests("tts.speak")).toHaveLength(2);
    });
  });

  it.each(["confirmed", "failed"] as const)(
    "keeps the document profile's theme while the Gateway confirms the viewer (%s)",
    async (outcome) => {
      await suite.withPage(
        { colorScheme: "dark", viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const profileId = "synthetic-pending-viewer";
          const config = { ui: { prefs: { sidebarEntries: ["route:cron"] } } };
          // Operator config read after hello; it must apply whether or not identity resolves.
          const liveConfig = { ui: { prefs: { ...config.ui.prefs, locale: "de" } } };
          const entries = { "ui.theme": "phosphor", "ui.themeMode": "dark" };
          // Presence omits the viewer, so its identity arrives only through users.self.
          const scenario = {
            authMethod: "trusted-proxy" as const,
            authMode: "trusted-proxy" as const,
            awaitInitialRoster: false,
            deferredMethods: ["users.self"],
            historyMessages: [{ role: "assistant", content: "Pending viewer ready." }],
            featureMethods: [...defaultControlUiFeatureMethods, "config.get"],
            methodResponses: {
              "config.get": {
                config: liveConfig,
                runtimeConfig: liveConfig,
                hash: "pending-viewer",
              },
              "users.prefs.get": { status: "ok", entries },
            },
          };
          const gateway = await installMockGateway(page, scenario);
          const bootstrap = {
            ...createControlUiMockBootstrapConfig(scenario),
            preferences: { profileId, config, entries },
          };
          await page.route("**/control-ui-config.json", (route) =>
            route.fulfill({ json: bootstrap }),
          );
          await installControlUiMockBootstrapDocument(page, bootstrap);
          await page.addInitScript(() => {
            // A returning browser already mirrors the profile theme for first paint.
            const gatewayUrl = `ws://${location.host}`;
            localStorage.setItem(
              `openclaw.control.settings.v1:${gatewayUrl}`,
              JSON.stringify({ gatewayUrl, theme: "phosphor", themeMode: "dark" }),
            );
            const frames: string[] = [];
            Reflect.set(window, "pendingViewerThemes", frames);
            const sample = () => {
              const theme = document.documentElement.dataset.theme;
              if (theme && frames.at(-1) !== theme) {
                frames.push(theme);
              }
              requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          });
          await page.goto(`${suite.server.baseUrl}chat/main/dashboard/synthetic-pending-viewer`);
          await page.getByText("Pending viewer ready.", { exact: true }).waitFor();
          await gateway.waitForRequest("users.self");
          // Leave the connected shell time to reconcile before the viewer is confirmed.
          await gateway.waitForRequest("config.get");
          await page.waitForTimeout(300);
          if (outcome === "confirmed") {
            await gateway.resolveDeferred("users.self", {
              profile: { id: profileId, displayName: "Pending Viewer", emails: [], updatedAt: 1 },
            });
            await gateway.waitForRequest("users.prefs.get");
          } else {
            await gateway.rejectDeferred("users.self", {
              code: "UNAVAILABLE",
              message: "Synthetic identity read failure",
            });
          }
          await page.locator("html[lang='de']").waitFor();
          await page.waitForTimeout(300);
          expect(await page.evaluate(() => Reflect.get(window, "pendingViewerThemes"))).toEqual(
            outcome === "confirmed" ? ["phosphor"] : expect.arrayContaining(["phosphor"]),
          );
        },
      );
    },
  );

  it("paints document preferences before hello, skips boot reads, and refreshes a sibling-tab change", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const profileId = "synthetic-bootstrap-operator";
        const config = {
          ui: { prefs: { locale: "de", themeMode: "dark" } },
          tts: null as { maxTextLength: number } | null,
        };
        const entries = {
          "ui.theme": "claw",
          "ui.themeMode": "light",
          "ui.railShortcuts": ["route:sessions"],
        };
        const scenario = {
          authMethod: "trusted-proxy" as const,
          authMode: "trusted-proxy" as const,
          awaitInitialRoster: false,
          heldMethods: ["connect"],
          presenceUsers: [{ id: profileId, self: true }],
          historyMessages: [{ role: "assistant", content: "Synthetic speech preview." }],
          featureMethods: [...defaultControlUiFeatureMethods, "config.get", "tts.speak"],
          methodResponses: {
            "config.get": { config, runtimeConfig: config, hash: "synthetic-config" },
            "users.prefs.get": { status: "ok", entries },
          },
        };
        const gateway = await installMockGateway(page, scenario);
        const bootstrap = {
          ...createControlUiMockBootstrapConfig(scenario),
          preferences: { profileId, config, entries },
        };
        await page.route("**/control-ui-config.json", (route) =>
          route.fulfill({ json: bootstrap }),
        );
        await installControlUiMockBootstrapDocument(page, bootstrap);
        await page.goto(`${suite.server.baseUrl}chat/main/dashboard/synthetic-preferences`);
        await gateway.waitForRequest("connect");
        await page.locator("html[data-theme-mode='light']").waitFor();
        await page.locator("html[lang='de']").waitFor();
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        expect(await gateway.getRequests("users.prefs.get")).toHaveLength(0);
        await page.screenshot({ path: path.join(suite.artifactDir, "before-hello.png") });
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("sessions.messages.subscribe");
        await page.locator(".agent-chat__composer-combobox textarea").waitFor();
        await page.getByText("Synthetic speech preview.", { exact: true }).waitFor();
        const readAloud = page.locator(".chat-read-aloud-btn");
        expect(await readAloud.count()).toBe(0);
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        expect(await gateway.getRequests("users.prefs.get")).toHaveLength(0);
        await gateway.setMethodResponse("users.prefs.get", {
          status: "ok",
          entries: { ...entries, "ui.themeMode": "dark" },
        });
        await gateway.emitGatewayEvent("users.prefs.changed", { profileId });
        await gateway.waitForRequest("users.prefs.get");
        await page.locator("html[data-theme-mode='dark']").waitFor();
        expect(await evaluateControlUiContext(page, (app) => app.theme.settings.themeMode)).toBe(
          "dark",
        );
        config.tts = { maxTextLength: 4096 };
        await gateway.emitGatewayEvent("config.changed", {});
        await readAloud.waitFor({ state: "attached" });
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        config.tts = null;
        await gateway.emitGatewayEvent("config.changed", {});
        await readAloud.waitFor({ state: "detached" });
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
      },
    );
  });
});
