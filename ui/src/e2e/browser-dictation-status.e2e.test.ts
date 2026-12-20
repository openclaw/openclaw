import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  createControlUiMockBootstrapConfig,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { selectChatModel } from "../test-helpers/select-picker-e2e.ts";
import { createActiveSessionPlacement } from "../test-helpers/session-placement.ts";
import {
  captureVoiceProof,
  desktopSafari,
  desktopSafariOptions,
  emulateDesktopSafariTouch,
  phone,
  samplePhoneDictation,
  setPhoneProofMeter,
  safariDevices,
  withWebKitPhone,
} from "./browser-dictation-phone-proof.test-support.ts";
import {
  captureComposerProof,
  installTalkBrowserFixtures,
  TALK_READY_HISTORY_MESSAGE,
} from "./browser-talk-start-stop.fixtures.ts";
import { recordingScenario, runtimeModel } from "./chat-runtime-fixtures.test-support.ts";
import {
  controlUiE2eBuiltModuleRequest,
  failControlUiModuleForDocuments,
} from "./control-ui-built-module.test-support.ts";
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
    baseUrl = suite.server.baseUrl,
    ...options
  }: Parameters<typeof installMockGateway>[1] & {
    route?: "chat" | "new";
    baseUrl?: string;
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
  await installTalkBrowserFixtures(page, "dictation");
  await page.goto(`${baseUrl}${route}`);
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

async function exercisePhoneRecording(
  page: Page,
  entry: "empty" | "draft" | "active",
  baseUrl?: string,
  variant?: "narrow" | "ipad",
  safari?: keyof typeof safariDevices,
  talkReady = true,
) {
  const { gateway, textarea, admit, emit, close } = await openDictation(page, {
    baseUrl,
    historyMessages: [TALK_READY_HISTORY_MESSAGE],
    ...(entry === "active"
      ? {
          sessionInfo: { key: "agent:main:main", activeRunIds: ["review-run"], hasActiveRun: true },
          inFlightRun: { runId: "review-run", text: "Reviewing the sample notes." },
        }
      : {}),
    methodResponses: { "talk.catalog": catalog(true, talkReady) },
  });
  const shell = page.locator('.agent-chat__composer-shell[data-mobile-composer="true"]');
  const surface = shell.locator(".agent-chat__input--chat");
  const mic = surface.getByRole("button", { name: "Dictation", exact: true });
  const stop = surface.getByRole("button", { name: "Stop and keep text", exact: true });
  const attachment = surface.locator(".chat-attachments-preview");
  const initial = entry === "draft" ? "Review the agenda." : "";
  const talk = surface.locator(".chat-send-btn--talk-idle");
  await page.getByText(TALK_READY_HISTORY_MESSAGE.content, { exact: true }).waitFor();
  const sample = (stage: string) =>
    samplePhoneDictation(
      page,
      surface,
      suite.artifactDir,
      talkReady
        ? (safari ? `desktop-safari-${safari}` : (variant ?? entry)) + "-" + stage
        : undefined,
    );
  if (entry === "active") {
    const abort = surface.locator(".chat-send-btn--stop");
    const picker = surface.locator('button[aria-label="Microphone input"]');
    await abort.waitFor();
    const active = await sample("reply");
    expect(await abort.getAttribute("aria-label")).toBe("Stop");
    expect(active.abort?.hit).toBe(true);
    expect(active.mic?.hit).toBe(true);
    expect(await talk.count()).toBe(0);
    expect(
      await surface.locator(".agent-chat__composer-actions .chat-send-btn:visible").count(),
    ).toBe(2);
    expect(await picker.count()).toBe(0);
    expect(active.mic!.edge).toBeLessThanOrEqual(active.abort!.left);
    const plus = surface.getByRole("button", { name: "Add attachment", exact: true });
    const options = page.getByRole("menuitem", { name: "Microphone options", exact: true });
    const systemDefault = page.getByRole("menuitemradio", { name: "System default", exact: true });
    const startTalk = page.getByRole("menuitem", { name: "Tap to talk", exact: true });
    await plus.tap();
    await options.tap();
    await systemDefault.waitFor();
    if (talkReady) {
      await startTalk.waitFor();
      await page.screenshot({
        path: `${suite.artifactDir}/reply-menu.png`,
        animations: "disabled",
      });
    } else {
      expect(await startTalk.count()).toBe(0);
    }
    await systemDefault.tap();
    await systemDefault.waitFor({ state: "hidden" });
    expect(await isFocused(plus)).toBe(true);
    expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
    await mic.tap();
    await admit();
    await stop.waitFor();
    await stop.tap();
    await close();
    await mic.waitFor();
    await gateway.deferNext("sessions.abort");
    await abort.tap();
    await gateway.waitForRequest("sessions.abort");
    expect(await gateway.getRequests("sessions.abort")).toHaveLength(1);
    expect(await gateway.getRequests("talk.session.create")).toHaveLength(1);
    expect(await gateway.getRequests("talk.client.create")).toHaveLength(0);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    await mic.focus();
    const micNode = (await mic.elementHandle())!;
    await gateway.resolveDeferred("sessions.abort");
    await gateway.emitGatewayEvent("chat", {
      runId: "review-run",
      sessionKey: "agent:main:main",
      state: "aborted",
    });
    await mic.waitFor();
    expect(
      await micNode.evaluate((node) => node.isConnected && node === document.activeElement),
    ).toBe(true);
    if (talkReady) {
      await talk.tap();
      await gateway.waitForRequest("talk.client.create");
    }
    return;
  }
  await mic.waitFor();
  if (entry === "draft") {
    await textarea.tap();
    await textarea.fill(initial);
    await surface
      .locator(".agent-chat__file-input")
      .setInputFiles(fileURLToPath(new URL("../../public/favicon-32.png", import.meta.url)));
    await attachment.waitFor();
    if (safari) {
      await textarea.blur();
    } else {
      await textarea.focus();
    }
  }
  await (entry === "draft" ? surface.locator(".chat-send-btn--send") : talk).waitFor();
  await surface.evaluate(finishElementAnimations);
  expect(await isFocused(textarea)).toBe(entry === "draft" && !safari);
  const idle = await sample("idle");
  await setPhoneProofMeter(page);
  await mic.tap();
  await admit();
  const wave = surface.locator('.agent-chat__voice-activity[data-status="listening"]');
  await wave.locator("canvas[data-ready]").waitFor({ timeout: 5_000 });
  const recording = await sample("recording");
  expect.soft(await talk.isVisible()).toBe(false);
  await emit("Check the dates.");
  const draft = initial ? `${initial} Check the dates.` : "Check the dates.";
  await expectDraft(textarea, draft);
  expect(idle.resting === "single-line").toBe(entry === "empty");
  const ipad = safari === "iPad" || variant === "ipad";
  if (safari) {
    expect(recording).toMatchObject({ ipad, focused: false, keyboard: false });
    await textarea.focus();
    const focused = await sample("refocused");
    expect(focused).toMatchObject({
      focused: true,
      keyboard: false,
      send: { right: ipad ? 43 : 9 },
    });
    await textarea.blur();
    expect((await sample("reblurred")).send?.right).toBe(ipad ? 43 : 9);
  }
  for (const stage of [recording, await sample("transcript")]) {
    expect.soft(stage.ipad).toBe(ipad);
    expect.soft(stage.mic?.hit).toBe(true);
    expect.soft(stage.send?.hit).toBe(true);
    expect.soft(stage.mic!.left).toBeLessThan(idle.mic!.x);
    expect.soft(stage.mic!.edge).toBeGreaterThan(idle.mic!.x);
    expect.soft(stage.mic!.top).toBeLessThan(idle.mic!.y);
    expect.soft(stage.mic!.end).toBeGreaterThan(idle.mic!.y);
    if (ipad) {
      expect.soft(stage.send!.right).toBeGreaterThanOrEqual(36);
      expect.soft(stage.send!.right).toBeCloseTo(idle.send!.right, 0);
    } else {
      expect.soft(stage.send!.right).toBeCloseTo(9, 0);
    }
    if (entry === "empty") {
      expect.soft(stage.wave!.end).toBeLessThanOrEqual(stage.mic!.top);
    } else {
      expect.soft(stage.wave!.end).toBeGreaterThan(stage.mic!.top);
    }
  }
  if (variant === "ipad") {
    await surface.getByRole("button", { name: "Send", exact: true }).tap();
  } else {
    await stop.tap();
  }
  await gateway.waitForRequest("talk.session.close");
  await close();
  if (variant !== "ipad") {
    await mic.waitFor();
    await expectDraft(textarea, draft);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    if (entry === "draft") {
      expect(await attachment.isVisible()).toBe(true);
    }
    await surface.getByRole("button", { name: "Send message", exact: true }).tap();
  }
  const request = await gateway.waitForRequest("chat.send");
  expect(request.params).toMatchObject({
    message: draft,
    ...(entry === "draft"
      ? { attachments: [expect.objectContaining({ mimeType: "image/png" })] }
      : {}),
  });
  await expectDraft(textarea, "");
  expect(await gateway.getRequests("chat.send")).toHaveLength(1);
  expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
}

suite.define(() => {
  it.each([
    { initial: "inherited", from: "voice", placement: undefined },
    { initial: "inherited", from: "voice", placement: "root" },
    { initial: "inherited", from: "plain", placement: "moved" },
    { initial: null, from: "voice", placement: undefined },
    { initial: null, from: "plain", placement: undefined },
  ] as const)(
    "refreshes an open inherited recording target on a parent-only model change (initial: $initial, from: $from, placement: $placement)",
    ({ initial, from, placement }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const to = from === "voice" ? "plain" : "voice";
        const parent = {
          key: "agent:main:parent",
          sessionId: "parent",
          agentId: "main",
          modelProvider: "demo",
          model: from,
          modelOverrideSource: initial ? ("user" as const) : null,
          sessionModelRevision: "p1",
          updatedAt: 10,
        };
        const child = {
          key: "agent:main:main",
          sessionId: "child",
          agentId: "main",
          parentSessionKey: parent.key,
          ...(placement === "root"
            ? { sidebarRoot: true }
            : placement === "moved"
              ? { sidebarParentKey: "agent:main:destination" }
              : {}),
          modelProvider: "demo",
          model: from,
          modelOverrideSource: initial,
          sessionModelRevision: "c1",
          updatedAt: 10,
        };
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          agentModel: `demo/${from}`,
          sessions: [child, parent],
          methodResponses: {
            "models.list": { models: recordingScenario.models, sessionModelRevision: "c1" },
          },
        });
        const mic = page.locator(".chat-send-btn--voice");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(from === "voice" ? "Record audio" : "Dictation");
        const count = async () =>
          (await gateway.getRequests("models.list")).filter(
            (r) => asNullableRecord(r.params)?.sessionKey === child.key,
          ).length;
        const before = await count();
        const next = {
          ...child,
          modelOverrideSource: "inherited" as const,
          model: to,
          sessionModelRevision: "c2",
          updatedAt: 20,
        };
        const changed = {
          ...parent,
          modelOverrideSource: "user" as const,
          model: to,
          sessionModelRevision: "p2",
          updatedAt: 20,
        };
        await gateway.setMethodResponse("sessions.describe", {
          cases: [
            { match: { key: child.key }, response: { session: next } },
            { match: { key: parent.key }, response: { session: changed } },
          ],
        });
        await gateway.setMethodResponse("models.list", {
          models: recordingScenario.models,
          sessionModelRevision: "c2",
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          key: parent.key,
          sessionKey: parent.key,
          agentId: "main",
          reason: "patch",
          session: changed,
        });
        await expect.poll(count).toBeGreaterThan(before);
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(to === "voice" ? "Record audio" : "Dictation");
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );

  it.each([
    { locked: true, typed: true },
    { locked: true, typed: false },
    { locked: false, typed: false },
  ])(
    "keeps a retained model usable without a permitted default (locked: $locked, typed: $typed)",
    ({ locked, typed }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const { gateway, textarea } = await openDictation(page, {
          ...recordingScenario,
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "retained",
              model: "voice",
              modelProvider: "demo",
              modelSelectionLocked: locked,
              modelOverrideSource: locked ? "user" : "auto",
            },
          ],
          methodResponses: {
            "models.list": {
              models: recordingScenario.models.map((row) => ({
                ...row,
                manualSelectionAllowed: row.id !== "voice",
              })),
              modelSelectionPolicy: { restricted: true, defaultModel: null },
            },
          },
        });
        const mic = page.locator(".chat-send-btn--voice");
        await expect.poll(() => mic.getAttribute("aria-label")).toBe("Record audio");
        if (typed) {
          await textarea.fill("Typed control");
        } else {
          await mic.click();
        }
        const send = button(page, typed ? "Send message" : "Send", true);
        await expect.poll(() => send.isEnabled()).toBe(true);
        await send.click();
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject(
          typed
            ? { message: "Typed control" }
            : { attachments: [{ type: "native-audio", mimeType: "audio/wav" }] },
        );
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it.each([
    { visible: true, blocked: false },
    { visible: false, blocked: false },
    { visible: false, blocked: true },
  ])(
    "uses a locked recording model only when visible ($visible, blocked: $blocked)",
    ({ visible, blocked }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "voice-demo",
              modelSelectionLocked: true,
              ...(visible ? { model: "voice", modelProvider: "demo" } : {}),
            },
          ],
          methodResponses: {
            "models.list": {
              models: recordingScenario.models,
              modelSelectionPolicy: {
                restricted: true,
                defaultModel: blocked ? null : "demo/voice",
              },
            },
          },
        });
        const picker = page.locator('[data-chat-model-select="true"]');
        await expect
          .poll(() => picker.textContent())
          .toContain(visible ? "Voice" : "Session model");
        const mic = page.locator(".chat-send-btn--voice");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(visible ? "Record audio" : "Dictation");
        if (visible) {
          await mic.click();
          const send = button(page, "Send", true);
          await expect.poll(() => send.isEnabled()).toBe(true);
          await send.click();
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            attachments: [{ type: "native-audio", mimeType: "audio/wav" }],
          });
        } else if (blocked) {
          await page
            .getByText(
              "This session is locked to an unavailable model. Start a new session with a permitted model.",
              { exact: true },
            )
            .first()
            .waitFor({ timeout: 5000 });
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        } else {
          await mic.click();
          await gateway.waitForRequest("talk.session.create");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it.each(["missing", "retry"] as const)(
    "does not borrow audio for an agent-only %s selection",
    (kind) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const missing = kind === "missing";
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          agentModel: missing ? "custom/blocked" : "custom/voice",
          sessions: recordingScenario.sessions.map((row) => ({
            ...row,
            model: missing ? "removed" : "voice",
            modelProvider: missing ? "demo" : "custom",
            modelOverrideSource: missing ? "user" : null,
          })),
          methodResponses: {
            "models.list": {
              models: [
                ...recordingScenario.models,
                missing
                  ? { id: "removed", name: "removed", provider: "demo", available: false }
                  : runtimeModel("voice", "custom", "Blocked voice", [], {
                      input: ["text", "audio"],
                      manualSelectionAllowed: false,
                    }),
              ],
              modelSelectionPolicy: {
                restricted: true,
                defaultModel: missing ? "demo/voice" : null,
              },
            },
          },
        });
        const mic = page.locator(".chat-send-btn--voice");
        await expect.poll(() => mic.getAttribute("aria-label")).toBe("Dictation");
        if (missing) {
          await expect
            .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
            .toContain("removed");
        } else {
          await page
            .getByText("Choose a model", { exact: true })
            .first()
            .waitFor({ timeout: 5000 });
        }
        await mic.click();
        await gateway.waitForRequest("talk.session.create");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it("keeps dictation for an allowed missing pin until the operator denies it", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway } = await openDictation(page, {
        ...recordingScenario,
        models: [
          ...recordingScenario.models,
          runtimeModel("removed", "demo", "Former voice", [], { input: ["text", "audio"] }),
        ],
        sessions: recordingScenario.sessions.map((row) => ({
          ...row,
          model: "removed",
          modelOverrideSource: "user",
        })),
      });
      const picker = page.locator('[data-chat-model-select="true"]');
      const mic = page.locator(".chat-send-btn--voice");
      const refresh = async (allowed: boolean) => {
        await gateway.setMethodResponse("models.list", {
          models: [
            ...recordingScenario.models,
            ...(allowed
              ? [{ id: "removed", provider: "demo", name: "removed", available: false }]
              : []),
          ],
          modelSelectionPolicy: { restricted: true, defaultModel: "demo/voice" },
        });
        await gateway.emitGatewayEvent("chat.metadata.changed", {});
      };
      await expect.poll(() => picker.textContent()).toContain("Former voice");
      await expect
        .poll(() => mic.getAttribute("aria-label"), { message: "available saved voice" })
        .toBe("Record audio");
      await refresh(true);
      await expect.poll(() => picker.textContent()).toContain("removed");
      await expect
        .poll(() => mic.getAttribute("aria-label"), { message: "permitted missing pin" })
        .toBe("Dictation");
      await refresh(false);
      await expect.poll(() => picker.textContent()).toContain("Voice");
      await expect
        .poll(() => mic.getAttribute("aria-label"), { message: "denied pin replacement" })
        .toBe("Record audio");
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
    }));
  it.each([
    { saved: "plain", allowed: "voice", label: "Voice", action: "Record audio" },
    { saved: "voice", allowed: "plain", label: "Text only", action: "Dictation" },
    {
      saved: "plain",
      allowed: "voice",
      label: "Voice",
      action: "Record audio",
      previousRuntime: "codex",
    },
  ])(
    "follows the restricted picker default when $saved is removed (previous runtime: $previousRuntime)",
    ({ saved, allowed, label, action, previousRuntime }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          sessions: recordingScenario.sessions.map((row) => ({
            ...row,
            model: saved,
            ...(previousRuntime
              ? { agentRuntime: { id: previousRuntime, source: "session" as const } }
              : {}),
            modelOverrideSource: "user",
          })),
        });
        const picker = page.locator('[data-chat-model-select="true"]');
        const mic = page.locator(".chat-send-btn--voice");
        await expect
          .poll(() => picker.textContent())
          .toContain(saved === "voice" ? "Voice" : "Text only");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(saved === "voice" ? "Record audio" : "Dictation");
        await gateway.setMethodResponse("models.list", {
          models: recordingScenario.models.filter((model) => model.id === allowed),
          modelSelectionPolicy: { restricted: true, defaultModel: `demo/${allowed}` },
        });
        await gateway.emitGatewayEvent("chat.metadata.changed", {});
        await expect.poll(() => picker.textContent()).toContain(label);
        await expect.poll(() => mic.getAttribute("aria-label")).toBe(action);
        if (allowed === "voice") {
          await mic.click();
          const send = button(page, "Send", true);
          await expect.poll(() => send.isEnabled()).toBe(true);
          await send.click();
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            message: "",
            attachments: [
              {
                type: "native-audio",
                mimeType: "audio/wav",
                content: expect.stringMatching(/^UklGR/u),
              },
            ],
          });
          expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it.each([
    { source: "model", runtime: "openclaw", accepts: false },
    { source: "provider", runtime: "codex", accepts: true },
    { source: "implicit", runtime: "openclaw", accepts: false },
    { source: "session", runtime: "openclaw", accepts: true },
    { source: "session", runtime: "codex", accepts: false },
  ] as const)(
    "uses $source runtime provenance for an agent replacement with $runtime as an alternative",
    ({ source, runtime, accepts }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const parent = runtime === "openclaw" ? "codex" : "openclaw";
        const models = [
          runtimeModel("old", "openai", "Old", [], { manualSelectionAllowed: false }),
          runtimeModel("new", "openai", "Replacement", [], {
            agentRuntime: { id: parent, source: "model" },
            input: parent === "openclaw" ? ["text", "audio"] : ["text"],
            runtimeChoices: [
              {
                agentRuntime: { id: runtime, source: "model" },
                available: true,
                input: runtime === "openclaw" ? ["text", "audio"] : ["text"],
              },
            ],
          }),
        ];
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          models,
          agentModel: "openai/new",
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "replaced",
              model: "old",
              modelProvider: "openai",
              modelOverrideSource: "user",
              agentRuntime: { id: runtime, source },
            },
          ],
        });
        await expect
          .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
          .toContain("Replacement");
        const mic = page.locator(".chat-send-btn--voice");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(accepts ? "Record audio" : "Dictation");
        if (accepts) {
          await mic.click();
          const send = button(page, "Send", true);
          await expect.poll(() => send.isEnabled()).toBe(true);
          await send.click();
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            attachments: [{ type: "native-audio", mimeType: "audio/wav" }],
          });
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it.each([{ saved: "voice" }, { saved: "plain" }, { saved: "plain", stale: true }])(
    "uses the agent primary instead of a retained denied $saved pin (stale runtime: $stale)",
    ({ saved, stale }) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const allowed = saved === "voice" ? "plain" : "voice";
        const models = recordingScenario.models.map((model) => ({
          ...model,
          manualSelectionAllowed: model.id === allowed,
        }));
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          agentModel: `demo/${allowed}`,
          models,
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "fixture",
              model: saved,
              modelProvider: "demo",
              modelOverrideSource: "user",
              ...(stale ? { agentRuntime: { id: "codex", source: "session" as const } } : {}),
            },
          ],
        });
        await expect
          .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
          .toContain(allowed === "voice" ? "Voice" : "Text only");
        await expect
          .poll(() => page.locator(".chat-send-btn--voice").getAttribute("aria-label"))
          .toBe(allowed === "voice" ? "Record audio" : "Dictation");
        if (stale) {
          await button(page, "Record audio", true).click();
          const send = button(page, "Send", true);
          await expect.poll(() => send.isEnabled()).toBe(true);
          await send.click();
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            message: "",
            attachments: [
              {
                type: "native-audio",
                mimeType: "audio/wav",
                content: expect.stringMatching(/^UklGR/u),
              },
            ],
          });
          expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
          expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
        }
      }),
  );
  it("keeps the displayed replacement when clearing a hidden model's runtime pin", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway } = await openDictation(page, {
        ...recordingScenario,
        agentModel: "demo/plain",
        historyMessages: [],
        sessions: [
          {
            key: "agent:main:main",
            sessionId: "restricted",
            agentRuntime: { id: "openclaw", source: "session" },
          },
        ],
        methodResponses: {
          "models.list": {
            models: recordingScenario.models,
            modelSelectionPolicy: { restricted: true, defaultModel: "demo/voice" },
          },
        },
      });
      const picker = page.locator('[data-chat-model-select="true"]');
      await expect.poll(() => picker.textContent()).toContain("Voice");
      await selectChatModel(page, "demo/voice");
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
        model: "demo/voice",
        agentRuntime: null,
      });
    }));
  it.each(["openclaw", "codex"])(
    "commits the replacement's %s runtime without swapping its configured default",
    (runtime) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const row = runtimeModel("allowed", "openai", "Allowed", [], {
          agentRuntime: { id: "codex", source: "model" },
          input: ["text"],
          runtimeChoices: [
            {
              agentRuntime: { id: "openclaw", source: "session" },
              available: true,
              input: ["text", "audio"],
            },
          ],
        });
        const { gateway } = await openDictation(page, {
          ...recordingScenario,
          agentModel: "openai/allowed",
          models: [row],
          historyMessages: [],
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "restricted",
              agentRuntime: { id: "openclaw", source: "session" },
            },
          ],
          methodResponses: {
            "models.list": {
              models: [row],
              modelSelectionPolicy: { restricted: true, defaultModel: "openai/allowed" },
            },
          },
        });
        const picker = page.locator('[data-chat-model-select="true"]');
        await expect.poll(() => picker.textContent()).toContain("Allowed");
        await picker.click();
        const target = page.locator(
          `.chat-controls__runtime-option[data-chat-model-runtime="${runtime}"]`,
        );
        await target.click({ timeout: 5000 });
        expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
          model: "openai/allowed",
          agentRuntime: runtime === "openclaw" ? runtime : null,
        });
      }),
  );
  it.each(["openclaw", "codex"])(
    "follows the permitted replacement's %s runtime for a hidden model",
    (runtime) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const accepts = runtime === "openclaw";
        const voice = runtimeModel("allowed", "openai", "Allowed", [], {
          agentRuntime: { id: accepts ? "codex" : "openclaw", source: "model" },
          input: accepts ? ["text"] : ["text", "audio"],
          ...(accepts ? { available: false, unavailableReason: "missing-auth" as const } : {}),
          runtimeChoices: [
            {
              agentRuntime: { id: runtime, source: "session" },
              available: true,
              input: accepts ? ["text", "audio"] : ["text"],
            },
          ],
        });
        const { gateway, textarea, admit, emit, close } = await openDictation(page, {
          ...recordingScenario,
          agentModel: "openai/allowed",
          models: [voice],
          sessions: [
            {
              key: "agent:main:main",
              sessionId: "restricted",
              agentRuntime: { id: runtime, source: "session" },
            },
          ],
          methodResponses: {
            "models.list": {
              models: [voice],
              modelSelectionPolicy: { restricted: true, defaultModel: "openai/allowed" },
            },
          },
        });
        await expect
          .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
          .toContain("Allowed");
        const mic = page.locator(".chat-send-btn--voice");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(accepts ? "Record audio" : "Dictation");
        await mic.click();
        if (accepts) {
          const send = button(page, "Send", true);
          await expect.poll(() => send.isEnabled()).toBe(true);
          await send.click();
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            message: "",
            attachments: [
              {
                type: "native-audio",
                mimeType: "audio/wav",
                content: expect.stringMatching(/^UklGR/u),
              },
            ],
          });
          expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
        } else {
          await admit();
          await button(page, "Stop and keep text").click();
          await gateway.waitForRequest("talk.session.close");
          await emit("spoken words", true);
          await close();
          await expectDraft(textarea, "spoken words");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      }),
  );
  it("offers recording when only the selected alternate runtime accepts audio", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const agentRuntime = { id: "agentsapi", source: "session" } as const;
      await openDictation(page, {
        ...recordingScenario,
        sessions: recordingScenario.sessions.map((row) => ({ ...row, agentRuntime })),
        models: [
          runtimeModel("voice", "demo", "Voice", [], {
            input: ["text"],
            runtimeChoices: [
              {
                agentRuntime: { id: agentRuntime.id, source: "model" },
                available: true,
                input: ["text", "audio"],
              },
            ],
          }),
        ],
      });
      await button(page, "Record audio", true).waitFor();
    }));
  it.each([
    { id: "alternate runtime", agentRuntime: { id: "agentsapi", source: "session" } },
    { id: "remote execution", placement: createActiveSessionPlacement() },
    { id: "worker inference", placement: createActiveSessionPlacement({ inference: "worker" }) },
  ])("shows dictation setup rather than recording for $id", ({ id: _id, ...session }) =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway } = await openDictation(page, {
        ...recordingScenario,
        sessions: recordingScenario.sessions.map((row) => ({ ...row, ...session })),
        models: [
          runtimeModel("voice", "demo", "Voice", ["agentsapi"], { input: ["text", "audio"] }),
        ],
        methodResponses: { "talk.catalog": catalog(false, false) },
      });
      await expect
        .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
        .toContain("Voice");
      await button(page, "Dictation", true).click();
      await button(page, "Set up dictation", true).waitFor();
      expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    }),
  );
  it.each(["chat", "new"] as const)(
    "dictates into the %s draft when uploads are disabled on an audio model",
    (route) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        const { gateway, textarea, admit, emit, close } = await openDictation(page, {
          ...recordingScenario,
          route,
          historyMessages: [],
        });
        const mic = page.locator(".chat-send-btn--voice");
        await expect.poll(() => mic.getAttribute("aria-label")).toBe("Record audio");
        await page.route("**/control-ui-config.json", (request) =>
          request.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              ...createControlUiMockBootstrapConfig(),
              audioRecordingsEnabled: true,
              uploadsEnabled: false,
            }),
          }),
        );
        await gateway.emitGatewayEvent("config.changed", { hash: "uploads-disabled" });
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(route === "new" ? "Dictate" : "Dictation");
        await mic.click();
        await admit();
        await expect
          .poll(() => page.getByRole("status").filter({ hasText: "Listening…" }).count())
          .toBe(1);
        await button(page, "Stop and keep text").click();
        await gateway.waitForRequest("talk.session.close");
        await emit("spoken words", true);
        await close();
        await expectDraft(textarea, "spoken words");
        expect(
          await gateway.getRequests(route === "new" ? "sessions.create" : "chat.send"),
        ).toHaveLength(0);
      }),
  );
  it.each(["chat", "new"] as const)(
    "keeps recording in %s when an unrelated provider fails to refresh",
    (route) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
        await openDictation(page, {
          ...recordingScenario,
          route,
          methodResponses: {
            "models.list": {
              models: recordingScenario.models,
              refreshFailed: true,
              providerOutcomes: [
                { provider: "demo", status: "ready" },
                { provider: "other", status: "unavailable" },
              ],
            },
          },
        });
        const mic = page.locator(".chat-send-btn--voice");
        await expect.poll(() => mic.getAttribute("aria-label")).toBe("Record audio");
        await selectChatModel(page, "demo/plain");
        await expect
          .poll(() => mic.getAttribute("aria-label"))
          .toBe(route === "new" ? "Dictate" : "Dictation");
      }),
  );
  it.each(["chat", "new"] as const)(
    "dictates into the %s draft after switching away from an audio model",
    (route) =>
      suite.withPage(
        { viewport: { width: 1280, height: 860 }, permissions: ["microphone"] },
        async ({ page }) => {
          const { gateway, textarea, admit, emit, close } = await openDictation(page, {
            route,
            ...recordingScenario,
            historyMessages: [],
          });
          const picker = page.locator('[data-chat-model-select="true"]');
          await expect.poll(() => picker.textContent()).toContain("Voice");
          await textarea.fill("Keep this caption");
          await button(page, "Record audio", true).click();
          await expect.poll(() => button(page, "Send", true).isEnabled()).toBe(true);
          await expect
            .poll(() => page.getByRole("status").filter({ hasText: "Recording…" }).count())
            .toBe(1);
          await button(page, "Stop recording", true).click();
          const preview = page.locator(".chat-attachments-preview audio");
          await preview.waitFor();
          await selectChatModel(page, "demo/plain");
          await expect.poll(() => picker.textContent()).toContain("Text only");
          await button(page, route === "new" ? "Dictate" : "Dictation", true).click();
          await admit();
          await button(page, "Stop and keep text").click();
          await gateway.waitForRequest("talk.session.close");
          await emit("spoken words", true);
          await close();
          await expectDraft(textarea, "Keep this caption spoken words");
          expect(
            await gateway.getRequests(route === "new" ? "sessions.create" : "chat.send"),
          ).toHaveLength(0);
          expect(await preview.count()).toBe(1);
          await selectChatModel(page, "demo/voice");
          await expect.poll(() => picker.textContent()).toContain("Voice");
          await button(page, "Record audio", true).waitFor();
        },
      ),
  );

  it("keeps dictation when a new build retires the microphone meter", () =>
    suite.withPage({ permissions: ["microphone"], serviceWorkers: "block" }, async ({ page }) => {
      const { gateway, textarea, admit, emit, close } = await openDictation(page);
      const meter = controlUiE2eBuiltModuleRequest("ui/src/pages/chat/talk/microphone-meter.ts");
      const failure = await failControlUiModuleForDocuments(page, meter);
      const origin = await page.evaluate(() => performance.timeOrigin);
      await button(page, "Dictation", true).click();
      await admit();
      const stop = button(page, "Stop and keep text", true);
      await stop.waitFor();
      await setPhoneProofMeter(page);
      await expect.poll(failure.documentCount).toBe(1);
      await emit("Keep this draft.");
      await expectDraft(textarea, "Keep this draft.");
      await stop.click();
      await gateway.waitForRequest("talk.session.close");
      await emit("Keep this draft.", true);
      await close();
      await expect.poll(() => textarea.isEditable()).toBe(true);
      await expectDraft(textarea, "Keep this draft.");
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    }));

  it.each(["empty", "draft", "active"] as const)("keeps mobile chat controls stable: %s", (entry) =>
    suite.withPage(phone, ({ page }) => exercisePhoneRecording(page, entry)),
  );

  it("keeps response Stop and dictation available when Talk is unavailable", () =>
    suite.withPage(phone, ({ page }) =>
      exercisePhoneRecording(page, "active", undefined, undefined, undefined, false),
    ));

  it("keeps dictation controls reachable on a narrow phone", () =>
    suite.withPage({ ...phone, viewport: { width: 320, height: 760 } }, ({ page }) =>
      exercisePhoneRecording(page, "empty", undefined, "narrow"),
    ));

  it("keeps existing-chat iPad accessory clearance when tapping Send during dictation", () =>
    suite.withPage(
      {
        ...phone,
        viewport: { width: 520, height: 900 },
        userAgent:
          "Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      },
      async ({ page }) => {
        await page.addInitScript(() => {
          Object.defineProperty(navigator, "platform", { value: "iPad" });
        });
        await exercisePhoneRecording(page, "draft", undefined, "ipad");
      },
    ));

  for (const device of ["iPhone", "iPhone2x", "iPad"] as const) {
    const options = desktopSafariOptions(device);
    const safariDraft = async (page: Page, baseUrl?: string) => {
      await emulateDesktopSafariTouch(page);
      await exercisePhoneRecording(page, "draft", baseUrl, undefined, device);
    };
    it(`uses the desktop Safari dictation inset for ${device} across editor focus`, () =>
      suite.withPage(options, ({ page }) => safariDraft(page)));
    it.skipIf(process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1")(
      `uses the desktop Safari dictation inset for ${device} across editor focus in WebKit`,
      () => withWebKitPhone(suite, options, safariDraft),
    );
  }
  it.skipIf(process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1").each(["empty", "active"] as const)(
    "keeps mobile chat controls stable in WebKit: %s",
    (entry) =>
      withWebKitPhone(suite, phone, (page, baseUrl) =>
        exercisePhoneRecording(page, entry, baseUrl),
      ),
  );
  it.each([
    ["new", false],
    ["new", true],
    ["chat", false],
    ["chat", true, 500],
    ["new", true, 500],
    ["chat", true, 532],
    ["new", true, 532],
  ] as const)(
    "keeps phone dictation actions inside the %s composer (desktop identity: %s, width: %s)",
    (route, desktopIdentity, width?: number) =>
      suite.withPage(
        {
          ...phone,
          ...(width ? { viewport: { width, height: 874 } } : {}),
          ...(desktopIdentity ? { userAgent: desktopSafari } : {}),
        },
        async ({ page }) => {
          if (desktopIdentity) {
            await emulateDesktopSafariTouch(page);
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
          const footer = surface.locator(".agent-chat__composer-footer");
          const footerPadding = () => footer.evaluate((el) => getComputedStyle(el).padding);
          const idlePadding = await footerPadding();
          await mic.tap();
          await admit();
          await emit("Use fictional names.");
          await expect.poll(() => textarea.inputValue()).toContain("Use fictional names.");
          const wave = surface.locator('.agent-chat__voice-activity[data-status="listening"]');
          const stop = surface.getByRole("button", { name: "Stop and keep text", exact: true });
          await setPhoneProofMeter(page);
          await wave.locator("canvas[data-ready]").waitFor();
          await stop.waitFor();
          await send.waitFor();
          const geometry = await samplePhoneDictation(
            page,
            surface,
            suite.artifactDir,
            route + "-" + (width ?? 390) + (desktopIdentity ? "-ipad" : "-phone"),
          );
          const physicalRight = () => footer.evaluate((el) => getComputedStyle(el).paddingRight);
          const blurredRight = desktopIdentity && route === "chat" ? "42px" : "8px";
          expect(await physicalRight()).toBe(blurredRight);
          await textarea.focus();
          expect(await physicalRight()).toBe(desktopIdentity ? "42px" : "8px");
          await textarea.blur();
          expect(await physicalRight()).toBe(blurredRight);
          await stop.tap();
          await gateway.waitForRequest("talk.session.close");
          await close();
          await mic.waitFor();
          await textarea.blur();
          expect(await footerPadding()).toBe(idlePadding);
          expect(
            await gateway.getRequests(route === "new" ? "sessions.create" : "chat.send"),
          ).toHaveLength(0);
          for (const action of [geometry.mic!, geometry.send!]) {
            expect(action.hit).toBe(true);
            expect(Math.min(action.width, action.height)).toBeGreaterThanOrEqual(36);
            expect(action.bottom).toBeGreaterThan(0);
          }
          expect(geometry.wave!.edge).toBeLessThanOrEqual(geometry.mic!.left);
          expect(geometry.mic!.edge).toBeLessThanOrEqual(geometry.send!.left);
          expect(geometry.keyboard).toBe(false);
          if (route === "new") {
            expect(geometry.send!.right).toBeCloseTo(geometry.send!.bottom, 0);
            expect(geometry.mic!.bottom).toBeCloseTo(geometry.send!.bottom, 0);
            expect(geometry.send!.bottom).toBeGreaterThan(4);
          } else {
            expect(geometry.send).toMatchObject({ right: desktopIdentity ? 43 : 9, bottom: 1 });
          }
        },
      ),
  );
  it.each(["chat", "new"])(
    "keeps native microphone capture across background events in %s",
    (route) =>
      suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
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
      await captureVoiceProof(page, suite.artifactDir, "guest-dictation-capabilities");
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
          await textarea.fill("Also:");
          const dictatedDraft = "Also: Please check the tests too.";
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
          await expectDraft(textarea, dictatedDraft);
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
            await expect.poll(() => phase.isVisible()).toBe(false);
            await expect
              .poll(() => phase.textContent().then((text) => text?.trim()))
              .toBe("Listening…");
            await expect.poll(() => stop.isVisible()).toBe(true);
            await expect.poll(() => send.isVisible()).toBe(true);
            await captureComposer(page, "dictation-status-actions.png");
            await captureVoiceProof(page, suite.artifactDir, "dictation-active");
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
            await expectDraft(textarea, dictatedDraft);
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
          expect(request.params).toMatchObject({ message: dictatedDraft });
          await expectDraft(textarea, "");
          await page.locator(".chat-bubble").getByText(dictatedDraft, { exact: true }).waitFor();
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
        if (!isNew) {
          await textarea.evaluate((element: HTMLTextAreaElement) =>
            element.setSelectionRange(5, 5),
          );
        }
        await button(page, isNew ? "Dictate" : "Dictation", true).click();
        await admit();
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
        await expectDraft(textarea, expected);
        expect(await gateway.getRequests(isNew ? "sessions.create" : "chat.send")).toHaveLength(0);
        await captureComposer(
          page,
          isNew ? "dictation-new-session-late-finals.png" : "dictation-late-finals.png",
        );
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
            await captureVoiceProof(page, suite.artifactDir, "dictation-image-drag.png");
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
        const starting = page.locator('.agent-chat__voice-activity[data-status="connecting"]');
        const highlight = () =>
          starting.evaluate((element) => getComputedStyle(element, "::after").maskPosition);
        const firstHighlight = await highlight();
        await expect.poll(highlight).not.toBe(firstHighlight);
      },
    ));

  it("records on the first tap when transcription becomes ready before Talk settings load", () =>
    suite.withPage({ permissions: ["microphone"] }, async ({ page }) => {
      const { gateway, admit } = await openDictation(page, {
        heldMethods: ["talk.catalog", "talk.config"],
      });
      await gateway.waitForRequest("talk.catalog");
      await button(page, "Dictation", true).click();
      await gateway.resolveDeferred("talk.catalog");
      await admit();
      await gateway.waitForRequest("talk.session.appendAudio");
      await gateway.resolveDeferred("talk.config");
      expect(await gateway.getRequests("talk.session.create")).toHaveLength(1);
    }));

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
      await gateway.resolveDeferred("chat.startup");
      await page.getByText(TALK_READY_HISTORY_MESSAGE.content, { exact: true }).waitFor();
      await button(page, "Dictation", true).click();
      await gateway.resolveDeferred("talk.catalog");
      await button(page, "Set up dictation", true).waitFor();
      expect(await gateway.getRequests("talk.session.create")).toHaveLength(0);
      await button(page, "Microphone input", true).click();
      expect(await button(page, "Tap to talk", true).count()).toBe(0);
      const unavailable = page.locator('[data-status="unavailable"]');
      await expect.poll(() => unavailable.count()).toBe(2);
      const picker = page.locator(".chat-talk-input-picker");
      await expect.poll(() => picker.getByRole("menuitem", { name: /Configure/ }).count()).toBe(2);
      await captureComposer(page, "microphone-picker-capability-gating.png");
      await captureVoiceProof(page, suite.artifactDir, "microphone-picker-capability-gating-full");
      await picker.locator('[data-chat-talk-capability="dictation"]').focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/talk");
    }));
});
