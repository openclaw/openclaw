/* @vitest-environment jsdom */
import type { TalkConfigResult } from "@openclaw/gateway-protocol";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createApplicationTheme } from "../../app/bootstrap-theme.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { createGatewayStoreTestStore } from "../../app/gateway-store.test-support.ts";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createComposerContainer,
  createComposerProps,
  findComposerButton as button,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { getChatComposerState as composer } from "./components/chat-composer-state.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import { ComposerMicrophoneOwner } from "./composer-microphone-picker.ts";
import * as realtimeTalkInput from "./talk/input.ts";

const discover = vi.fn();
const { navigateToModelProvider } = vi.hoisted(() => ({ navigateToModelProvider: vi.fn() }));
vi.mock(import("../model-providers/navigation.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  navigateToModelProvider,
}));
const copy = (key: string) => t(`chat.composer.${key}`);
const emptyDevices = { devices: [], issue: "none-found" };
const studio = { deviceId: "studio-mic", label: "Studio microphone" };
const headset = { deviceId: "headset", label: "USB headset" };
const expectEventually = (read: () => unknown, expected: unknown) =>
  waitForSolid(() => expect(read()).toEqual(expected));
beforeEach(() => {
  onTestFinished(installChatComposerPickerDismissal(document));
  vi.spyOn(realtimeTalkInput, "discoverRealtimeTalkInputs").mockImplementation(discover);
});
afterEach(() => resetComposerFixture(() => discover.mockReset()));

async function mountPicker(
  overrides: Parameters<typeof createComposerProps>[0] = {},
  beforeDraw?: (props: ReturnType<typeof createComposerProps>) => void,
) {
  const root = document.body.appendChild(createComposerContainer());
  const props = createComposerProps({ onToggleRealtimeTalk: vi.fn(), ...overrides });
  const all = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)];
  const part = (name: string) =>
    root.querySelector<HTMLElement>(`.chat-talk-input-picker__${name}`);
  const items = () => all(".chat-talk-input-picker__item");
  const draw = (changes?: Partial<typeof props>) => {
    Object.assign(props, changes);
    beforeDraw?.(props);
    renderComposerInto(root, props);
  };
  draw();
  const dropdown = await waitForSolid(() => {
    const node = root.querySelector<HTMLElement>(".chat-talk-input-picker");
    expect(node).not.toBeNull();
    return node!;
  });
  const expectOpen = (open: boolean) => expectEventually(() => dropdown.hasAttribute("open"), open);
  const open = async () => {
    button(root, copy("microphoneInput")).click();
    await expectOpen(true);
  };
  const escape = async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await expectOpen(false);
  };
  const count = (n: number) => expectEventually(() => items().length, n);
  const checked = () => items().map((item) => item.getAttribute("aria-checked"));
  return {
    root,
    props,
    dropdown,
    all,
    waveform: () => all(".chat-send-btn--talk-idle").length,
    part,
    items,
    draw,
    open,
    escape,
    expectOpen,
    count,
    checked,
  };
}

function catalogClient(realtime: boolean, transcription: boolean, speech?: boolean) {
  const request = vi.fn(async (method: string) => {
    if (method === "talk.config") {
      const result: Pick<TalkConfigResult, "config"> = {
        config:
          speech === undefined ? {} : { talk: { provider: "test", realtime: { mode: "stt-tts" } } },
      };
      return result;
    }
    if (method === "talk.catalog") {
      return {
        realtime: { ready: realtime, providers: [] },
        transcription: { ready: transcription, providers: [] },
        speech: { activeProvider: "test", providers: [{ id: "test", configured: speech }] },
      };
    }
    throw new Error(`unexpected request: ${method}`);
  });
  return { request, gatewayClient: { request } as unknown as GatewayBrowserClient };
}

it("keeps the microphone trigger and keyboard focus while its menu code loads", async () => {
  const ready = createDeferred();
  const started = createDeferred();
  vi.doMock(import("./components/chat-composer-microphone-menu.tsx"), async (importOriginal) => {
    started.resolve();
    await ready.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    ready.resolve();
    vi.doUnmock("./components/chat-composer-microphone-menu.tsx");
  });
  discover.mockResolvedValue({ devices: [studio], issue: null });
  const v = await mountPicker();
  const trigger = button(v.root, copy("microphoneInput"));
  trigger.focus();
  trigger.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
  );
  await started.promise;
  await v.expectOpen(true);
  expect(v.items()).toHaveLength(0);
  expect(v.part("trigger")).toBe(trigger);
  ready.resolve();
  await v.count(2);
  await waitForSolid(() => expect(document.activeElement).toBe(v.items()[0]));
  expect(v.part("trigger")).toBe(trigger);
  await v.escape();
  expect(document.activeElement).toBe(trigger);
});

it("persists microphone selection and preserves focused items across redraws", async () => {
  discover.mockResolvedValue({ devices: [studio, headset], issue: null });
  const settings = patchSettings({ realtimeTalkInputDeviceId: studio.deviceId });
  const theme = createApplicationTheme(settings, createGatewayStoreTestStore({ settings }).gateway);
  onTestFinished(() => theme.dispose());
  const v = await mountPicker({}, (props) => {
    props.realtimeTalkInputDeviceId = theme.settings.realtimeTalkInputDeviceId;
  });
  onTestFinished(theme.subscribe(v.draw));
  expect(v.dropdown.hasAttribute("open")).toBe(false);
  expect(v.part("item")).toBeNull();
  await v.open();
  await v.count(3);
  const choices = v.items();
  expect(
    choices.map((item) => item.querySelector(".chat-talk-input-picker__label")?.textContent),
  ).toEqual([copy("systemDefaultMicrophone"), studio.label, headset.label]);
  expect(choices.map((item) => item.getAttribute("role"))).toEqual(Array(3).fill("menuitemradio"));
  const focused = v.root.querySelector<HTMLButtonElement>('[value="studio-mic"]')!;
  expect(focused.getAttribute("aria-checked")).toBe("true");
  await expectEventually(
    () => v.dropdown.querySelector("[data-menu-content]")?.getAttribute("data-phase"),
    "open",
  );
  focused.focus();
  v.draw();
  await waitForSolid(() => {
    expect(v.root.querySelector('[value="studio-mic"]')).toBe(focused);
    expect(document.activeElement).toBe(focused);
  });
  v.root.querySelector<HTMLButtonElement>('[value="headset"]')!.click();
  await expectEventually(() => loadSettings().realtimeTalkInputDeviceId, "headset");
  await v.expectOpen(false);
  await v.open();
  await waitForSolid(() => expect(discover).toHaveBeenCalledTimes(2));
  expect(v.checked()).toEqual(["false", "false", "true"]);
});

it.each([
  ["history admission", false, false, ["realtime", "dictation"]],
  ["voice only", true, false, ["dictation"]],
  ["transcription only", false, true, ["realtime"]],
  ["both", true, true, []],
] as const)(
  "maps %s to capability controls",
  async (_name, realtime, transcription, unavailable) => {
    discover.mockResolvedValue(emptyDevices);
    patchSettings({ realtimeTalkInputDeviceId: studio.deviceId });
    const { request, gatewayClient } = catalogClient(realtime, transcription);
    const onToggleRealtimeTalk = vi.fn();
    const onOpenTalkSettings = vi.fn();
    const onOpenDictationSettings = vi.fn();
    const pending = !realtime && !transcription;
    const v = await mountPicker({
      gatewayClient,
      realtimeTalkInputDeviceId: studio.deviceId,
      onToggleRealtimeTalk,
      submitDisabledReason: pending ? t("chat.thread.loading") : undefined,
      onOpenTalkSettings: pending ? onOpenTalkSettings : undefined,
      onOpenDictationSettings: pending ? onOpenDictationSettings : undefined,
    });
    const capabilities = () => v.all("[data-chat-talk-capability]");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "main" }),
    );
    expect(v.dropdown.hasAttribute("open")).toBe(false);
    expect(v.dropdown.querySelector("[data-chat-talk-capability]")).toBeNull();
    await waitForSolid(() =>
      expect(
        Boolean(v.root.querySelector('[aria-label="' + copy("realtimeTalkCapability") + '"]')),
      ).toBe(realtime),
    );
    await v.open();
    await expectEventually(
      () => capabilities().map((entry) => entry.dataset.chatTalkCapability),
      unavailable,
    );
    if (!pending) {
      return;
    }
    await expectEventually(
      () => v.all('[data-chat-talk-capability][data-status="unavailable"]').length,
      2,
    );
    expect(
      v.all(
        '.chat-talk-input-picker__capability[data-status="unavailable"] .chat-talk-input-picker__capability-alert',
      ),
    ).toHaveLength(2);
    await v.expectOpen(true);
    expect(onToggleRealtimeTalk).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalledWith("talk.client.create", expect.anything());
    expect(v.root.textContent).toContain(copy("realtimeTalkProviderUnavailable"));
    expect(v.root.textContent).toContain(copy("dictationProviderUnavailableShort"));
    const labels = v.all(".chat-talk-input-picker__settings");
    expect(labels.map((entry) => entry.textContent?.trim())).toEqual(
      Array(2).fill(copy("configureCapability")),
    );
    const settingsItems = capabilities();
    expect(settingsItems.map((item) => item.getAttribute("role"))).toEqual([
      "menuitem",
      "menuitem",
    ]);
    settingsItems[0]?.click();
    await waitForSolid(() => expect(onOpenTalkSettings).toHaveBeenCalledOnce());
    expect(onOpenDictationSettings).not.toHaveBeenCalled();
    settingsItems[1]?.click();
    await waitForSolid(() => expect(onOpenDictationSettings).toHaveBeenCalledOnce());
    expect(loadSettings().realtimeTalkInputDeviceId).toBe(studio.deviceId);
    expect(v.dropdown.hasAttribute("open")).toBe(true);
  },
);

it("points a sign-in without voice to its provider's API key", async () => {
  discover.mockResolvedValue(emptyDevices);
  const openai = { id: "openai", label: "OpenAI", configured: false, apiKeyRequired: true };
  const request = vi.fn(async (method: string) => {
    if (method === "talk.config") {
      return { config: {} };
    }
    if (method === "talk.catalog") {
      return {
        speech: { providers: [] },
        realtime: { ready: false, activeProvider: "openai", providers: [openai] },
        transcription: { ready: false, activeProvider: "openai", providers: [openai] },
      };
    }
    throw new Error(`unexpected request: ${method}`);
  });
  const onToggleRealtimeTalk = vi.fn();
  const onOpenModelProvider = navigateToModelProvider.mockReset();
  const v = await mountPicker({
    gatewayClient: { request } as unknown as GatewayBrowserClient,
    onToggleRealtimeTalk,
    onOpenTalkSettings: vi.fn(),
    onOpenDictationSettings: vi.fn(),
  });
  const voice = "Talk and Dictation need an OpenAI API key.";
  await v.open();
  const rows = await waitForSolid(() => {
    const found = v.all("[data-chat-talk-capability]");
    expect(found.map((row) => row.textContent)).toEqual([expect.stringContaining(voice)]);
    return found;
  });
  rows[0]!.click();
  await waitForSolid(() =>
    expect(onOpenModelProvider).toHaveBeenCalledWith(expect.anything(), "main", "openai"),
  );
  expect(onToggleRealtimeTalk).not.toHaveBeenCalled();
});

it.each([
  ["none-found", "microphoneNoneFound", false, false],
  ["list-unsupported", "microphoneListUnsupported", false, false],
  ["permission-blocked", "microphonePermissionBlocked", true, false],
  ["busy", "microphoneBusy", true, false],
  ["page-inactive", "microphonePageInactive", true, false],
  ["failed", "microphoneAccessFailed", true, false],
  ["busy", "microphoneBusy", true, true],
] as const)("renders %s (%s, fault=%s, inputs=%s)", async (issue, messageKey, fault, hasInputs) => {
  discover.mockResolvedValue({ devices: hasInputs ? [headset] : [], issue });
  const v = await mountPicker({ realtimeTalkActive: true, realtimeTalkStatus: "listening" });
  await v.open();
  if (hasInputs) {
    await v.count(2);
    expect(v.checked()).toEqual(["true", "false"]);
    expect(v.part("alert")?.textContent?.trim()).toBe(copy(messageKey));
    expect(v.part("empty")).toBeNull();
    expect(v.part("hint")?.textContent).toContain(copy("microphoneAppliesNextSession"));
    await v.escape();
  } else {
    const empty = await waitForSolid(() => {
      const node = v.part(fault ? "alert" : "empty");
      expect(node?.textContent?.trim()).toBe(
        issue === "list-unsupported" ? "This browser can’t list microphones." : copy(messageKey),
      );
      return node;
    });
    expect(v.items()).toHaveLength(0);
    for (const name of ["note", "hint"]) {
      expect(v.part(name)).toBeNull();
    }
    expect(v.all(`.chat-talk-input-picker__${fault ? "alert" : "empty"}`)).toHaveLength(1);
    expect(empty?.getAttribute("role")).toBe("status");
    expect(empty?.classList.contains("warn")).toBe(fault);
  }
});

it("tracks devicechange only while open", async () => {
  const mediaDevices = new EventTarget();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
  discover.mockResolvedValue(emptyDevices);
  const v = await mountPicker();
  await v.open();
  await expectEventually(() => v.part("empty")?.textContent?.trim(), copy("microphoneNoneFound"));
  discover.mockResolvedValue({
    devices: [{ deviceId: "usb", label: "USB Audio Interface" }],
    issue: null,
  });
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await v.count(2);
  expect(v.part("empty")).toBeNull();
  discover.mockResolvedValue(emptyDevices);
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await v.count(0);
  await v.escape();
  const callsWhileClosed = discover.mock.calls.length;
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await Promise.resolve();
  expect(discover.mock.calls.length).toBe(callsWhileClosed);
});

it.each([
  [false, true, true, undefined],
  [true, true, false, "splitTalkSpeechUnavailable"],
  [true, false, true, "dictationProviderUnavailableShort"],
  [true, false, false, "splitTalkProvidersUnavailable"],
] as const)(
  "renders split Talk from transcription and speech, not realtime (%s/%s/%s)",
  async (realtime, transcription, speech, reason) => {
    discover.mockResolvedValue(emptyDevices);
    const { gatewayClient } = catalogClient(realtime, transcription, speech);
    const toggle = vi.fn();
    const v = await mountPicker({ gatewayClient, onToggleRealtimeTalk: toggle });
    await v.open();
    if (reason) {
      const row = () => v.root.querySelector('[data-chat-talk-capability="realtime"]');
      await waitForSolid(() => expect(row()?.textContent).toContain(copy(reason)));
      expect(row()?.textContent).not.toContain(copy("realtimeTalkProviderUnavailable"));
      expect(
        v.root.querySelector('[aria-label="' + copy("realtimeTalkCapability") + '"]'),
      ).toBeNull();
    } else {
      const talkButton = () =>
        v.root.querySelector<HTMLButtonElement>(
          '[aria-label="' + copy("realtimeTalkCapability") + '"]',
        );
      await waitForSolid(() => expect(talkButton()).not.toBeNull());
      talkButton()?.click();
      await waitForSolid(() => expect(toggle).toHaveBeenCalledOnce());
    }
  },
);

function scopedVoice() {
  discover.mockResolvedValue(emptyDevices);
  const { request } = catalogClient(true, true);
  const client = createTestGatewayClient(request);
  const auth = { role: "operator", scopes: ["operator.admin"], recoveryScope: "first" };
  vi.spyOn(client, "auth", "get").mockReturnValue(auth);
  const { gateway, emitEvent: emit, update } = createGatewayHarness(client);
  const change = (agentId: string) => emit("chat.metadata.changed", { agentId, authChanged: true });
  const props = { gatewayClient: client, sessionKey: "agent:main:test", contextGateway: gateway };
  const focus = () => Promise.resolve(window.dispatchEvent(new Event("focus")));
  const listen = vi.spyOn(gateway, "subscribeEvents");
  const methods = () => request.mock.calls.map(([method]) => method);
  async function reconnect(v: Awaited<ReturnType<typeof mountPicker>>) {
    for (const connected of [false, true]) {
      update({ phase: connected ? "connected" : "reconnecting" });
      v.draw({ connected: gateway.snapshot.phase === "connected" });
      await expectEventually(() => v.props.connected, connected);
    }
  }
  return { props, request, methods, emit, change, listen, focus, update, reconnect };
}

it.each(["submitting", "waiting-reconnect"] as const)("defers voice on %s", async (sendState) => {
  const { props, focus, request, methods, change, reconnect } = scopedVoice();
  const v = await mountPicker({ ...props, draft: "Ready to send" });
  const item = { id: "first", text: v.props.draft, createdAt: 1 };
  v.props.onSend = () => {
    const sessionKey = sendState === "submitting" ? props.sessionKey : "agent:next:queued";
    v.draw({ draft: "", sessionKey, queue: [{ ...item, sessionKey, sendState }] });
  };
  change("main");
  await Promise.all([focus(), reconnect(v)]);
  await focus();
  expect(request).not.toHaveBeenCalled();
  await v.open();
  await focus();
  expect(methods()).toEqual(["talk.catalog", "talk.config"]);
  await v.escape();
  change(sendState === "submitting" ? "main" : "other");
  button(v.root, t("chat.runControls.sendMessage")).click();
  await expectEventually(() => v.props.draft, "");
  await focus();
  expect(v.all(".chat-send-btn--talk-idle")).toHaveLength(0);
  expect(request).toHaveBeenCalledTimes(2);
});

it("rechecks Talk with only paused follow-ups and leaves them paused", async () => {
  const { props, focus, request } = scopedVoice();
  const row = { id: "first", text: "Next", createdAt: 1, sendState: "waiting-idle" } as const;
  const queue = [row, { ...row, id: "second" }];
  const v = await mountPicker({ ...props, queue, pausedQueueIds: new Set([row.id]) });
  await focus();
  expect(request).not.toHaveBeenCalled();
  v.draw({ pausedQueueIds: new Set([row.id, "second"]) });
  await focus();
  await expectEventually(() => v.waveform(), 1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(v.props.pausedQueueIds?.size).toBe(2);
});

it.each(["settled", "pending", "unavailable", "menu"])("mixed metadata: %s", async (reply) => {
  const { props, request, emit, focus } = scopedVoice();
  const read = createDeferred<Awaited<ReturnType<typeof request>>>();
  const pending = reply === "pending" || reply === "unavailable";
  const ready = reply === "settled" || reply === "pending";
  if (pending) {
    request.mockReturnValueOnce(read.promise);
  }
  const v = await mountPicker(props);
  const state = () => [v.waveform(), request.mock.calls.length];
  await expectEventually(state, [Number(!pending), 2]);
  if (reply === "menu") {
    request.mockReturnValueOnce(read.promise);
    await v.open();
    await expectEventually(state, [1, 4]);
    await v.escape();
  }
  emit("chat.metadata.changed", { agentId: "main", authChanged: true, modelCatalogChanged: true });
  read.resolve(await catalogClient(ready, true).request("talk.catalog"));
  await read.promise;
  await expectEventually(state, [Number(ready), reply === "menu" ? 4 : 2]);
  request.mockImplementation(catalogClient(!ready, !ready).request);
  await (reply === "pending" ? v.open() : focus());
  await expectEventually(state, [Number(!ready), reply === "menu" ? 6 : 4]);
});

it.each([false, true])("renews unavailable Talk on schedule (mixed: %s)", async (mixed) => {
  const { props, request, focus, emit } = scopedVoice();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const v = await mountPicker(props);
  const state = () => [v.waveform(), request.mock.calls.length];
  await expectEventually(state, [1, 2]);
  request.mockImplementation(catalogClient(false, true).request);
  clock.mockReturnValue(start + 30_000);
  await focus();
  await expectEventually(state, [0, 4]);
  if (mixed) {
    emit("chat.metadata.changed", { authChanged: true, modelCatalogChanged: true });
  }
  request.mockImplementation(catalogClient(true, true).request);
  clock.mockReturnValue(start + 59_999);
  await Promise.all([focus(), focus()]);
  expect(state()).toEqual([0, 4]);
  v.draw({ draft: "Notes" });
  clock.mockReturnValue(start + 60_000);
  await focus();
  expect(state()).toEqual([0, 4]);
  v.draw({ draft: "" });
  await Promise.all([focus(), focus()]);
  await expectEventually(state, [1, 6]);
  await focus();
  expect(state()).toEqual([1, 6]);
});

it.each([true, false])("keeps a settled open menu quiet on focus (speech: %s)", async (speech) => {
  const { props, request, emit, focus } = scopedVoice();
  const v = await mountPicker(props);
  await expectEventually(v.waveform, 1);
  request.mockImplementation(catalogClient(false, true, speech).request);
  await v.open();
  await expectEventually(v.waveform, Number(speech));
  if (speech) {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
  }
  await focus();
  await v.expectOpen(true);
  expect(request).toHaveBeenCalledTimes(4);
  request.mockRejectedValueOnce(new Error("Offline"));
  emit("config.changed", {});
  await expectEventually(() => request.mock.calls.length, 6);
  await focus();
  await expectEventually(() => request.mock.calls.length, 8);
});

it("lets the microphone menu replace invalidated speech discovery", async () => {
  const { props, request, methods, emit, focus } = scopedVoice();
  const speech = createDeferred<never>();
  request
    .mockImplementationOnce(catalogClient(false, true, true).request)
    .mockResolvedValueOnce({ config: { talk: { realtime: { mode: "stt-tts" } } } })
    .mockReturnValueOnce(speech.promise);
  const v = await mountPicker(props);
  await expectEventually(methods, ["talk.catalog", "talk.config", "tts.status"]);
  onTestFinished(() => speech.reject(new Error("Retired")));
  v.draw({ draft: "Notes" });
  await focus();
  emit("config.changed", {});
  await focus();
  expect(request).toHaveBeenCalledTimes(3);
  const current = createDeferred<Awaited<ReturnType<typeof request>>>();
  request.mockReturnValueOnce(current.promise);
  await v.open();
  await expectEventually(() => request.mock.calls.length, 5);
  await v.escape();
  await v.open();
  expect(request).toHaveBeenCalledTimes(5);
  current.resolve(await catalogClient(false, true).request("talk.catalog"));
  const row = () => v.root.querySelector('[data-chat-talk-capability="realtime"]')?.textContent;
  await waitForSolid(() => expect(row()).toContain(copy("realtimeTalkProviderUnavailable")));
  speech.reject(new Error("Retired"));
  await focus();
  expect(row()).toContain(copy("realtimeTalkProviderUnavailable"));
  expect(v.props.draft).toBe("Notes");
  expect(request).toHaveBeenCalledTimes(5);
});

it("skips automatic voice discovery when the composer retires in the same update", async () => {
  const { props, request } = scopedVoice();
  const picker = new ComposerMicrophoneOwner();
  picker.syncCatalog(props.gatewayClient, true, props.sessionKey, true, props.contextGateway);
  picker.dispose();
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
});

it("drops Talk on a connected profile change without rereading on first identification", async () => {
  const { props, request, update, focus } = scopedVoice();
  const v = await mountPicker(props, (current) => {
    current.gatewayScope = gatewayPresentationScope(props.contextGateway);
    current.userId = props.contextGateway.snapshot.selfUser?.identity?.id ?? null;
  });
  const status = () => [v.waveform(), request.mock.calls.length];
  const identify = async (id: string | null) => {
    update({ selfUser: id ? { id, identity: { type: "profile", id }, name: id } : null });
    v.draw();
    await focus();
  };
  await expectEventually(status, [1, 2]);
  await identify("first");
  expect(status()).toEqual([1, 2]);
  request.mockImplementation(catalogClient(false, false).request);
  await identify("second");
  await expectEventually(status, [0, 4]);
  v.draw({ draft: "Notes" });
  request.mockImplementation(catalogClient(true, true).request);
  await identify(null);
  expect(request).toHaveBeenCalledTimes(4);
  v.draw({ draft: "" });
  await expectEventually(status, [1, 6]);
});

it.each(["split", "realtime", "draft"])("renews aged Talk on idle return: %s", async (mode) => {
  const { props, request, methods, focus } = scopedVoice();
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  const split = mode === "split" ? true : undefined;
  const ready = catalogClient(true, true, split).request;
  request.mockImplementation(ready);
  const v = await mountPicker(props);
  await expectEventually(v.waveform, 1);
  clock.mockReturnValue(started + 29_999);
  if (!split) {
    v.draw({ sessionKey: "agent:main:second" });
  }
  await focus();
  expect(request).toHaveBeenCalledTimes(2);
  v.draw({ draft: "Notes" });
  clock.mockReturnValue(started + 30_000);
  await focus();
  v.draw({ draft: "" });
  expect(request).toHaveBeenCalledTimes(2);
  const pending = createDeferred<Awaited<ReturnType<typeof request>>>();
  request.mockReturnValueOnce(pending.promise);
  await Promise.all([focus(), focus()]);
  await focus();
  expect(methods()).toEqual(["talk.catalog", "talk.config", "talk.catalog", "talk.config"]);
  const unavailable = split
    ? { transcription: { ready: false, source: "media-understanding", providers: [] } }
    : { realtime: { ready: false, activeProvider: "voice", providers: [] } };
  pending.resolve(Object.assign(await ready("talk.catalog"), unavailable));
  await expectEventually(v.waveform, 0);
  if (mode === "draft") {
    v.draw({ draft: "Follow up" });
    await focus();
    expect(request).toHaveBeenCalledTimes(4);
    v.draw({ draft: "" });
  } else {
    await focus();
  }
  await expectEventually(v.waveform, 1);
  await focus();
  expect(request).toHaveBeenCalledTimes(6);
});

it("does not offer expired Talk while checking another chat for the same agent", async () => {
  const { props, request, focus } = scopedVoice();
  const v = await mountPicker(props);
  await expectEventually(v.waveform, 1);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
  const pending = createDeferred<Awaited<ReturnType<typeof request>>>();
  request.mockReturnValueOnce(pending.promise);
  v.draw({ sessionKey: "agent:main:second" });
  await expectEventually(() => [v.waveform(), request.mock.calls.length], [0, 4]);
  expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "agent:main:second" });
  await focus();
  expect(request).toHaveBeenCalledTimes(4);
  pending.resolve(await catalogClient(true, true).request("talk.catalog"));
  await expectEventually(v.waveform, 1);
});

it.each(["event", "reconnect", "media", "media-cli", "failed", "held"])(
  "refreshes idle Talk on %s",
  async (via) => {
    const { props, request, change, focus, listen, reconnect } = scopedVoice();
    const pending = createDeferred<Awaited<ReturnType<typeof request>>>();
    request.mockReturnValueOnce(pending.promise);
    const v = await mountPicker(props);
    for (let i = 0; i < 17; i++) {
      change("main");
    }
    pending.resolve(await catalogClient(false, false).request("talk.catalog"));
    const waveform = () => v.all(`button[aria-label="${copy("realtimeTalkCapability")}"]`).length;
    const check = (wave: number, calls: number) =>
      expectEventually(() => [waveform(), request.mock.calls.length], [wave, calls]);
    await check(1, 4);
    expect(listen).toHaveBeenCalledOnce();
    change("other");
    await Promise.all([focus(), focus()]);
    await check(1, 4);
    const split = via === "reconnect" || via.startsWith("media") ? true : undefined;
    if (via === "failed" || via === "held") {
      const row = { id: via, text: "Retained message", createdAt: 1, sendState: via } as const;
      v.props.queue = [row, { ...row, id: "cmd", text: "/compact", localCommandName: "compact" }];
    }
    for (const ready of [false, true]) {
      request.mockImplementation(catalogClient(ready, ready, split).request);
      await (via === "event" ? change("main") : reconnect(v));
      await Promise.all([focus(), focus()]);
      await check(Number(ready), ready ? 8 : 6);
    }
    const ready = catalogClient(true, true, split).request;
    request.mockImplementationOnce(ready).mockRejectedValueOnce(new Error("Offline"));
    await v.open();
    await v.escape();
    expect(waveform()).toBe(1);
    expect(await composer(v.props.paneId).microphonePicker?.readDictationReady()).toBe(true);
    expect(request).toHaveBeenCalledTimes(10);
    const cold = via.startsWith("media")
      ? {
          ready: false,
          source: "media-understanding",
          providers: via === "media" ? [{ id: "voice", configured: false }] : [],
        }
      : { ready: false, activeProvider: "voice", providers: [] };
    const mode = split ? "transcription" : "realtime";
    request.mockResolvedValueOnce(Object.assign(await ready("talk.catalog"), { [mode]: cold }));
    for (const available of [false, true]) {
      await focus();
      await check(Number(available), available ? 14 : 12);
    }
  },
);
