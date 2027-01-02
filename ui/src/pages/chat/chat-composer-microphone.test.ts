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
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import {
  createComposerContainer,
  createComposerProps,
  findComposerButton as button,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { scheduleChatOutboxRetry } from "./chat-outbox-retry.ts";
import { connectPaneTestView, createTestChatPane } from "./chat-pane.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { keepVolatileQueuedMessage, removeQueuedMessage } from "./chat-queue.ts";
import { getChatComposerState as composer } from "./components/chat-composer-state.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import { ComposerMicrophoneOwner } from "./composer-microphone-picker.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";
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
    const menu = await importOriginal();
    started.resolve();
    await ready.promise;
    return menu;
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

const focus = () => {
  window.dispatchEvent(new Event("focus"));
  return vi.dynamicImportSettled();
};
const focusTwice = () => Promise.all([focus(), focus()]);
const freeze = (offset = 0) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + offset);

function scopedVoice(split?: boolean, pending = false) {
  discover.mockResolvedValue(emptyDevices);
  const { request } = catalogClient(true, true, split);
  const read = createDeferred<Awaited<ReturnType<typeof request>>>();
  const hold = () => request.mockReturnValueOnce(read.promise);
  const auth = { role: "operator", scopes: ["operator.admin"], recoveryScope: "first" };
  const client = createGatewayBrowserClientFixture({ request: pending ? hold() : request, auth });
  const { gateway, emitEvent: emit, update } = createGatewayHarness(client);
  const { pane, state: host } = createTestChatPane({ client });
  const props = { gatewayClient: client, sessionKey: host.sessionKey, contextGateway: gateway };
  const listen = vi.spyOn(gateway, "subscribeEvents");
  const methods = () => request.mock.calls.map(([method]) => method);
  const change = (agentId?: string, modelCatalogChanged?: boolean) =>
    emit("chat.metadata.changed", { authChanged: true, agentId, modelCatalogChanged });
  const scope = { request, methods, emit, change, listen, update, hold, read, host };
  async function mount(overrides?: Parameters<typeof mountPicker>[0]) {
    const v = await mountPicker({ ...props, ...overrides }, (current) => {
      current.gatewayScope = gatewayPresentationScope(gateway);
      current.userId = gateway.snapshot.selfUser?.identity?.id ?? null;
      Object.assign(host, { sessionKey: current.sessionKey, chatQueue: current.queue });
      const { outboxAdvancing, pausedQueueIds, queuedEdit } = pane.render().layout!.primary.chat;
      Object.assign(current, { outboxAdvancing, pausedQueueIds, queuedEdit });
    });
    const talk = () => v.all(`button[aria-label="${copy("realtimeTalkCapability")}"]`).length;
    async function check(wave: number, calls: number, action?: Promise<unknown>) {
      await action;
      await expectEventually(() => [v.waveform(), methods().length, talk()], [wave, calls, wave]);
    }
    const refocus = (calls: number, wave?: number) =>
      check(wave ?? expect.any(Number), calls, focus());
    async function reconnect() {
      for (const connected of [false, true]) {
        update({ phase: connected ? "connected" : "reconnecting" });
        v.draw({ connected: gateway.snapshot.phase === "connected" });
        await expectEventually(() => v.props.connected, connected);
      }
    }
    return { ...scope, ...v, check, refocus, reconnect, talk };
  }
  return { ...scope, props, mount };
}

it.each(["submitting", "waiting-reconnect"] as const)("defers voice on %s", async (sendState) => {
  const v = await scopedVoice().mount({ draft: "Ready to send" });
  const sessionKey = sendState === "submitting" ? v.props.sessionKey : "agent:next:queued";
  const item = { id: "first", text: v.props.draft, createdAt: 1, sessionKey, sendState };
  v.props.onSend = () => v.draw({ draft: "", sessionKey, queue: [item] });
  v.change("main");
  await Promise.all([focus(), v.reconnect()]);
  await v.refocus(0);
  await v.open();
  await focus();
  expect(v.methods()).toEqual(["talk.catalog", "talk.config"]);
  await v.escape();
  v.change(sendState === "submitting" ? "main" : "other");
  button(v.root, t("chat.runControls.sendMessage")).click();
  await expectEventually(() => v.props.draft, "");
  await v.refocus(2, 0);
});

it.each([
  [{ text: "Review", sendState: "held" }, "waiting-idle"],
  [{ text: "Review", sendState: "held" }, "waiting-reconnect"],
  [{ text: "Review", sendState: "held" }, undefined],
  [{ text: "/compact", sendState: "failed", localCommandName: "compact" }, "waiting-idle"],
  [{ text: "Offline", sendState: "failed", offlineTarget: "captured" }, "waiting-idle"],
] as const)("offers Talk when %o blocks an unpaused %s row", async (blocker, sendState) => {
  const head = { id: "one", createdAt: 1, ...blocker };
  const queue = [head, { id: "two", text: "Next", createdAt: 2, sendState, sendRunId: "next" }];
  const v = await scopedVoice().mount({ queue });
  await v.check(1, 2);
  expect(v.methods()).toEqual(["talk.catalog", "talk.config"]);
  expect(v.props.pausedQueueIds?.size).toBe(0);
  expect(v.host.chatQueue.map((row) => row.sendState)).toEqual([head.sendState, sendState]);
});

it.each(["this", "another"])("gates Talk while %s pane edits a queued row", async (pane) => {
  const { host, props, mount } = scopedVoice();
  const editor = pane === "this" ? host : createTestChatPane({ client: props.gatewayClient }).state;
  const row = keepVolatileQueuedMessage(editor, editor.sessionKey, {
    id: "editing",
    text: "Follow up",
    createdAt: 1,
    sendState: "waiting-idle",
  });
  onTestFinished(() => {
    cancelQueuedMessageEdit(editor);
    removeQueuedMessage(editor, row.id);
  });
  expect(beginQueuedMessageEdit(editor, row.id)).toBe("started");
  const v = await mount({ queue: [row, { ...row, id: "next", createdAt: 2 }] });
  if (pane === "this") {
    await v.refocus(0, 0);
    await v.open();
  }
  await v.check(1, 2);
  expect(editor.chatQueuedEdit?.id).toBe(row.id);
});

it("updates Talk in a mounted peer when a queued edit starts and ends", async () => {
  const { request } = catalogClient(true, true);
  const client = createGatewayBrowserClientFixture({
    auth: { role: "operator", scopes: ["operator.admin"] },
    request: (method) => {
      if (method === "sessions.list") {
        return sessionsResult([], 1);
      }
      return method.startsWith("talk.") ? request(method) : {};
    },
  });
  const { pane: editor } = createTestChatPane({ client });
  const { pane: peer } = createTestChatPane({ client });
  const row = keepVolatileQueuedMessage(
    editor.state,
    editor.state.sessionKey,
    { id: "shared", text: "Follow up", createdAt: 1, sendState: "waiting-idle" },
    undefined,
    { retryable: true },
  );
  onTestFinished(() => {
    cancelQueuedMessageEdit(editor.state);
    removeQueuedMessage(editor.state, row.id);
  });
  editor.presentationId = "editor";
  peer.presentationId = "peer";
  peer.active = true;
  for (const pane of [editor, peer]) {
    connectPaneTestView(pane);
    await pane.updateComplete;
    expect(pane.querySelector(".agent-chat__composer-shell")).not.toBeNull();
    expect(pane.state.chatQueue[0]?.id).toBe(row.id);
  }
  await focus();
  expect(request).not.toHaveBeenCalled();
  expect(beginQueuedMessageEdit(editor.state, row.id)).toBe("started");
  await peer.updateComplete;
  await waitForSolid(() => expect(peer.querySelector(".chat-send-btn--talk-idle")).not.toBeNull());
  expect(request.mock.calls.map(([method]) => method)).toEqual(["talk.catalog", "talk.config"]);
  expect(cancelQueuedMessageEdit(editor.state)).toBe(true);
  await peer.updateComplete;
  freeze(30_001);
  await focus();
  expect(request).toHaveBeenCalledTimes(2);
});

it("offers Talk during outbox backoff without taking over a peer's retry", async () => {
  const { props, mount } = scopedVoice();
  const { state: owner } = createTestChatPane({ client: props.gatewayClient });
  const key = storedChatOutboxScopeKey(owner);
  const v = await mount({
    queue: [{ id: "waiting", text: "Next", createdAt: 1, sendState: "waiting-idle" }],
  });
  await v.refocus(0, 0);
  onTestFinished(subscribeChatOutboxQueue(v.host, () => v.draw()));
  const wake = vi.fn();
  const timers = vi.spyOn(globalThis, "setTimeout");
  scheduleChatOutboxRetry(owner, key, 30_000, wake);
  const endBackoff = timers.mock.lastCall?.[0] as () => void;
  const timer = timers.mock.results.at(-1)?.value;
  timers.mockRestore();
  onTestFinished(() => clearTimeout(timer));
  await v.check(1, 2);
  endBackoff();
  expect(wake).toHaveBeenCalledExactlyOnceWith(owner);
  freeze(30_001);
  await v.refocus(2);
});

it("rechecks Talk with only paused follow-ups and leaves them paused", async () => {
  const row = { id: "first", text: "Next", createdAt: 1, sendState: "waiting-idle" } as const;
  const { host, mount } = scopedVoice();
  host.chatQueue = [row];
  setChatQueuePaused(host, true);
  onTestFinished(() => void setChatQueuePaused(host, false));
  const v = await mount({ queue: [row, { ...row, id: "second" }] });
  await v.refocus(0);
  setChatQueuePaused(host, true);
  v.draw();
  await v.check(1, 2, focus());
  expect(v.props.pausedQueueIds?.size).toBe(2);
});

it.each(["settled", "pending", "unavailable", "menu"])("mixed metadata: %s", async (reply) => {
  const pending = reply === "pending" || reply === "unavailable";
  const ready = reply === "settled" || reply === "pending";
  const v = await scopedVoice(undefined, pending).mount();
  await v.check(Number(!pending), 2);
  if (reply === "menu") {
    v.hold();
    await v.check(1, 4, v.open());
    await v.escape();
  }
  v.change("main", true);
  v.read.resolve(await catalogClient(ready, true).request("talk.catalog"));
  const calls = reply === "menu" ? 4 : 2;
  await v.check(Number(ready), calls);
  v.request.mockImplementation(catalogClient(!ready, !ready).request);
  await v.check(Number(!ready), calls + 2, reply === "pending" ? v.open() : focus());
});

it.each([false, true])("retries due Talk on draft clear (mixed: %s)", async (mixed) => {
  const clock = freeze();
  const v = await scopedVoice().mount();
  await v.check(1, 2);
  v.request.mockResolvedValueOnce(await catalogClient(false, true).request("talk.catalog"));
  clock.mockReturnValue(Date.now() + 30_000);
  await v.check(0, 4, focus());
  if (mixed) {
    v.change(undefined, true);
  }
  clock.mockReturnValue(Date.now() + 29_999);
  await v.check(0, 4, focusTwice());
  v.draw({ draft: "Notes" });
  clock.mockReturnValue(Date.now() + 1);
  await v.refocus(4, 0);
  v.draw({ draft: "" });
  await v.check(1, 6);
  await v.check(1, 6, focusTwice());
});

it.each([true, false])("keeps a settled open menu quiet on focus (speech: %s)", async (speech) => {
  const v = await scopedVoice().mount();
  await expectEventually(v.waveform, 1);
  v.request.mockImplementation(catalogClient(false, true, speech).request);
  await v.check(Number(speech), 4, v.open());
  freeze(speech ? 30_001 : 0);
  await v.refocus(4);
  await v.expectOpen(true);
  v.request.mockRejectedValueOnce(new Error("Offline"));
  v.emit("config.changed", {});
  await expectEventually(() => v.request.mock.calls.length, 6);
  await v.check(Number(speech), 8, focus());
});

it("lets the microphone menu replace invalidated speech discovery", async () => {
  const scope = scopedVoice();
  const speech = createDeferred<never>();
  scope.request
    .mockImplementationOnce(catalogClient(false, true, true).request)
    .mockResolvedValueOnce({ config: { talk: { realtime: { mode: "stt-tts" } } } })
    .mockReturnValueOnce(speech.promise);
  const v = await scope.mount();
  await expectEventually(v.methods, ["talk.catalog", "talk.config", "tts.status"]);
  onTestFinished(() => speech.reject(new Error("Retired")));
  v.draw({ draft: "Notes" });
  await focus();
  v.emit("config.changed", {});
  await v.refocus(3);
  v.hold();
  await v.check(0, 5, v.open());
  await v.escape();
  await v.open();
  expect(v.request).toHaveBeenCalledTimes(5);
  v.read.resolve(await catalogClient(false, true).request("talk.catalog"));
  const row = () => v.root.querySelector('[data-chat-talk-capability="realtime"]')?.textContent;
  await waitForSolid(() => expect(row()).toContain(copy("realtimeTalkProviderUnavailable")));
  speech.reject(new Error("Retired"));
  await focus();
  expect(row()).toContain(copy("realtimeTalkProviderUnavailable"));
  expect(v.props.draft).toBe("Notes");
  expect(v.request).toHaveBeenCalledTimes(5);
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
  const v = await scopedVoice().mount();
  const identify = async (id: string | null) => {
    v.update({ selfUser: id ? { id, identity: { type: "profile", id }, name: id } : null });
    v.draw();
    await focus();
  };
  await v.check(1, 2);
  await v.check(1, 2, identify("first"));
  v.request.mockResolvedValueOnce(await catalogClient(false, false).request("talk.catalog"));
  await v.check(0, 4, identify("second"));
  v.draw({ draft: "Notes" });
  await identify(null);
  expect(v.request).toHaveBeenCalledTimes(4);
  v.draw({ draft: "" });
  await v.check(1, 6);
});

it.each(["split", "realtime", "draft"])("renews aged Talk on idle return: %s", async (mode) => {
  const split = mode === "split" ? true : undefined;
  const clock = freeze();
  const v = await scopedVoice(split).mount();
  await expectEventually(v.waveform, 1);
  clock.mockReturnValue(Date.now() + 29_999);
  if (!split) {
    v.draw({ sessionKey: "agent:main:second" });
  }
  await v.refocus(2);
  v.draw({ draft: "Notes" });
  clock.mockReturnValue(Date.now() + 1);
  await v.refocus(2);
  v.hold();
  v.draw({ draft: "" });
  expect(v.request).toHaveBeenCalledTimes(2);
  await v.check(split ? 1 : 0, 4);
  await focusTwice();
  await focus();
  expect(v.methods()).toEqual(["talk.catalog", "talk.config", "talk.catalog", "talk.config"]);
  v.read.resolve(await coldCatalog(split, split ? "media-cli" : "realtime"));
  await expectEventually(v.waveform, 0);
  if (mode === "draft") {
    v.draw({ draft: "Follow up" });
    await v.refocus(4);
    v.draw({ draft: "" });
  } else {
    await focus();
  }
  await expectEventually(v.waveform, 1);
  await v.refocus(6);
});

it("keeps confirmed Talk during and after a failed deferred talk.config refresh", async () => {
  const v = await scopedVoice().mount();
  await v.check(1, 2);
  v.draw({ draft: "Notes" });
  freeze(30_001);
  await focus();
  const ready = catalogClient(true, true).request;
  v.request.mockImplementation((method) =>
    method === "talk.config" ? v.read.promise : ready(method),
  );
  v.draw({ draft: "" });
  await v.check(1, 4, vi.dynamicImportSettled());
  button(v.root, copy("realtimeTalkCapability")).click();
  expect(v.props.onToggleRealtimeTalk).toHaveBeenCalledOnce();
  v.read.reject(new Error("Offline"));
  await v.check(1, 4, vi.dynamicImportSettled());
});

it("does not offer expired Talk while checking another chat for the same agent", async () => {
  const v = await scopedVoice().mount();
  await v.check(1, 2);
  freeze(30_001);
  v.hold();
  v.draw({ sessionKey: "agent:main:second" });
  await v.check(0, 4);
  expect(v.request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "agent:main:second" });
  await v.refocus(4);
  v.read.resolve(await catalogClient(true, true).request("talk.catalog"));
  await expectEventually(v.waveform, 1);
});

async function coldCatalog(split: boolean | undefined, via: string) {
  const providers = via === "media" ? [{ id: "voice", configured: false }] : [];
  const media = via.startsWith("media");
  const source = media ? { source: "media-understanding" } : { activeProvider: "voice" };
  const ready = await catalogClient(true, true, split).request("talk.catalog");
  const mode = split ? "transcription" : "realtime";
  return Object.assign(ready, { [mode]: { ready: false, providers, ...source } });
}

const changes = ["event", "reconnect", "media", "media-cli", "failed", "held"];
it.each(changes)("refreshes idle Talk on %s", async (via) => {
  const v = await scopedVoice(undefined, true).mount();
  for (let i = 0; i < 17; i++) {
    v.change("main");
  }
  v.read.resolve(await catalogClient(false, false).request("talk.catalog"));
  await v.check(1, 4);
  expect(v.listen).toHaveBeenCalledOnce();
  v.change("other");
  await v.check(1, 4, focusTwice());
  const split = via === "reconnect" || via.startsWith("media") ? true : undefined;
  if (via === "failed" || via === "held") {
    const row = { id: via, text: "Retained message", createdAt: 1, sendState: via } as const;
    v.props.queue = [row, { ...row, id: "cmd", text: "/compact", localCommandName: "compact" }];
  }
  for (const ready of [false, true]) {
    v.request.mockImplementation(catalogClient(ready, ready, split).request);
    await (via === "event" ? v.change("main") : v.reconnect());
    await v.check(Number(ready), ready ? 8 : 6, focusTwice());
  }
  const ready = catalogClient(true, true, split).request;
  v.request.mockImplementationOnce(ready).mockRejectedValueOnce(new Error("Offline"));
  await v.open();
  await v.escape();
  expect(v.talk()).toBe(1);
  expect(await composer(v.props.paneId).microphonePicker?.readDictationReady()).toBe(true);
  expect(v.request).toHaveBeenCalledTimes(10);
  v.request.mockResolvedValueOnce(await coldCatalog(split, via));
  for (const available of [false, true]) {
    await v.check(Number(available), available ? 14 : 12, focus());
  }
});
