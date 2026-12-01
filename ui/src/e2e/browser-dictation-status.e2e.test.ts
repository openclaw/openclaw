import { writeFile } from "node:fs/promises";
import path from "node:path";
import { devices, type Locator, type Page } from "playwright";
import { expect, it } from "vitest";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { selectChatModel } from "../test-helpers/select-picker-e2e.ts";
import {
  captureComposerProof,
  installTalkBrowserFixtures,
  TALK_READY_HISTORY_MESSAGE,
} from "./browser-talk-start-stop.fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { ONE_PIXEL_PNG_B64 } from "./new-session-page.test-support.ts";

function catalog(transcription: boolean, realtime?: boolean) {
  return {
    transcription: { ready: transcription, providers: [] },
    realtime: { ...(realtime === undefined ? {} : { ready: realtime }), providers: [] },
    speech: { providers: [] },
    modes: [],
    transports: [],
    brains: [],
  };
}

const sessionId = "dictation-test";
function createDictationMethodResponses() {
  return {
    "talk.catalog": catalog(true),
    "talk.session.create": {
      sessionId,
      transcriptionSessionId: sessionId,
      audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
    },
  };
}

const suite = createControlUiE2eSuite({
  name: "Control UI browser dictation status",
  browserLaunchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
});

async function openDictation(
  page: Page,
  {
    route = "chat",
    ...options
  }: Parameters<typeof installMockGateway>[1] & {
    route?: "chat" | "new";
  } = {},
) {
  const gateway = await installMockGateway(page, {
    deferredMethods: ["talk.session.create"],
    ...(route === "new"
      ? {
          featureMethods: ["chat.metadata", "chat.startup", "sessions.create", "sessions.dispatch"],
        }
      : {}),
    ...options,
    methodResponses: { ...createDictationMethodResponses(), ...options.methodResponses },
  });
  await installTalkBrowserFixtures(page);
  await page.goto(`${suite.server.baseUrl}${route}`);
  return {
    gateway,
    textarea: page.locator(
      route === "new" ? ".new-session-page__message" : ".agent-chat__composer-combobox textarea",
    ),
    admit: async () => {
      await gateway.waitForRequest("talk.session.create");
      await gateway.resolveDeferred("talk.session.create");
    },
    emit: (text: string, final = false, id = sessionId) =>
      gateway.emitGatewayEvent("talk.event", {
        transcriptionSessionId: id,
        type: final ? "transcript" : "partial",
        text,
        ...(final ? { final: true } : {}),
      }),
    close: () =>
      gateway.emitGatewayEvent("talk.event", {
        transcriptionSessionId: sessionId,
        type: "close",
        reason: "completed",
      }),
  };
}

async function captureFullPage(page: Page, name: string) {
  await page.screenshot({
    animations: "disabled",
    path: path.join(suite.artifactDir, `voice-controls/${name}.png`),
  });
}

const captureComposer = (page: Page, name: string) => captureComposerProof(suite, page, name);
const isFocused = (locator: Locator) =>
  locator.evaluate((element) => document.activeElement === element);
const readOnly = (locator: Locator) =>
  locator.evaluate((element: HTMLTextAreaElement) => element.readOnly);
const button = (page: Page, name: string, exact = false) =>
  page.getByRole("button", { name, exact });
const expectDraft = async (textarea: Locator, value: string) => {
  await expect.poll(() => textarea.inputValue()).toBe(value);
};

suite.define(() => {
  it("can click Stop after starting hold-mode dictation with the keyboard", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway, textarea, admit, emit, close } = await openDictation(page);
      await button(page, "Microphone input", true).click();
      await page.getByRole("menuitemradio", { name: "Hold to record" }).click();
      await button(page, "Dictation", true).press("Enter");
      await admit();
      await page.locator(".agent-chat__dictation-phase--listening").waitFor();
      await button(page, "Stop and keep text", true).click();
      await gateway.waitForRequest("talk.session.close");
      await emit("This stays in the draft.", true);
      await close();
      await expectDraft(textarea, "This stays in the draft.");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    }));

  it("keeps Stop in the recording pane when another pane selects Realtime voice", () =>
    suite.withPage(
      { permissions: ["microphone"], viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const { gateway, admit, emit, close } = await openDictation(page);
        await selectChatLayoutAction(page, "Open split view");
        const panes = page.locator("openclaw-chat-pane.chat-split-view__pane");
        await expect.poll(() => panes.count()).toBe(2);
        const [recording, other] = [panes.first(), panes.last()];
        await recording.getByRole("button", { name: "Dictation", exact: true }).click();
        await admit();
        await recording.locator(".agent-chat__dictation-phase--listening").waitFor();
        await other.getByRole("button", { name: "Microphone input", exact: true }).click();
        await other.getByRole("menuitemradio", { name: "Realtime voice", exact: true }).click();
        await other.getByRole("button", { name: "Tap to talk", exact: true }).waitFor();
        await recording.getByRole("button", { name: "Stop and keep text", exact: true }).click();
        await gateway.waitForRequest("talk.session.close");
        await emit("The recording stayed in this pane.", true);
        await close();
        await expectDraft(
          recording.locator(".agent-chat__composer-combobox textarea"),
          "The recording stayed in this pane.",
        );
        await recording.getByRole("button", { name: "Tap to talk", exact: true }).waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    ));

  it.each(["transcript-only route", "native send"] as const)(
    "keeps a clip unsent until an explicit choice: %s",
    (choice) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const { gateway, textarea, admit, emit, close } = await openDictation(page, {
          agentModel: "google/gemini-3.1-flash-lite",
          models: [
            {
              id: "gemini-3.1-flash-lite",
              name: "Gemini Audio",
              provider: "google",
              available: true,
              supportsNativeAudioInput: true,
            },
            { id: "text-only", name: "Text only", provider: "openai", available: true },
          ],
        });
        const picker = button(page, "Microphone input", true);
        const option = (name: string) => page.getByRole("menuitemradio", { name, exact: true });
        await picker.click();
        await expect.poll(() => option("Dictate text").getAttribute("aria-checked")).toBe("true");
        expect(
          await page.getByRole("menuitem", { name: "Voice & Talk settings" }).isVisible(),
        ).toBe(true);
        expect(await page.locator('[data-chat-talk-capability="realtime"]').count()).toBe(0);
        if (choice === "transcript-only route") {
          await captureFullPage(page, "mic-modes-menu");
        }
        await option("Hold to record").click();
        await picker.click();
        await option("Record a voice clip").click();
        await page.reload();
        await picker.click();
        expect(await option("Hold to record").getAttribute("aria-checked")).toBe("true");
        expect(await option("Record a voice clip").getAttribute("aria-checked")).toBe("true");
        await page.keyboard.press("Escape");

        const clipButton = button(page, "Record a voice clip", true);
        await clipButton.hover();
        await page.mouse.down();
        await admit();
        await page.locator(".agent-chat__dictation-phase--listening").waitFor();
        await page.evaluate(() => {
          const state = (
            window as Window & {
              openclawTalkE2eState?: {
                inputProcessor?: {
                  onaudioprocess?: (event: {
                    inputBuffer: { getChannelData: () => Float32Array };
                  }) => void;
                };
              };
            }
          ).openclawTalkE2eState;
          const frame = Float32Array.from({ length: 4096 }, (_, i) => Math.sin(i / 16) * 0.25);
          for (let i = 0; i < 24; i++) {
            state?.inputProcessor?.onaudioprocess?.({
              inputBuffer: { getChannelData: () => frame },
            });
          }
        });
        await gateway.waitForRequest("talk.session.appendAudio");
        await page.mouse.up();
        await gateway.waitForRequest("talk.session.close");
        await emit("This note is still a draft.", true);
        await close();
        const preview = page.getByRole("region", { name: "Voice clip preview" });
        await preview.getByText("This note is still a draft.").waitFor();
        expect(await preview.locator("audio").getAttribute("src")).toMatch(
          /^data:audio\/wav;base64,UklGR/,
        );
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        const nativeSend = preview.getByRole("button", { name: "Send audio and transcript" });
        await nativeSend.waitFor();
        const audio = preview.locator("audio");
        await expect
          .poll(() => audio.evaluate((player: HTMLAudioElement) => player.duration))
          .toBeGreaterThan(1);
        if (choice === "native send") {
          await nativeSend.click();
          const sent = await gateway.waitForRequest("chat.send");
          expect(sent.params).toMatchObject({
            message: "Transcript: This note is still a draft.",
            attachments: [
              { mimeType: "audio/wav", fileName: "voice-clip.wav", inputMode: "native" },
            ],
          });
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          return;
        }
        await captureFullPage(page, "mic-modes-native-preview");
        await selectChatModel(page, "openai/text-only");
        await nativeSend.waitFor({ state: "hidden" });
        await preview
          .getByRole("status")
          .getByText(/cannot receive the audio clip/)
          .waitFor();
        await captureFullPage(page, "mic-modes-text-only-route");
        await preview.getByRole("button", { name: "Use transcript only" }).click();
        await expectDraft(textarea, "This note is still a draft.");
        await captureFullPage(page, "mic-modes-unsent-draft");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      }),
  );

  it.each([
    ["new", false],
    ["new", true],
    ["chat", false],
  ] as const)(
    "keeps phone dictation actions inside the %s composer (desktop identity: %s)",
    (route, desktopIdentity) =>
      suite.withPage(
        {
          ...devices["iPhone 13"],
          deviceScaleFactor: 1,
          colorScheme: "dark",
          ...(desktopIdentity
            ? {
                userAgent:
                  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
              }
            : {}),
        },
        async ({ page }) => {
          if (desktopIdentity) {
            await page.addInitScript(() => {
              Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
              Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
            });
          }
          const { gateway, textarea, admit, emit, close } = await openDictation(page, { route });
          const draft = "Review the sample notes.\nKeep the agenda short.\nList the next steps.";
          await textarea.fill(draft);
          await textarea.blur();
          const surface = page.locator(
            route === "new"
              ? ".new-session-page__composer > .agent-chat__input"
              : ".agent-chat__input--chat",
          );
          const mic = button(page, route === "new" ? "Dictate" : "Dictation", true);
          const send = surface.getByRole("button", { name: "Send", exact: true });
          await mic.waitFor();
          const footerPadding = () =>
            surface
              .locator(".agent-chat__composer-footer")
              .evaluate((el) => getComputedStyle(el).padding);
          const idlePadding = await footerPadding();
          await mic.tap();
          await admit();
          await emit("Use fictional names.");
          await expect.poll(() => textarea.inputValue()).toContain("Use fictional names.");
          const wave = surface.locator('.agent-chat__voice-activity[data-status="listening"]');
          const stop = surface.getByRole("button", { name: "Stop and keep text", exact: true });
          await wave.waitFor();
          await page.evaluate(() => {
            const fixture = (window as Window & { openclawTalkE2eState?: { meterLevel: number } })
              .openclawTalkE2eState;
            if (!fixture) {
              throw new Error("Talk media fixture was not installed");
            }
            fixture.meterLevel = 0.16;
          });
          await wave.locator("canvas[data-ready]").waitFor();
          await stop.waitFor();
          await send.waitFor();
          const geometry = await surface.evaluate((el) => {
            const box = el.getBoundingClientRect();
            const read = (selector: string) => {
              const node = [...el.querySelectorAll(selector)].find(
                (candidate) => candidate.getBoundingClientRect().width > 0,
              )!;
              const rect = node.getBoundingClientRect();
              const style = getComputedStyle(node);
              return {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                right: box.right - rect.right,
                bottom: box.bottom - rect.bottom,
                padding: style.padding,
                hit: node.contains(
                  document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
                ),
              };
            };
            return {
              surface: box.toJSON(),
              wave: read('.agent-chat__voice-activity[data-status="listening"]'),
              footer: read(".agent-chat__composer-footer"),
              actions: read(".agent-chat__composer-actions"),
              stop: read(".chat-send-btn--dictating"),
              send: read(".chat-send-btn--dictation-commit"),
              keyboard: document.documentElement.hasAttribute("data-shell-keyboard"),
            };
          });
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            console.info(route, { desktopIdentity, idlePadding, ...geometry });
            await captureFullPage(
              page,
              `phone-dictation-${route}-${desktopIdentity ? "desktop" : "mobile"}`,
            );
          }
          if (route === "new") {
            await textarea.focus();
            expect(await footerPadding()).toBe(desktopIdentity ? idlePadding : "4px 8px 8px");
            await textarea.blur();
          }
          await stop.tap();
          await gateway.waitForRequest("talk.session.close");
          await close();
          await mic.waitFor();
          expect(await footerPadding()).toBe(idlePadding);
          expect(
            await gateway.getRequests(route === "new" ? "sessions.create" : "chat.send"),
          ).toHaveLength(0);
          for (const action of [geometry.stop, geometry.send]) {
            expect(action.hit).toBe(true);
            expect(Math.min(action.width, action.height)).toBeGreaterThanOrEqual(36);
            expect(action.bottom).toBeGreaterThan(0);
          }
          expect(geometry.wave.x + geometry.wave.width).toBeLessThanOrEqual(geometry.stop.x);
          expect(geometry.stop.x + geometry.stop.width).toBeLessThanOrEqual(geometry.send.x);
          expect(geometry.keyboard).toBe(false);
          if (route === "new") {
            expect(geometry.send.right).toBeCloseTo(geometry.send.bottom, 0);
            expect(geometry.stop.bottom).toBeCloseTo(geometry.send.bottom, 0);
            expect(geometry.send.bottom).toBeGreaterThan(4);
          } else {
            expect(geometry.send).toMatchObject({ right: 9, bottom: 1 });
          }
        },
      ),
  );
  it.each(["chat", "new"])(
    "keeps native microphone capture across background events in %s",
    (route) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        // Keep native getUserMedia/AudioContext: this checks that audio still reaches
        // the Gateway boundary, not just that the listening label remains painted.
        const gateway = await installMockGateway(page, {
          methodResponses: createDictationMethodResponses(),
        });
        await page.goto(`${suite.server.baseUrl}${route}`);
        await button(page, route === "new" ? "Dictate" : "Dictation", true).click();
        const listening = page.locator(".agent-chat__dictation-phase--listening");
        await listening.waitFor();
        await gateway.waitForRequest("talk.session.appendAudio");
        await page.evaluate(() => {
          window.dispatchEvent(new Event("blur"));
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "hidden",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        // Headless Chromium cannot activate a different OS window; these are
        // explicit platform-event fixtures, not a real window/tab-switch claim.
        await captureComposer(page, `dictation-background-${route}.png`);
        expect(await gateway.getRequests("talk.session.close")).toHaveLength(0);
        const appended = (await gateway.getRequests("talk.session.appendAudio")).length;
        await expect
          .poll(async () => (await gateway.getRequests("talk.session.appendAudio")).length)
          .toBeGreaterThan(appended);
        await listening.waitFor();
        await page.evaluate(() => {
          Reflect.deleteProperty(document, "visibilityState");
          document.dispatchEvent(new Event("visibilitychange"));
          window.dispatchEvent(new Event("focus"));
        });
        await button(page, "Stop and keep text", true).click();
        await gateway.waitForRequest("talk.session.close");
        expect(await gateway.getRequests("talk.session.close")).toHaveLength(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      }),
  );

  it("dictates for a session-only guest without reading operator configuration", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway, textarea, admit, emit, close } = await openDictation(page, {
        operatorScopes: ["operator.sessions.write"],
        operatorSessionCap: "view",
        sessions: [{ key: "agent:main:main", sharingRole: "owner" }],
      });
      await textarea.waitFor();
      await button(page, "Dictation", true).hover();
      await button(page, "Microphone input", true).click();
      await captureComposer(page, "guest-dictation-ready.png");
      await captureFullPage(page, "guest-dictation-capabilities");
      await page.keyboard.press("Escape");
      await expect
        .poll(async () => (await gateway.getRequests("talk.catalog")).length)
        .toBeGreaterThan(0);
      expect((await gateway.getRequests("talk.catalog"))[0]?.params).toEqual({
        sessionKey: "agent:main:main",
      });
      expect(await gateway.getRequests("talk.config")).toHaveLength(0);
      const composerHeight = () =>
        page
          .locator(".agent-chat__composer-shell")
          .evaluate((shell) => shell.getBoundingClientRect().height);
      const idleHeight = await composerHeight();
      await button(page, "Dictation", true).click();
      await gateway.waitForRequest("talk.session.create");
      await admit();
      await emit("Guest dictation stays in this draft.");
      await expectDraft(textarea, "Guest dictation stays in this draft.");
      // The listening status shares the button row, so the draft does not move.
      await page.locator(".agent-chat__dictation-phase--listening").waitFor();
      expect(await composerHeight()).toBe(idleHeight);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await button(page, "Stop and keep text", true).click();
      await gateway.waitForRequest("talk.session.close");
      await emit("Guest dictation stays in this draft.", true);
      await close();
      await expect.poll(() => textarea.isEditable()).toBe(true);
      await captureComposer(page, "guest-dictation-transcript.png");
    }));

  it.each([
    { role: "guest", scopes: ["operator.sessions.write"] },
    {
      role: "session writer with operator read",
      scopes: ["operator.read", "operator.sessions.write"],
    },
  ])("creates one new $role session for dictation and sends into the same session", ({ scopes }) =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const key = "agent:main:guest-dictation-draft";
      const { gateway, textarea, admit, emit, close } = await openDictation(page, {
        route: "new",
        operatorScopes: scopes,
        operatorSessionCap: "view",
        methodResponses: {
          "sessions.create": { key, initialRun: { status: "idle" } },
        },
      });
      await textarea.waitFor();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await button(page, "Dictate", true).click();
      await admit();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect((await gateway.getRequests("talk.session.create"))[0]?.params).toMatchObject({
        sessionKey: key,
        mode: "transcription",
      });
      await emit("Start with this dictated task.");
      await button(page, "Stop and keep text", true).click();
      await gateway.waitForRequest("talk.session.close");
      await emit("Start with this dictated task.", true);
      await close();
      await expect.poll(() => textarea.isEditable()).toBe(true);
      await expectDraft(textarea, "Start with this dictated task.");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await button(page, "Start session", true).click();
      await gateway.waitForRequest("chat.send");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect((await gateway.getRequests("chat.send")).map((request) => request.params)).toEqual([
        expect.objectContaining({ sessionKey: key, message: "Start with this dictated task." }),
      ]);
    }),
  );

  it.each([false, true])(
    "dictates during a running turn and sends explicitly (wait for completion: %s)",
    (waitForCompletion) =>
      suite.withPage(
        { permissions: ["microphone"], viewport: { width: 390, height: 844 } },
        async ({ page }) => {
          const { gateway, textarea, admit, emit, close } = await openDictation(page, {
            heldMethods: ["chat.send"],
            sessionInfo: {
              key: "agent:main:main",
              activeRunIds: ["active-dictation-run"],
              hasActiveRun: true,
            },
            inFlightRun: {
              runId: "active-dictation-run",
              text: "I’m reviewing the next steps.",
            },
          });
          const microphone = button(page, "Dictation", true);
          await button(page, "Stop", true).waitFor();
          await page
            .locator('[data-chat-talk-capability="dictation"]')
            .waitFor({ state: "detached" });
          const capture = async (stage: string) => {
            const surface = page.locator(".agent-chat__composer-shell");
            const frame = await takeControlUiScreenshotFrame(page, surface, [textarea], {
              animations: "disabled",
            });
            await writeFile(
              path.join(suite.artifactDir, `${stage}-${waitForCompletion}.png`),
              frame.png,
            );
          };
          await capture("active-turn-microphone");
          expect(await microphone.isEnabled()).toBe(true);
          await microphone.click();
          await admit();
          await emit("Please check the tests too.");
          await expectDraft(textarea, "Please check the tests too.");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          if (waitForCompletion) {
            await gateway.emitChatFinal({
              runId: "active-dictation-run",
              text: "Review complete.",
            });
            await page
              .locator(".chat-bubble")
              .getByText("Review complete.", { exact: true })
              .waitFor();
            const composer = page.locator(".agent-chat__input--dictating");
            const phase = composer.locator(".agent-chat__dictation-phase");
            const stop = composer.getByRole("button", { name: "Stop and keep text" });
            const send = composer.getByRole("button", { name: "Send", exact: true });
            // Phones drop the label; the timeline alone shows listening.
            await expect.poll(() => phase.isVisible()).toBe(false);
            await expect
              .poll(() => phase.textContent().then((text) => text?.trim()))
              .toBe("Listening…");
            expect(await composer.locator(".agent-chat__dictation-wave").count()).toBe(0);
            expect(await composer.locator(".agent-chat__dictation-elapsed").count()).toBe(0);
            await expect.poll(() => stop.isVisible()).toBe(true);
            await expect.poll(() => send.isVisible()).toBe(true);
            await captureComposer(page, "dictation-status-actions.png");
            await captureFullPage(page, "dictation-active");
            // Observe controls in one frame while the dictation owner can republish.
            const layout = await composer.evaluate((element) => {
              const composerBox = element.getBoundingClientRect();
              const controls = [
                ".agent-chat__dictation-status .agent-chat__voice-activity",
                ".chat-talk-control .chat-send-btn--dictating",
                ".chat-send-btn--dictation-commit",
              ].map((selector) => {
                const control = element.querySelector(selector);
                if (!control?.checkVisibility({ visibilityProperty: true })) {
                  return false;
                }
                const box = control.getBoundingClientRect();
                return (
                  box.width > 0 &&
                  box.height > 0 &&
                  box.x >= composerBox.x &&
                  box.right <= composerBox.right
                );
              });
              return { composerSized: composerBox.width > 0 && composerBox.height > 0, controls };
            });
            expect(layout).toEqual({ composerSized: true, controls: [true, true, true] });
            await button(page, "Stop and keep text", true).click();
            await gateway.waitForRequest("talk.session.close");
            await close();
            await expectDraft(textarea, "Please check the tests too.");
            await expect.poll(() => microphone.isVisible()).toBe(true);
            const microphoneColors = await microphone.evaluate((element) => ({
              button: getComputedStyle(element).color,
              icon: getComputedStyle(element.querySelector("svg")!).color,
            }));
            expect(microphoneColors.icon).toBe(microphoneColors.button);
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          }
          await capture("dictated-draft");
          await button(page, waitForCompletion ? "Send message" : "Send", true).click();
          if (!waitForCompletion) {
            await gateway.waitForRequest("talk.session.close");
            await close();
          }
          const request = await gateway.waitForRequest("chat.send");
          expect(request.params).toMatchObject({ message: "Please check the tests too." });
          await expectDraft(textarea, "");
          // The local user bubble acknowledges Send before the held Gateway ACK.
          await page
            .locator(".chat-bubble")
            .getByText("Please check the tests too.", { exact: true })
            .waitFor();
          await capture("dictation-send-pending");
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await gateway.resolveDeferred("chat.send");
        },
      ),
  );

  it.each([
    { name: "selection replacement", start: 5, end: 7, expected: "ship please", cancel: false },
    { name: "cancel after blur", start: 7, end: 7, expected: "ship it please", cancel: true },
  ])("preserves the draft through $name", ({ name, start, end, expected, cancel }) =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway, textarea, admit, emit, close } = await openDictation(page);
      await textarea.fill("ship it");
      await textarea.evaluate(
        (element: HTMLTextAreaElement, selection) =>
          element.setSelectionRange(selection.start, selection.end),
        { start, end },
      );
      await button(page, "Dictation", true).click();
      await admit();
      await emit("please");
      await expectDraft(textarea, expected);
      await page.mouse.move(0, 0);
      const dictationStop = button(page, "Stop and keep text");
      await dictationStop.evaluate(finishElementAnimations);
      expect(
        await dictationStop.evaluate((element) => {
          const textColor = document.createElement("span");
          textColor.style.color = "var(--text-strong)";
          element.append(textColor);
          const matches = getComputedStyle(element).color === getComputedStyle(textColor).color;
          textColor.remove();
          return matches;
        }),
      ).toBe(true);
      if (cancel) {
        await button(page, "Collapse sidebar", true).click();
        await page.locator(".shell--nav-collapsed").waitFor();
        expect(await isFocused(textarea)).toBe(false);
        await page.keyboard.press("Escape");
      } else {
        await button(page, "Stop and keep text").click();
      }
      await gateway.waitForRequest("talk.session.close");
      if (!cancel) {
        await close();
      }
      const committedDraft = cancel ? "ship it" : expected;
      await expectDraft(textarea, committedDraft);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await captureComposer(page, `dictation-${name.replaceAll(" ", "-")}-committed.png`);
      expect(await textarea.inputValue()).toBe(committedDraft);
    }),
  );

  it.each([
    ["captured selection", "chat", null, "ship please now it"],
    ["live draft edits", "chat", "ship it today", "ship it today please now"],
    ["new-session edits", "new", "keep draft today", "keep draft today spoken task"],
  ] as const)(
    "keeps every matching final after Stop with %s",
    (_name, route, editedDraft, expected) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const isNew = route === "new";
        const { gateway, textarea, admit, emit, close } = await openDictation(page, {
          route,
          deferredMethods: ["talk.session.create", "talk.session.close"],
        });
        await textarea.fill(isNew ? "keep draft" : "ship it");
        if (isNew) {
          await button(page, "Dictate", true).click();
          await admit();
        } else {
          await textarea.evaluate((element: HTMLTextAreaElement) =>
            element.setSelectionRange(5, 5),
          );
          await button(page, "Dictation", true).click();
          await admit();
        }
        await button(page, "Stop and keep text").click();
        await gateway.waitForRequest("talk.session.close");
        if (editedDraft) {
          await textarea.fill(editedDraft);
        }

        if (!isNew) {
          await emit("ignore this", true, "stale-dictation");
        }
        for (const text of isNew ? ["spoken", "task"] : ["please", "now"]) {
          await emit(text, true);
        }
        await close();
        if (!isNew) {
          await captureComposer(page, "dictation-late-finals.png");
        }
        await expectDraft(textarea, expected);
        expect(await gateway.getRequests(isNew ? "sessions.create" : "chat.send")).toHaveLength(0);
        if (isNew) {
          await captureComposer(page, "dictation-new-session-late-finals.png");
        }
      }),
  );

  it("restores the new-session image drop highlight after keeping dictated text", () =>
    suite.withPage(
      {
        permissions: ["microphone"],
        viewport: { width: 1056, height: 740 },
        colorScheme: "dark",
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const { gateway, textarea, admit, emit, close } = await openDictation(page, {
          route: "new",
        });
        await button(page, "Dictate", true).click();
        await admit();
        await emit("Describe this image");
        await expectDraft(textarea, "Describe this image");

        const input = page.locator(".new-session-page__composer > .agent-chat__input");
        const tintOpacity = () =>
          input.evaluate((element) => Number(getComputedStyle(element, "::before").opacity));
        expect(await tintOpacity()).toBe(0);
        const transfer = await page.evaluateHandle((base64) => {
          const data = new DataTransfer();
          data.items.add(
            new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], "pixel.png", {
              type: "image/png",
            }),
          );
          return data;
        }, ONE_PIXEL_PNG_B64);
        const drag = (type: string) => textarea.dispatchEvent(type, { dataTransfer: transfer });
        try {
          await drag("dragenter");
          await drag("dragover");
          expect(await tintOpacity()).toBe(0);
          const draft = "Describe this image in detail";
          await emit(draft);
          await expectDraft(textarea, draft);
          await drag("dragleave");

          await button(page, "Stop and keep text", true).click();
          await gateway.waitForRequest("talk.session.close");
          await emit(draft, true);
          await close();
          await expect.poll(() => textarea.isEditable()).toBe(true);

          await drag("dragenter");
          await drag("dragover");
          await expect.poll(tintOpacity).toBeGreaterThan(0);
          await expectDraft(textarea, draft);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await captureFullPage(page, "dictation-image-drag.png");
          }
          await drag("dragleave");
          await expect.poll(tintOpacity).toBe(0);
        } finally {
          await transfer.dispose();
        }
      },
    ));

  it("cancels new-session dictation after dismissing its tooltip", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway, textarea, admit, emit } = await openDictation(page, { route: "new" });
      await textarea.fill("keep this draft");
      await button(page, "Dictate", true).click();
      await admit();
      await emit("discard this speech");
      await expect.poll(() => textarea.inputValue()).toContain("discard this speech");
      await emit("discard this speech", true);
      await expectDraft(textarea, "keep this draft discard this speech");
      await emit("too");
      await expectDraft(textarea, "keep this draft discard this speech too");
      await emit("", true);
      await expectDraft(textarea, "keep this draft discard this speech too");
      await captureComposer(page, "dictation-new-session-tooltip-preview.png");
      // Clicking Dictate changes the hovered button into Stop; its hover hint
      // can open while transcripts arrive. Establish which surface Escape owns.
      await textarea.hover();
      await textarea.focus();
      const openTooltips = page.locator("openclaw-tooltip .tooltip-surface[popover]:popover-open");
      await expect.poll(() => openTooltips.count()).toBe(0);
      const stop = button(page, "Stop and keep text");
      const tooltip = stop.locator("..").locator(".tooltip-surface[popover]");
      await stop.hover();
      await expect
        .poll(() => tooltip.evaluate((element) => element.matches(":popover-open")))
        .toBe(true);

      await page.keyboard.press("Escape");

      await expect
        .poll(() => tooltip.evaluate((element) => element.matches(":popover-open")))
        .toBe(false);
      expect(await textarea.inputValue()).toBe("keep this draft discard this speech too");
      expect(await readOnly(textarea)).toBe(true);
      expect(await isFocused(textarea)).toBe(true);
      expect(await gateway.getRequests("talk.session.close")).toHaveLength(0);
      await page.keyboard.press("Escape");
      await expectDraft(textarea, "keep this draft");
      await gateway.waitForRequest("talk.session.close");
      expect(await button(page, "Dictate", true).isVisible()).toBe(true);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      expect(await readOnly(textarea)).toBe(false);
      expect(await gateway.getRequests("talk.session.close")).toHaveLength(1);
      await captureComposer(page, "dictation-new-session-tooltip-cancelled.png");
    }));

  it.each([
    { route: "chat", width: 390, draft: "", resting: true },
    { route: "chat", width: 320, draft: "The rollout is ready.", resting: false },
    { route: "new", width: 390, draft: "The rollout is ready.", resting: false },
  ] as const)(
    "keeps pending-transcript status clear in $route on a $width px phone after Stop",
    ({ route, width, draft, resting }) =>
      suite.withPage(
        {
          permissions: ["microphone"],
          viewport: { width, height: 844 },
          isMobile: true,
          hasTouch: true,
        },
        async ({ page }) => {
          const { gateway, textarea, admit } = await openDictation(page, {
            route,
            deferredMethods: ["talk.session.create", "talk.session.close"],
          });
          await textarea.waitFor();
          if (draft) {
            await textarea.fill(draft);
          }
          const shell = page.locator(
            route === "new" ? ".new-session-page__composer" : ".agent-chat__composer-shell",
          );
          if (route === "chat") {
            await expect
              .poll(async () => (await shell.getAttribute("data-composer-resting")) === "true")
              .toBe(resting);
          }
          await shell
            .getByRole("button", {
              name: route === "new" ? "Dictate" : "Dictation",
              exact: true,
            })
            .click();
          await admit();
          await button(page, "Stop and keep text").click();
          await gateway.waitForRequest("talk.session.close");
          // Stop ends capture while the transcript is still pending, so the status stays.
          await expect.poll(() => shell.locator(".agent-chat__input--dictating").count()).toBe(0);
          const status = shell.locator(".agent-chat__dictation-status");
          await status.waitFor();
          const overlaps = await status.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return [
              ".agent-chat__composer-input-row",
              ".agent-chat__composer-controls button",
              ".agent-chat__composer-actions",
            ].flatMap((selector) =>
              [...element.closest(".agent-chat__input")!.querySelectorAll(selector)]
                .filter((target) => {
                  const other = target.getBoundingClientRect();
                  return (
                    other.top < box.bottom &&
                    box.top < other.bottom &&
                    other.left < box.right &&
                    box.left < other.right
                  );
                })
                .map(() => selector),
            );
          });
          expect(overlaps).toEqual([]);
          expect(
            await status.evaluate((element) => element.scrollWidth <= element.clientWidth),
          ).toBe(true);
          await expectDraft(textarea, draft);
          await captureComposer(page, `dictation-pending-${route}-${width}.png`);
        },
      ),
  );

  it("keeps the slow microphone permission hint whole and the starting highlight moving in a narrow composer", () =>
    suite.withPage(
      { permissions: ["microphone"], viewport: { width: 320, height: 720 } },
      async ({ page }) => {
        const { textarea } = await openDictation(page, { route: "new" });
        await textarea.waitFor();
        // A pending browser permission prompt keeps microphone acquisition open.
        await page.evaluate(() =>
          Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
            configurable: true,
            value: () => new Promise<MediaStream>(() => {}),
          }),
        );
        await button(page, "Dictate", true).click();
        const phase = page.locator(".agent-chat__dictation-phase");
        await expect
          .poll(() => phase.textContent())
          .toBe(
            "Waiting for microphone access. Bring this tab to the foreground and allow access if prompted.",
          );
        const clipped = await phase.evaluate(
          (element) =>
            element.scrollWidth > element.clientWidth ||
            element.getBoundingClientRect().right >
              element.closest(".agent-chat__dictation-status")!.getBoundingClientRect().right,
        );
        await captureComposer(page, "dictation-permission-hint-narrow.png");
        expect(clipped).toBe(false);
        // While the microphone opens, a highlight sweeps across the resting dots.
        const starting = page.locator('.agent-chat__voice-activity[data-status="connecting"]');
        const highlight = () =>
          starting.evaluate((element) => getComputedStyle(element, "::after").maskPosition);
        const firstHighlight = await highlight();
        await expect.poll(highlight).not.toBe(firstHighlight);
      },
    ));

  it("gates unavailable voice capabilities in the microphone picker", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        heldMethods: ["chat.startup", "talk.catalog"],
        historyMessages: [TALK_READY_HISTORY_MESSAGE],
        methodResponses: { "talk.catalog": catalog(false, false) },
      });
      await installTalkBrowserFixtures(page);
      await page.goto(`${suite.server.baseUrl}chat`);

      await gateway.waitForRequest("chat.startup");
      await gateway.waitForRequest("talk.catalog");
      await gateway.resolveDeferred("talk.catalog");
      await gateway.resolveDeferred("chat.startup");
      await page.getByText(TALK_READY_HISTORY_MESSAGE.content, { exact: true }).waitFor();
      await button(page, "Dictation", true).click();
      expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
      expect(await button(page, "Tap to talk", true).count()).toBe(0);
      const unavailable = page.locator('[data-status="unavailable"]');
      await expect.poll(() => unavailable.count()).toBe(1);
      const picker = page.locator(".chat-talk-input-picker");
      await expect.poll(() => picker.getByRole("menuitem", { name: /Configure/ }).count()).toBe(1);
      expect(
        await picker.getByRole("menuitem", { name: "Voice & Talk settings" }).isVisible(),
      ).toBe(true);
      await captureComposer(page, "microphone-picker-capability-gating.png");
      await captureFullPage(page, "microphone-picker-capability-gating-full");
      await picker.locator('[data-chat-talk-capability="dictation"]').focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/talk");
    }));
});
