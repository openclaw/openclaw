import type { Page, WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createStandardCloudProfile } from "../test-helpers/session-placement.ts";
import {
  FAKE_MEDIA_LAUNCH_OPTIONS,
  captureComposerProof,
  dispatchOpenAiTalkEvent,
  captureMicrophoneLossProof,
  captureVideoTalkProof,
  installBlockedMicrophoneFixture,
  installOpenAiTalkFixture,
  installTalkBrowserFixtures,
  installVideoTalkMediaFixture,
  TALK_READY_HISTORY_MESSAGE,
  videoTalkCatalog,
  waitForTalkReady,
} from "./browser-talk-start-stop.fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI browser Talk",
  browserLaunchOptions: FAKE_MEDIA_LAUNCH_OPTIONS,
});

const audio = {
  inputEncoding: "pcm16",
  inputSampleRateHz: 16_000,
  outputEncoding: "pcm16",
  outputSampleRateHz: 24_000,
};
const googleSession = (voiceSessionId: string, token = "browser-talk-e2e") => ({
  provider: "google",
  voiceSessionId,
  transport: "provider-websocket",
  protocol: "google-live-bidi",
  clientSecret: ["auth_tokens", token].join("/"),
  websocketUrl:
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained",
  audio,
});
const relaySession = (relaySessionId: string) => ({
  provider: "openai",
  transport: "gateway-relay",
  relaySessionId,
  audio,
});
function installTalkGateway(
  page: Page,
  clientSession: unknown,
  options: NonNullable<Parameters<typeof installMockGateway>[1]> = {},
) {
  return installMockGateway(page, {
    historyMessages: [TALK_READY_HISTORY_MESSAGE],
    ...options,
    methodResponses: { "talk.client.create": clientSession, ...options.methodResponses },
  });
}
async function completeGoogleSetup(
  page: Page,
  gateway: Awaited<ReturnType<typeof installTalkGateway>>,
) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as MockGatewayWindow).openclawControlUiE2eGateway
          ?.socketStates()
          .some(
            (socket) =>
              socket.url.startsWith("wss://generativelanguage.googleapis.com/") &&
              socket.readyState === WebSocket.OPEN,
          ),
      ),
    )
    .toBe(true);
  await gateway.deliverLatest({ setupComplete: {} });
  await page.locator('.agent-chat__voice-activity[data-status="listening"]').waitFor();
}
type TalkWindow = Window & {
  openclawTalkE2eState?: {
    meterLevel: number;
    constraints: unknown[];
    tracksStopped: number;
    inputProcessor?: {
      onaudioprocess?: (event: { inputBuffer: { getChannelData: () => Float32Array } }) => void;
    };
  };
  openclawVideoTalkE2e?: {
    dataChannelCreated: boolean;
    peer: { channel: EventTarget };
  };
  openclawVideoTalkTracks?: MediaStreamTrack[];
};
const inputReady = (page: Page) =>
  page.evaluate(() => (window as TalkWindow).openclawTalkE2eState?.inputProcessor != null);
async function feedAudio(page: Page, level = 0.25, frames = 1) {
  await page.evaluate(
    ({ level: sampleLevel, frames: frameCount }) => {
      const state = (window as TalkWindow).openclawTalkE2eState;
      if (state) {
        state.meterLevel = sampleLevel;
        for (let index = 0; index < frameCount; index += 1) {
          state.inputProcessor?.onaudioprocess?.({
            inputBuffer: { getChannelData: () => new Float32Array(4096).fill(sampleLevel) },
          });
        }
      }
    },
    { level, frames },
  );
}
const trackStates = (page: Page) =>
  page.evaluate(
    () => (window as TalkWindow).openclawVideoTalkTracks?.map((track) => track.readyState) ?? [],
  );
async function expectTalkRequests(gateway: Awaited<ReturnType<typeof installMockGateway>>) {
  expect(
    (await gateway.getRequests())
      .filter((entry) => entry.method.startsWith("talk."))
      .map((entry) => entry.method),
  ).toEqual(["talk.catalog", "talk.config", "talk.config", "talk.catalog", "talk.client.create"]);
}
async function startCamera(page: Page) {
  const button = page.getByRole("button", { name: "Turn camera on" });
  await expect.poll(() => button.isEnabled()).toBe(true);
  await button.click();
  const preview = page.locator('video[aria-label="Camera preview"]');
  await expect.poll(() => preview.isVisible()).toBe(true);
  await expect
    .poll(() => preview.evaluate((video) => (video as HTMLVideoElement).videoWidth))
    .toBeGreaterThan(0);
  return preview;
}
async function openTalk(page: Page, width = 1366, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`${suite.server.baseUrl}chat`);
  await waitForTalkReady(page);
}

suite.define(() => {
  it("resumes the same Google call after an unwarned connection limit", async () => {
    await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const gateway = await installTalkGateway(
        page,
        {
          ...googleSession("voice-resume-e2e"),
          initialMessage: { setup: { sessionResumption: {} } },
        },
        {
          webSocketPassthroughPrefixes: ["wss://generativelanguage.googleapis.com/"],
        },
      );
      await installTalkBrowserFixtures(page);
      const initial = Promise.withResolvers<WebSocketRoute>();
      const resumed = Promise.withResolvers<WebSocketRoute>();
      const audioReceived = Promise.withResolvers<void>();
      const resumedAudio = Promise.withResolvers<void>();
      const setups: unknown[] = [];
      let connectionCount = 0;
      await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (socket) => {
        const first = connectionCount++ === 0;
        socket.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as {
            setup?: unknown;
            realtimeInput?: { audio?: unknown };
          };
          if (frame.setup) {
            setups.push(frame.setup);
            socket.send(JSON.stringify({ setupComplete: {} }));
            (setups.length === 1 ? initial : resumed).resolve(socket);
          }
          if (frame.realtimeInput?.audio) {
            (first ? audioReceived : resumedAudio).resolve();
          }
        });
      });
      await openTalk(page);
      await page.getByRole("button", { name: "Tap to talk" }).click();
      const socket = await initial.promise;
      await page.locator('.agent-chat__voice-activity[data-status="listening"]').waitFor();
      await feedAudio(page);
      await audioReceived.promise;
      await page.clock.install();
      await page.clock.fastForward(600_000);
      await page.screenshot({ path: `${suite.artifactDir}/google-before-close.png` });
      socket.send(
        JSON.stringify({
          sessionResumptionUpdate: { resumable: true, newHandle: "latest-call-handle" },
        }),
      );
      await socket.close({ code: 1011, reason: "The service is currently unavailable." });
      const outcome = await Promise.race([
        resumed.promise.then(() => "resumed"),
        page
          .getByText("Realtime connection closed", { exact: true })
          .waitFor()
          .then(() => "ended"),
      ]);
      if (outcome === "resumed") {
        await page.locator('.agent-chat__voice-activity[data-status="listening"]').waitFor();
        await feedAudio(page);
        await resumedAudio.promise;
      }
      await page.screenshot({ path: `${suite.artifactDir}/google-after-close.png` });
      console.log(
        JSON.stringify({
          normalAudioDelivered: true,
          elapsedMs: 600_000,
          outcome,
          sockets: setups.length,
        }),
      );
      expect(outcome).toBe("resumed");
      expect(setups.at(-1)).toMatchObject({ sessionResumption: { handle: "latest-call-handle" } });
      expect(await gateway.getRequests("talk.client.create")).toHaveLength(1);
      await page.getByRole("button", { name: "Stop voice input" }).click();
      await page.getByRole("button", { name: "Tap to talk" }).waitFor();
    });
  });

  it.each(["gateway-relay", "webrtc"] as const)(
    "restarts after remote %s completion with one click",
    async (transport) => {
      await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const gateway = await installTalkGateway(
          page,
          transport === "gateway-relay"
            ? relaySession("remote-end")
            : {
                provider: "openai",
                transport,
                voiceSessionId: "remote-end",
                clientSecret: "fixture-secret",
                offerUrl: "https://api.openai.com/v1/realtime/calls",
              },
        );
        if (transport === "gateway-relay") {
          await installTalkBrowserFixtures(page);
        } else {
          await installOpenAiTalkFixture(page);
        }
        await openTalk(page);
        const toggle = page.getByRole("button", { name: "Tap to talk", exact: true });
        await toggle.click();
        await gateway.waitForRequest("talk.client.create");
        if (transport === "gateway-relay") {
          await expect.poll(() => inputReady(page)).toBe(true);
          await gateway.emitGatewayEvent("talk.event", {
            relaySessionId: "remote-end",
            type: "ready",
          });
          await gateway.emitGatewayEvent("talk.event", {
            relaySessionId: "remote-end",
            type: "transcript",
            role: "user",
            text: "Retained caption",
            final: true,
          });
          await gateway.emitGatewayEvent("talk.event", {
            relaySessionId: "remote-end",
            type: "close",
            reason: "completed",
          });
        } else {
          await page.waitForFunction(
            () => (window as TalkWindow).openclawVideoTalkE2e?.dataChannelCreated,
          );
          await dispatchOpenAiTalkEvent(page, {
            type: "session.closed",
            reason: "close_requested",
          });
        }
        await expect.poll(() => toggle.isVisible()).toBe(true);
        await captureComposerProof(suite, page, `remote-${transport}.png`);
        await expect
          .poll(() => page.getByText("The remote Talk session ended.").isVisible())
          .toBe(true);
        if (transport === "gateway-relay") {
          await expect
            .poll(() => page.getByText("Retained caption").first().isVisible())
            .toBe(true);
        }
        await toggle.click();
        await expect
          .poll(async () => (await gateway.getRequests("talk.client.create")).length)
          .toBe(2);
        expect(await gateway.getRequests("talk.session.close")).toHaveLength(0);
      });
    },
  );
  it.each(["direct", "reconnect"])("starts New Session Talk (%s)", async (scenario) => {
    await suite.withPage(
      {
        locale: "en-US",
        viewport: { width: 430, height: 820 },
        reducedMotion: "reduce",
        permissions: ["microphone"],
      },
      async ({ page }) => {
        const sessionKey = "agent:main:new-voice-chat";
        const relaySessionId = "new-voice-chat-relay";
        const gateway = await installTalkGateway(page, relaySession(relaySessionId), {
          historyMessages: [],
          heldMethods: ["sessions.create"],
        });
        await installTalkBrowserFixtures(page);
        await page.goto(`${suite.server.baseUrl}new`);

        const talk = page.getByRole("button", { name: "Tap to talk", exact: true });
        const draft = page.locator(".new-session-page__message");
        const start = page.getByRole("button", { name: "Start session", exact: true });
        await talk.waitFor();
        const talkBox = await talk.boundingBox();
        await draft.fill("A typed first message");
        await expect.poll(() => start.isEnabled()).toBe(true);
        expect(await talk.count()).toBe(0);
        expect(await start.boundingBox()).toEqual(talkBox);
        await draft.clear();
        await talk.click();

        const { params } = await gateway.waitForRequest("sessions.create");
        expect(params).toMatchObject({
          agentId: "main",
          message: "",
          idempotencyKey: expect.any(String),
        });
        const reconnecting = scenario === "reconnect";
        if (reconnecting) {
          await gateway.closeLatest(1012, "Reconnect during voice session creation");
          expect((await gateway.waitForRequest("sessions.create", { after: 1 })).params).toEqual(
            params,
          );
        }
        expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
        await gateway.resolveDeferred("sessions.create", {
          key: sessionKey,
          sessionId: "new-voice",
        });
        expect((await gateway.waitForRequest("talk.client.create")).params).toMatchObject({
          sessionKey,
        });
        await expect.poll(() => inputReady(page)).toBe(true);
        await gateway.emitGatewayEvent("talk.event", { relaySessionId, type: "ready" });
        await page.locator('.agent-chat__voice-activity[data-status="listening"]').waitFor();
        expect(new URL(page.url()).pathname).toContain("new-voice-chat");
        expect(await gateway.getRequests("sessions.create")).toHaveLength(reconnecting ? 2 : 1);
        expect(await gateway.getRequests("talk.client.create")).toHaveLength(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await captureComposerProof(
          suite,
          page,
          reconnecting ? "new-session-reconnected-talk.png" : "new-session-connected.png",
        );
        await page.getByRole("button", { name: "Stop voice input" }).click();
        await gateway.waitForRequest("talk.session.close");
      },
    );
  });

  it("requires a first message for New Session placement even when Talk is ready", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const gateway = await installTalkGateway(page, relaySession("unused"), {
        workspaceGit: true,
        methodResponses: {
          "environments.list": {
            environments: ["paired-runner", "second-runner"].map((id) => ({
              id: `node:${id}`,
              type: "node",
              label: id,
              status: "available",
              sessionHost: true,
              workerSlots: { total: 1, available: 1 },
            })),
            profiles: [createStandardCloudProfile()],
          },
          "worktrees.branches": {
            branches: [{ kind: "local", name: "main" }],
            defaultBranch: "main",
            repositoryStatus: "git",
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      const talk = page.getByRole("button", { name: "Tap to talk", exact: true });
      const start = page.getByRole("button", { name: "Start session", exact: true });
      const draft = page.locator(".new-session-page__message");
      const where = page.locator("#new-session-where-trigger");
      const picker = page.locator("#new-session-where-popover");
      await talk.waitFor();

      for (const [target, attribute, value] of [
        ["cloud:aws", "data-cloud-profile", "aws"],
        ["device:paired-runner", "data-device-id", "paired-runner"],
        ["auto-device", "data-auto-device", "true"],
      ] as const) {
        await where.click();
        await picker.locator(`[data-value="${target}"]`).click();
        await expect.poll(() => where.getAttribute(attribute)).toBe(value);
        if (await picker.isVisible()) {
          await page.keyboard.press("Escape");
        }
        await draft.fill("Start on this destination");
        await expect.poll(() => start.isEnabled()).toBe(true);
        await draft.clear();
        expect(await talk.count(), target).toBe(0);
        expect(await start.isDisabled(), target).toBe(true);
      }
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
    });
  });

  it("keeps the new composer available when voice session creation fails", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const gateway = await installTalkGateway(page, relaySession("unused"), {
        deferredMethods: ["sessions.create"],
      });
      await page.goto(`${suite.server.baseUrl}new`);
      const talk = page.getByRole("button", { name: "Tap to talk", exact: true });
      await talk.click();
      await gateway.waitForRequest("sessions.create");
      await gateway.rejectDeferred("sessions.create", {
        code: "UNAVAILABLE",
        message: "Could not create the voice session",
      });
      await page.getByText("Could not create the voice session", { exact: true }).waitFor();
      await expect.poll(() => talk.isEnabled()).toBe(true);
      expect(new URL(page.url()).pathname).toBe("/new");
      expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
    });
  });

  it("shares the filled composer primary action between idle Talk and Send", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await installTalkGateway(page, relaySession("voice-slot"));
      await openTalk(page);
      const composer = page.locator(".agent-chat__composer-shell");
      const draft = composer.locator("textarea");
      const talk = composer.getByRole("button", { name: "Tap to talk", exact: true });
      const send = composer.locator(".chat-send-btn--send");
      const dictation = composer.locator(".chat-talk-control > openclaw-tooltip > button");
      const primaryStyle = (button: typeof talk) =>
        button.evaluate((element) => {
          const style = getComputedStyle(element);
          const icon = getComputedStyle(element.querySelector("svg")!);
          return {
            background: style.backgroundColor,
            clip: style.backgroundClip,
            radius: style.borderRadius,
            padding: style.padding,
            glyphColor: icon.color,
            glyphWidth: icon.width,
          };
        });
      await talk.waitFor();
      const idleBox = await talk.boundingBox();
      const idleStyle = await primaryStyle(talk);
      await captureComposerProof(suite, page, "primary-slot-idle.png");
      const idleSendCount = await send.count();

      await draft.fill("Can you summarize the launch checklist?");
      await expect.poll(() => send.isEnabled()).toBe(true);
      await captureComposerProof(suite, page, "primary-slot-draft.png");
      expect(await talk.count()).toBe(0);
      expect(idleSendCount).toBe(0);
      expect(idleBox).not.toBeNull();
      expect(await send.boundingBox()).toEqual(idleBox);
      expect(await dictation.isEnabled()).toBe(true);
      expect(idleStyle.background).not.toBe("rgba(0, 0, 0, 0)");
      expect(idleStyle).toEqual(await primaryStyle(send));

      await send.hover();
      await expect
        .poll(async () => (await primaryStyle(send)).background)
        .not.toBe(idleStyle.background);
      await send.evaluate(finishElementAnimations);
      const hoverStyle = await primaryStyle(send);
      await page.keyboard.press("Tab");
      await send.focus();
      const focusOutline = await send.evaluate((button) => getComputedStyle(button).outline);
      expect(focusOutline).toContain("solid");
      await page.mouse.move(0, 0);

      await draft.clear();
      await talk.waitFor();
      expect(await send.count()).toBe(0);
      await talk.hover();
      await expect.poll(() => primaryStyle(talk)).toEqual(hoverStyle);
      await page.keyboard.press("Tab");
      await talk.focus();
      expect(await talk.evaluate((button) => getComputedStyle(button).outline)).toBe(focusOutline);
      await page.mouse.move(0, 0);
      await draft.focus();
      await page.setViewportSize({ width: 320, height: 844 });
      await expect
        .poll(async () => (await primaryStyle(talk)).background)
        .toBe(idleStyle.background);
      const narrowStyle = await primaryStyle(talk);
      const narrowBox = await talk.boundingBox();
      await captureComposerProof(suite, page, "primary-slot-idle-narrow.png");
      await composer.locator(".agent-chat__file-input").setInputFiles({
        name: "checklist.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Synthetic checklist for the attachment-only draft"),
      });
      await expect.poll(() => send.isEnabled()).toBe(true);
      expect(await draft.inputValue()).toBe("");
      expect(await talk.count()).toBe(0);
      expect(narrowBox).not.toBeNull();
      expect(await send.boundingBox()).toEqual(narrowBox);
      await expect.poll(() => primaryStyle(send)).toEqual(narrowStyle);
      expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
    });
  });

  it("keeps reduced-motion voice activity readable in a narrow viewport", async () => {
    await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const gateway = await installTalkGateway(page, googleSession("voice-browser-talk-e2e"), {
        deferredMethods: ["talk.client.create", "talk.client.toolCall"],
        webSocketPassthroughPrefixes: ["wss://generativelanguage.googleapis.com/"],
      });
      await installTalkBrowserFixtures(page);
      const provider = Promise.withResolvers<WebSocketRoute>();
      await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (socket) => {
        socket.onMessage((message) => {
          const frame = JSON.parse(message.toString()) as { setup?: unknown };
          if (frame.setup) {
            provider.resolve(socket);
          }
        });
      });

      await page.emulateMedia({ reducedMotion: "reduce" });
      const tapToTalk = page.getByRole("button", { name: "Tap to talk" });
      const activity = page.locator(".agent-chat__voice-activity");
      const stillShape = () =>
        activity.evaluate((element) => {
          const before = getComputedStyle(element, "::before");
          return `${before.opacity} ${before.backgroundSize} ${getComputedStyle(element, "::after").content}`;
        });
      await openTalk(page, 320, 720);
      await tapToTalk.click();

      await expect
        .poll(() => page.locator('.agent-chat__voice-activity[data-status="connecting"]').count())
        .toBe(1);
      await expect
        .poll(() =>
          page.locator('button[aria-label="Stop voice input"] .agent-chat__voice-activity').count(),
        )
        .toBe(1);
      const pillBox = await page.getByRole("button", { name: "Stop voice input" }).boundingBox();
      expect(pillBox?.width ?? 0).toBeGreaterThanOrEqual(60);
      await expect
        .poll(() =>
          activity.evaluate((element) => getComputedStyle(element, "::after").animationName),
        )
        .toBe("none");
      const connectingShape = await stillShape();

      await gateway.waitForRequest("talk.client.create");
      await gateway.resolveDeferred("talk.client.create");
      const providerSocket = await provider.promise;
      providerSocket.send(JSON.stringify({ setupComplete: {} }));
      await expect
        .poll(() => page.locator('.agent-chat__voice-activity[data-status="listening"]').count())
        .toBe(1);
      const listeningShape = await stillShape();
      expect(listeningShape).not.toBe(connectingShape);

      await feedAudio(page);
      await expect
        .poll(async () => Number(await activity.getAttribute("data-level")))
        .toBeGreaterThan(0);
      await expect.poll(stillShape).toBe(listeningShape);
      providerSocket.send(
        JSON.stringify({
          toolCall: {
            functionCalls: [
              { id: "consult", name: "openclaw_agent_consult", args: { question: "?" } },
            ],
          },
        }),
      );
      await expect.poll(() => activity.getAttribute("data-status")).toBe("thinking");
      expect(await stillShape()).not.toBe(listeningShape);

      await page.getByRole("button", { name: "Stop voice input" }).click();
      await expect.poll(() => tapToTalk.isVisible()).toBe(true);
      await expect.poll(() => activity.count()).toBe(0);
    });
  });

  it("keeps stop-voice and stop-run controls visually distinct while both are active", async () => {
    await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const gateway = await installTalkGateway(page, googleSession("voice-controls-e2e"), {
        inFlightRun: { runId: "active-run", text: "Working on it." },
        sessionInfo: { activeRunIds: ["active-run"], hasActiveRun: true, key: "agent:main:main" },
      });
      await installTalkBrowserFixtures(page);

      await openTalk(page);
      await page.getByRole("button", { name: "Dictation", exact: true }).hover();
      await page.getByRole("button", { name: "Microphone input", exact: true }).click();
      await page.getByRole("menuitem", { name: "Tap to talk", exact: true }).click();
      await gateway.waitForRequest("talk.client.create");
      await completeGoogleSetup(page, gateway);
      const stopVoice = page.getByRole("button", { name: "Stop voice input" });
      await expect.poll(() => stopVoice.isVisible()).toBe(true);
      await page.mouse.move(0, 0);
      await stopVoice.evaluate(finishElementAnimations);
      const voiceAppearance = await stopVoice.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const meter = element.querySelector(".agent-chat__voice-activity")?.getBoundingClientRect();
        return {
          width: bounds.width,
          background: getComputedStyle(element).backgroundColor,
          meterContained: meter != null && meter.left >= bounds.left && meter.right <= bounds.right,
        };
      });
      expect(voiceAppearance.width).toBeGreaterThanOrEqual(64);
      expect(voiceAppearance.background).toBe("rgba(0, 0, 0, 0)");
      expect(voiceAppearance.meterContained).toBe(true);
      const stopRun = page.getByRole("button", { name: "Stop", exact: true });
      await expect.poll(() => stopRun.isVisible()).toBe(true);
      await expect.poll(() => stopVoice.isVisible()).toBe(true);

      expect(await stopVoice.locator(".agent-chat__voice-activity").count()).toBe(1);
      expect(await page.locator(".chat-send-btn--stop").count()).toBe(1);

      await stopVoice.click();
      await expect.poll(() => stopVoice.count()).toBe(0);
      await expect.poll(() => stopRun.isVisible()).toBe(true);
      expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
    });
  });

  it("shows a decoded camera preview during OpenAI Talk and removes it on stop", async () => {
    await suite.withPage({ permissions: ["camera", "microphone"] }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        historyMessages: [TALK_READY_HISTORY_MESSAGE],
        methodResponses: {
          "talk.catalog": videoTalkCatalog("openai"),
          "talk.client.create": {
            provider: "openai",
            voiceSessionId: "voice-openai-video-e2e",
            transport: "webrtc",
            clientSecret: "test-client-secret",
            offerUrl: "https://api.openai.com/v1/realtime/calls",
          },
        },
      });
      await installOpenAiTalkFixture(page);

      await openTalk(page);

      await page.getByRole("button", { name: "Tap to talk" }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            Boolean((window as TalkWindow).openclawVideoTalkE2e?.dataChannelCreated),
          ),
        )
        .toBe(true);
      await page.evaluate(() => {
        const channel = (window as TalkWindow).openclawVideoTalkE2e?.peer.channel;
        channel?.dispatchEvent(new Event("open"));
      });
      const preview = await startCamera(page);
      const dimensions = await preview.evaluate((video) => ({
        height: (video as HTMLVideoElement).videoHeight,
        width: (video as HTMLVideoElement).videoWidth,
      }));
      expect(dimensions.height).toBeGreaterThan(0);
      expect(dimensions.width).toBeGreaterThan(0);
      await captureVideoTalkProof(suite, page, "live-camera-preview.png");
      await expectTalkRequests(gateway);

      await page.getByRole("button", { name: "Stop voice input" }).click();
      await expect.poll(() => preview.count()).toBe(0);
    });
  });

  it("starts Gemini Live Talk, enables a fake camera, and handles describe_view", async () => {
    await suite.withPage({ permissions: ["camera", "microphone"] }, async ({ page }) => {
      const gateway = await installTalkGateway(
        page,
        googleSession("voice-google-video-e2e", "browser-video-e2e"),
        {
          methodResponses: {
            "talk.catalog": videoTalkCatalog("google"),
          },
        },
      );
      const googleLiveMessages: unknown[] = [];
      const findMessage = (field: string, fragment: string) =>
        googleLiveMessages.find(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            field in message &&
            JSON.stringify(message).includes(fragment),
        );
      let describeViewSent = false;
      await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (ws) => {
        ws.onMessage((message) => {
          const parsed = JSON.parse(typeof message === "string" ? message : message.toString()) as {
            setup?: unknown;
            realtimeInput?: { video?: unknown };
          };
          googleLiveMessages.push(parsed);
          if (parsed.setup) {
            ws.send(JSON.stringify({ setupComplete: {} }));
            return;
          }
          if (parsed.realtimeInput?.video && !describeViewSent) {
            describeViewSent = true;
            ws.send(
              JSON.stringify({
                toolCall: {
                  functionCalls: [{ id: "call-camera", name: "describe_view", args: {} }],
                },
              }),
            );
          }
        });
      });
      await installVideoTalkMediaFixture(page, { camera: "native" });

      await page.setViewportSize({ width: 1366, height: 900 });
      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForTalkReady(page);
      await page.getByRole("button", { name: "Tap to talk" }).click();
      const request = await gateway.waitForRequest("talk.client.create");
      expect(request.params).toMatchObject({
        sessionKey: "agent:main:main",
      });
      const preview = await startCamera(page);
      await expect.poll(() => findMessage("realtimeInput", '"video"')).toBeDefined();
      await expect
        .poll(() => findMessage("toolResponse", '"cameraStreamActive":true'))
        .toBeDefined();
      const videoMessage = findMessage("realtimeInput", '"video"');
      expect(new TextEncoder().encode(JSON.stringify(videoMessage)).length).toBeLessThanOrEqual(
        512 * 1024,
      );
      await expectTalkRequests(gateway);
      await captureVideoTalkProof(suite, page, "05-gemini-live-camera-preview.png");

      await page.getByRole("button", { name: "Stop voice input" }).click();
      await expect.poll(() => preview.count()).toBe(0);
      expect(await trackStates(page)).toEqual(["ended", "ended"]);
    });
  });

  it("shows actionable guidance when Video Talk camera permission is blocked", async () => {
    await suite.withPage(undefined, async ({ page }) => {
      const gateway = await installTalkGateway(
        page,
        googleSession("voice-blocked-camera-e2e", "browser-video-denied"),
        {
          methodResponses: {
            "talk.catalog": videoTalkCatalog("google"),
          },
        },
      );
      await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (ws) => {
        ws.onMessage((message) => {
          const parsed = JSON.parse(typeof message === "string" ? message : message.toString()) as {
            setup?: unknown;
          };
          if (parsed.setup) {
            ws.send(JSON.stringify({ setupComplete: {} }));
          }
        });
      });
      await installVideoTalkMediaFixture(page, { camera: "blocked" });

      await page.setViewportSize({ width: 1366, height: 900 });
      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForTalkReady(page);
      await page.getByRole("button", { name: "Tap to talk" }).click();
      await gateway.waitForRequest("talk.client.create");
      const turnCameraOn = page.getByRole("button", { name: "Turn camera on" });
      await expect.poll(() => turnCameraOn.isEnabled()).toBe(true);
      await turnCameraOn.click();

      const alert = page.getByRole("alert");
      await expect.poll(() => alert.textContent()).toContain("Camera access is blocked.");
      await expect.poll(() => page.locator('video[aria-label="Camera preview"]').count()).toBe(0);
      await expect
        .poll(() => page.getByRole("button", { name: "Turn camera on" }).isVisible())
        .toBe(true);
      await captureVideoTalkProof(suite, page, "03-camera-permission-blocked.png");
      await page.getByRole("button", { name: "Stop voice input" }).click();
      expect(await trackStates(page)).toEqual(["ended"]);
    });
  });

  it.each(["Istanbul", "İstanbul"])("renders relay transcripts with %s overlap", async (place) => {
    await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const relaySessionId = "relay-e2e-transcript";
      const gateway = await installTalkGateway(page, relaySession(relaySessionId), {
        deferredMethods: ["talk.client.create"],
        methodResponses: {
          "talk.session.appendAudio": {},
          "talk.session.close": {},
        },
      });
      await installTalkBrowserFixtures(page);

      await openTalk(page);
      await page.getByRole("button", { name: "Tap to talk" }).click();
      await gateway.waitForRequest("talk.client.create");
      await gateway.resolveDeferred("talk.client.create");
      await expect.poll(() => inputReady(page)).toBe(true);
      await gateway.emitGatewayEvent("talk.event", { relaySessionId, type: "ready" });
      await expect
        .poll(() => page.locator('.agent-chat__voice-activity[data-status="listening"]').count())
        .toBe(1);
      const userText = `Meet in ${place} tomorrow`;
      for (const text of [`Meet in ${place}`, `${place} tomorrow`]) {
        await gateway.emitGatewayEvent("talk.event", {
          relaySessionId,
          type: "transcript",
          role: "user",
          text,
          final: false,
        });
      }
      await expect
        .poll(() =>
          page.locator(".agent-chat__voice-turn--user .agent-chat__voice-turn-text").textContent(),
        )
        .toBe(userText);
      await gateway.emitGatewayEvent("talk.event", {
        relaySessionId,
        type: "transcript",
        role: "user",
        text: userText,
        final: true,
      });
      const assistantText =
        "I'm ChatGPT, a conversational AI model designed to help answer questions, brainstorm ideas, and chat about pretty much anything you want to talk about today.";
      for (const char of assistantText) {
        await gateway.emitGatewayEvent("talk.event", {
          relaySessionId,
          type: "transcript",
          role: "assistant",
          text: char,
          final: false,
        });
      }

      const assistantTurnText = page.locator(
        ".agent-chat__voice-turn--assistant .agent-chat__voice-turn-text",
      );
      await expect.poll(() => assistantTurnText.textContent()).toBe(assistantText);

      const turnBounds = await page.locator(".agent-chat__voice-turn--assistant").boundingBox();
      expect(turnBounds).not.toBeNull();
      expect(turnBounds?.width ?? 0).toBeGreaterThanOrEqual(500);
      expect(turnBounds?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(120);
    });
  });

  it("keeps the call alive while relay microphone appends stall", async () => {
    await suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const relaySessionId = "relay-e2e-input-backpressure";
      const gateway = await installTalkGateway(page, relaySession(relaySessionId), {
        methodResponses: {
          "talk.session.appendAudio": {},
          "talk.session.close": {},
        },
      });
      await installTalkBrowserFixtures(page);

      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForTalkReady(page);
      for (let index = 0; index < 4; index += 1) {
        await gateway.deferNext("talk.session.appendAudio");
      }
      await page.getByRole("button", { name: "Tap to talk" }).click();
      await gateway.waitForRequest("talk.client.create");
      await expect.poll(() => inputReady(page)).toBe(true);
      await gateway.emitGatewayEvent("talk.event", { relaySessionId, type: "ready" });

      await feedAudio(page, 0.1, 5);

      await expect
        .poll(() =>
          gateway.getRequests("talk.session.appendAudio").then((requests) => requests.length),
        )
        .toBe(5);
      expect(await page.getByRole("alert").count()).toBe(0);
      expect(await gateway.getRequests("talk.session.close")).toHaveLength(0);
      await captureComposerProof(suite, page, "relay-input-backpressure-alive.png");
    });
  });

  it("closes a stale relay when stop and restart race its create response", async () => {
    await suite.withPage({ locale: "en-US", permissions: ["microphone"] }, async ({ page }) => {
      const currentRelaySessionId = "relay-current-e2e";
      const staleRelaySessionId = "relay-stale-e2e";
      const gateway = await installTalkGateway(page, relaySession(currentRelaySessionId), {
        featureCapabilities: ["talk-session-close-disposition"],
        methodResponses: {
          "talk.session.appendAudio": {},
          "talk.session.close": {},
        },
      });
      await installTalkBrowserFixtures(page);

      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForTalkReady(page);
      await gateway.deferNext("talk.client.create");

      await page.getByRole("button", { name: "Tap to talk" }).click();
      await expect
        .poll(() => gateway.getRequests("talk.client.create").then((requests) => requests.length))
        .toBe(1);
      await page.getByRole("button", { name: "Stop voice input" }).click();
      await page.getByRole("button", { name: "Tap to talk" }).click();
      await expect
        .poll(() => gateway.getRequests("talk.client.create").then((requests) => requests.length))
        .toBe(2);

      await expect
        .poll(() =>
          page.evaluate(() => {
            const state = (window as TalkWindow).openclawTalkE2eState;
            return {
              captures: state?.constraints.length,
              stopped: state?.tracksStopped,
              relayReady: state?.inputProcessor != null,
            };
          }),
        )
        .toEqual({ captures: 2, stopped: 1, relayReady: true });
      await gateway.emitGatewayEvent("talk.event", {
        relaySessionId: currentRelaySessionId,
        type: "ready",
      });
      await expect
        .poll(() => page.locator('.agent-chat__voice-activity[data-status="listening"]').count())
        .toBe(1);

      await gateway.resolveDeferred("talk.client.create", relaySession(staleRelaySessionId));
      await expect
        .poll(() => gateway.getRequests("talk.session.close"))
        .toEqual([
          expect.objectContaining({
            params: { sessionId: staleRelaySessionId },
          }),
        ]);

      await feedAudio(page, 0.1);
      await expect
        .poll(() => gateway.getRequests("talk.session.appendAudio"))
        .toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ sessionId: currentRelaySessionId }),
          }),
        ]);
      await expect
        .poll(() => page.getByRole("button", { name: "Stop voice input" }).isVisible())
        .toBe(true);

      await page.getByRole("button", { name: "Stop voice input" }).click();
      await expect
        .poll(() =>
          gateway
            .getRequests("talk.session.close")
            .then((requests) => requests.map((request) => request.params)),
        )
        .toEqual([
          { sessionId: staleRelaySessionId },
          { sessionId: currentRelaySessionId, disposition: "detach" },
        ]);
    });
  });

  it("shows actionable guidance when Talk microphone permission is blocked", async () => {
    await suite.withPage(undefined, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        historyMessages: [TALK_READY_HISTORY_MESSAGE],
      });
      await installBlockedMicrophoneFixture(page);

      await page.setViewportSize({ width: 320, height: 720 });
      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForTalkReady(page);
      await page.getByRole("button", { name: "Tap to talk" }).click();
      await expect
        .poll(() => page.locator(".agent-chat__composer-alert[role=status]").textContent())
        .toBe(
          "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
        );
      expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
      expect(await gateway.getRequests("talk.session.close")).toHaveLength(0);
      await expect
        .poll(() => page.getByRole("button", { name: "Tap to talk" }).isVisible())
        .toBe(true);
    });
  });

  it("keeps blocked microphone guidance readable in a narrow viewport", async () => {
    await suite.withPage(undefined, async ({ page }) => {
      await installMockGateway(page);
      await installBlockedMicrophoneFixture(page);

      await page.setViewportSize({ width: 320, height: 720 });
      await page.goto(`${suite.server.baseUrl}settings/appearance`);
      const microphonePicker = page.getByRole("combobox", { name: "Microphone input" });
      await microphonePicker.press("ArrowDown");
      await microphonePicker.press("Escape");

      const permissionAlert = page.getByRole("alert");
      await expect.poll(() => permissionAlert.isVisible()).toBe(true);
      const alertBounds = await permissionAlert.boundingBox();
      expect(alertBounds).not.toBeNull();
      expect(alertBounds?.x ?? 0).toBeGreaterThanOrEqual(0);
      expect((alertBounds?.x ?? 0) + (alertBounds?.width ?? 0)).toBeLessThanOrEqual(320);
      await expect
        .poll(() => permissionAlert.textContent())
        .toContain("Microphone access is blocked.");
      await captureMicrophoneLossProof(suite, page, "blocked-microphone.png");
    });
  });
});
