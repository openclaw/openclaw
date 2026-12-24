/* @vitest-environment jsdom */
/* eslint-disable no-underscore-dangle -- This external RFB mock reproduces the pinned noVNC 1.7.0 private instance contract. */

import { createRoot, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { DesktopClient } from "./desktop-client.ts";
import { createDesktopMobileKeyboard } from "./desktop-mobile-keyboard.ts";
import type { NoVncFirstImageHost } from "./novnc-first-image.ts";

class FakeSocket extends EventTarget {
  readonly url: string;

  constructor(url: string) {
    super();
    this.url = url;
  }
}

function createFakeRfb() {
  const instances: FakeRfb[] = [];
  class FakeRfb extends EventTarget {
    background = "";
    viewOnly = false;
    scaleViewport = false;
    resizeSession = false;
    readonly disconnect = vi.fn();
    readonly sendKey = vi.fn();
    autoFirstImage = true;
    _display: NoVncFirstImageHost["_display"] = {
      width: 2,
      height: 2,
      _viewportLoc: { x: 0, y: 0, w: 2, h: 2 },
      _damageBounds: { left: 65535, top: 65535, right: 0, bottom: 0 },
      _damage(x, y, width, height) {
        this._damageBounds.left = Math.min(this._damageBounds.left, x);
        this._damageBounds.top = Math.min(this._damageBounds.top, y);
        this._damageBounds.right = Math.max(this._damageBounds.right, x + width);
        this._damageBounds.bottom = Math.max(this._damageBounds.bottom, y + height);
      },
      _scanRenderQ() {},
      pending: () => false,
      resize(width, height) {
        this.width = this._viewportLoc.w = width;
        this.height = this._viewportLoc.h = height;
        this._damage(0, 0, width, height);
        this.flip();
      },
      flip() {
        this._damageBounds = { left: 65535, top: 65535, right: 0, bottom: 0 };
      },
    };
    _handleDataRect() {
      this._display._damage(0, 0, 2, 2);
      return true;
    }
    readonly originals = {
      data: Object.getOwnPropertyDescriptor(FakeRfb.prototype, "_handleDataRect"),
      damage: Object.getOwnPropertyDescriptor(this._display, "_damage"),
      scan: Object.getOwnPropertyDescriptor(this._display, "_scanRenderQ"),
      resize: Object.getOwnPropertyDescriptor(this._display, "resize"),
      flip: Object.getOwnPropertyDescriptor(this._display, "flip"),
    };
    override dispatchEvent(event: Event): boolean {
      const result = super.dispatchEvent(event);
      if (event.type === "connect" && this.autoFirstImage) {
        this._handleDataRect();
        this._display.flip();
      }
      return result;
    }

    override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
      super.addEventListener(type, callback);
    }

    constructor(
      readonly target: HTMLElement,
      readonly channel: string | WebSocket,
      readonly options?: { credentials?: { username?: string; password?: string } },
    ) {
      super();
      instances.push(this);
    }
  }
  return { Rfb: FakeRfb, instances };
}

function mockDesktopClient(
  rfb: ReturnType<typeof createFakeRfb>["Rfb"] | Promise<ReturnType<typeof createFakeRfb>["Rfb"]>,
  createSocket: (url: string) => FakeSocket = (url) => new FakeSocket(url),
) {
  // mock-isolation: Replace the external RFB module, including its pending lazy initialization.
  vi.doMock("@novnc/novnc", async () => ({ default: await rfb }));
  vi.stubGlobal(
    "WebSocket",
    vi.fn(function (url: string) {
      return createSocket(url);
    }),
  );
  return new DesktopClient();
}

function setupClient() {
  const { Rfb, instances } = createFakeRfb();
  const client = mockDesktopClient(Rfb);
  const target = document.createElement("div");
  const canvas = document.createElement("canvas");
  target.append(canvas);
  const connect = (options: Partial<Parameters<DesktopClient["connect"]>[0]> = {}) =>
    client.connect({
      target,
      wsUrl: "ws://control.example.test/desktop/observe",
      viewOnly: false,
      isCurrent: () => true,
      ...options,
    });
  return { instances, target, canvas, connect };
}

afterEach(() => {
  vi.doUnmock("@novnc/novnc");
  vi.unstubAllGlobals();
});

describe("DesktopClient", () => {
  it.each([false, true])(
    "normalizes only the native Apple command alias (nativeInput=%s)",
    async (nativeInput) => {
      const { Rfb, instances } = createFakeRfb();
      let originalSendKey: ReturnType<typeof vi.fn> | undefined;
      class CapturingRfb extends Rfb {
        constructor(...args: ConstructorParameters<typeof Rfb>) {
          super(...args);
          originalSendKey = this.sendKey;
        }
      }
      const client = mockDesktopClient(CapturingRfb);
      const target = document.createElement("div");
      const handle = await client.connect({
        target,
        wsUrl: "ws://desktop.test/observe",
        viewOnly: false,
        isCurrent: () => true,
        nativeInput,
      });
      const rfb = instances[0]!;
      rfb.dispatchEvent(new Event("connect"));
      for (const [symbol, code] of [
        [0xffe9, "MetaLeft"],
        [0xffe9, "AltLeft"],
        [0xffeb, "MetaLeft"],
        [0xff7e, "AltLeft"],
        [0xfe03, "AltRight"],
      ] as const) {
        rfb.sendKey(symbol, code, true);
        rfb.sendKey(symbol, code, false);
      }
      expect(originalSendKey?.mock.calls).toEqual([
        [nativeInput ? 0xffeb : 0xffe9, "MetaLeft", true],
        [nativeInput ? 0xffeb : 0xffe9, "MetaLeft", false],
        [0xffe9, "AltLeft", true],
        [0xffe9, "AltLeft", false],
        [0xffeb, "MetaLeft", true],
        [0xffeb, "MetaLeft", false],
        [0xff7e, "AltLeft", true],
        [0xff7e, "AltLeft", false],
        [0xfe03, "AltRight", true],
        [0xfe03, "AltRight", false],
      ]);
      handle.disconnect();
    },
  );

  it("receives clipboard text only after primary paint and never while hidden", async () => {
    const { connect, instances } = setupClient();
    const onClipboardChange = vi.fn();
    const handle = await connect({ onClipboardChange });
    const rfb = instances[0]!;
    rfb.autoFirstImage = false;
    rfb.dispatchEvent(new Event("connect"));
    const clipboard = () =>
      rfb.dispatchEvent(new CustomEvent("clipboard", { detail: { text: "from guest" } }));
    clipboard();
    expect(handle.clipboardText).toBeUndefined();
    expect(onClipboardChange).not.toHaveBeenCalled();
    rfb._handleDataRect();
    rfb._display.flip();
    clipboard();
    expect(handle.clipboardText).toBe("from guest");
    handle.setPresented(false);
    clipboard();
    handle.setPresented(true);
    expect(handle.clipboardText).toBeUndefined();
    handle.disconnect();
  });

  it("hands noVNC the remote-access loader's socket and sends only each view's bytes", async () => {
    const root = document.documentElement;
    root.setAttribute("data-openclaw-id-enabled", "true");
    root.setAttribute("data-openclaw-control-ui-base-path", "");
    const send = vi.fn();
    const carried = Object.assign(new FakeSocket("ws://claw.example.test/desktop/observe"), {
      send,
    });
    const createWebSocket = vi.fn(() => carried);
    try {
      const { connect, instances } = setupClient();
      vi.stubGlobal("__openclawTransport", { createWebSocket });
      await connect({ wsUrl: "ws://claw.example.test/desktop/observe" });
      expect(createWebSocket).toHaveBeenCalledExactlyOnceWith(
        "ws://claw.example.test/desktop/observe",
      );
      expect(instances[0]?.channel).toBe(carried);
      const queue = new Uint8Array([9, 1, 2, 9, 9, 9, 9, 9]);
      (instances[0]!.channel as WebSocket).send(new Uint8Array(queue.buffer, 1, 2));
      expect(send).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1, 2]));
      expect(send.mock.calls[0]).toEqual([
        expect.objectContaining({ byteOffset: 0, byteLength: 2 }),
      ]);
      expect((send.mock.calls[0] as [Uint8Array])[0].buffer.byteLength).toBe(2);
    } finally {
      root.removeAttribute("data-openclaw-id-enabled");
      root.removeAttribute("data-openclaw-control-ui-base-path");
    }
  });

  it("retires noVNC callbacks after its permanent disconnect", async () => {
    const { instances, connect } = setupClient();
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();
    const onSecurityFailure = vi.fn();
    await connect({ onConnect, onDisconnect, onSecurityFailure });
    const rfb = instances[0]!;
    rfb.dispatchEvent(new Event("connect"));
    rfb.dispatchEvent(new CustomEvent("disconnect", { detail: { clean: true } }));
    rfb.dispatchEvent(new Event("connect"));
    rfb.dispatchEvent(new CustomEvent("securityfailure", { detail: { status: 1 } }));
    rfb.dispatchEvent(new CustomEvent("disconnect", { detail: { clean: true } }));
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({ clean: true });
    expect(onSecurityFailure).not.toHaveBeenCalled();
  });

  it.each(["handshake", "first image"])(
    "expires stalled %s once and leaves a ready replacement connected",
    async (stage) => {
      vi.useFakeTimers();
      const { instances, connect } = setupClient();
      const onConnect = vi.fn();
      const onDisconnect = vi.fn();
      try {
        const stalled = await connect({ onConnect, onDisconnect });
        instances[0]!.autoFirstImage = false;
        if (stage === "first image") {
          instances[0]!.dispatchEvent(new Event("connect"));
        }
        await vi.advanceTimersByTimeAsync(30_000);
        expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({ clean: false });
        expect(instances[0]!.disconnect).toHaveBeenCalledOnce();
        instances[0]!.dispatchEvent(new Event("connect"));
        instances[0]!.dispatchEvent(new CustomEvent("disconnect", { detail: { clean: true } }));
        expect(onConnect).not.toHaveBeenCalled();
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        stalled.disconnect();

        const replacement = await connect({ onConnect, onDisconnect });
        instances[1]!.dispatchEvent(new Event("connect"));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onConnect).toHaveBeenCalledOnce();
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(instances[1]!.disconnect).not.toHaveBeenCalled();
        replacement.disconnect();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["paint", "disconnect", "stale"])(
    "gates input until primary pixels and restores first-image hooks after %s",
    async (ending) => {
      const { instances, canvas, connect } = setupClient();
      const onConnect = vi.fn();
      const keys = vi.fn();
      canvas.addEventListener("keydown", keys);
      let current = true;
      const handle = await connect({ onConnect, isCurrent: () => current });
      const rfb = instances[0]!;
      rfb.autoFirstImage = false;
      rfb.dispatchEvent(new Event("connect"));
      rfb._display.resize(3, 3);
      handle.sendText("hidden");
      handle.sendBackspace();
      expect([
        rfb.viewOnly,
        onConnect.mock.calls.length,
        keys.mock.calls.length,
        rfb.sendKey.mock.calls.length,
      ]).toEqual([true, 0, 0, 0]);
      if (ending === "disconnect") {
        handle.disconnect();
      }
      if (ending === "stale") {
        current = false;
      }
      rfb._handleDataRect();
      rfb._display.flip();
      expect(onConnect).toHaveBeenCalledTimes(ending === "paint" ? 1 : 0);
      expect(
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(rfb), "_handleDataRect"),
      ).toEqual(rfb.originals.data);
      expect(Object.hasOwn(rfb, "_handleDataRect")).toBe(false);
      for (const key of ["damage", "scan", "resize", "flip"] as const) {
        const method = key === "damage" ? "_damage" : key === "scan" ? "_scanRenderQ" : key;
        expect(Object.getOwnPropertyDescriptor(rfb._display, method)).toEqual(rfb.originals[key]);
      }
      handle.sendText("visible");
      expect(keys).toHaveBeenCalledTimes(ending === "paint" ? 7 : 0);
      handle.disconnect();
    },
  );

  it.each([
    { trusted: true, held: false },
    { trusted: true, held: true },
    { trusted: false, held: false },
  ])(
    "reconciles keyboard focus snapshots only when trusted=$trusted, held=$held",
    async ({ trusted, held }) => {
      const { instances, canvas, connect } = setupClient();
      const handle = await connect();
      instances[0]!.dispatchEvent(new Event("connect"));
      const input = document.createElement("textarea");
      const [keyboard, dispose] = createRoot(
        (disposeRoot) => [createDesktopMobileKeyboard(() => handle), disposeRoot] as const,
      );
      flush();
      keyboard.inputRef(input);
      input.addEventListener("input", (event) => keyboard.handleInput(event as InputEvent));
      const events: string[] = [];
      for (const type of ["keydown", "keyup"]) {
        canvas.addEventListener(type, (event) => {
          events.push(`${event.type}:${(event as KeyboardEvent).key}`);
        });
      }
      try {
        keyboard.reset();
        keyboard.handleKeyboardEvent(
          new KeyboardEvent("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true }),
        );
        const snapshot = new MouseEvent("click", { shiftKey: held });
        keyboard.focus(
          new Proxy(snapshot, {
            get(snapshotEvent, key) {
              if (key === "isTrusted") {
                return trusted;
              }
              if (key === "getModifierState") {
                return snapshotEvent.getModifierState.bind(snapshotEvent);
              }
              return Reflect.get(snapshotEvent, key);
            },
          }),
        );
        input.value += "p";
        input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "p" }));
        expect(events).toEqual([
          "keydown:Shift",
          "keyup:Shift",
          "keydown:p",
          ...(trusted && !held ? [] : ["keydown:Shift"]),
        ]);
      } finally {
        dispose();
        handle.disconnect();
      }
    },
  );

  it.each(["blur", "reset", "replacement", "view-only"])(
    "does not restore old keyboard modifiers after %s",
    async (transition) => {
      const { instances, canvas, connect } = setupClient();
      const original = await connect();
      instances[0]!.dispatchEvent(new Event("connect"));
      let handle = original;
      let controlling = true;
      const input = document.createElement("textarea");
      const [keyboard, dispose] = createRoot(
        (disposeRoot) =>
          [createDesktopMobileKeyboard(() => (controlling ? handle : null)), disposeRoot] as const,
      );
      flush();
      keyboard.inputRef(input);
      input.addEventListener("input", (event) => keyboard.handleInput(event as InputEvent));
      const keys: string[] = [];
      canvas.addEventListener("keydown", (event) => keys.push(event.key));
      try {
        keyboard.reset();
        keyboard.handleKeyboardEvent(
          new KeyboardEvent("keydown", {
            key: "Control",
            code: "ControlLeft",
            ctrlKey: true,
            location: 1,
          }),
        );
        if (transition === "blur") {
          window.dispatchEvent(new Event("blur"));
        } else if (transition === "reset") {
          keyboard.reset();
        } else if (transition === "replacement") {
          original.disconnect();
          handle = await connect();
          instances[1]!.dispatchEvent(new Event("connect"));
        } else {
          controlling = false;
        }
        input.value += "p";
        input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "p" }));
        expect(keys).toEqual(transition === "view-only" ? ["Control"] : ["Control", "p"]);
      } finally {
        dispose();
        handle.disconnect();
      }
    },
  );

  it.each([false, true])(
    "opens a socket after the RFB loader only while the operation remains current (%s)",
    async (remainsCurrent) => {
      const { Rfb, instances } = createFakeRfb();
      const loaded = createDeferred<typeof Rfb>();
      const createSocket = vi.fn((url: string) => new FakeSocket(url));
      const client = mockDesktopClient(loaded.promise, createSocket);
      let current = true;
      const pending = client.connect({
        wsUrl: "ws://control.example.test/desktop/observe",
        viewOnly: false,
        target: document.createElement("div"),
        isCurrent: () => current,
      });
      const result = pending.then(
        (handle) => ({ handle, error: undefined }),
        (error: unknown) => ({ handle: undefined, error }),
      );
      try {
        expect(createSocket).not.toHaveBeenCalled();
        current = remainsCurrent;
        loaded.resolve(Rfb);
        const outcome = await result;
        expect(createSocket).toHaveBeenCalledTimes(remainsCurrent ? 1 : 0);
        if (remainsCurrent) {
          expect(outcome.error).toBeUndefined();
          expect(instances).toHaveLength(1);
        } else {
          expect(outcome.error).toMatchObject({ name: "AbortError" });
          expect(instances).toHaveLength(0);
        }
      } finally {
        loaded.resolve(Rfb);
        (await result).handle?.disconnect();
      }
    },
  );

  it.each([
    ["http://control.example.test/chat", "ws://control.example.test/desktop/observe?token=abc"],
    ["https://control.example.test/chat", "wss://control.example.test/desktop/observe?token=abc"],
  ])("resolves relative observer URLs against %s", async (gatewayUrl, expectedUrl) => {
    const { Rfb, instances } = createFakeRfb();
    const sockets: FakeSocket[] = [];
    const client = mockDesktopClient(Rfb, (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    });
    const target = document.createElement("div");

    await client.connect({
      gatewayUrl,
      isCurrent: () => true,
      wsUrl: "/desktop/observe?token=abc",
      credentials: { password: "secret" },
      viewOnly: true,
      target,
    });

    expect(sockets[0]?.url).toBe(expectedUrl);
    expect(target.contains(instances[0]!.target)).toBe(true);
    expect(instances[0]?.channel).toBe(sockets[0]);
  });

  it("propagates RFB options and disconnects through the returned handle", async () => {
    const { instances, canvas, connect } = setupClient();
    const onKeyDown = vi.fn();
    canvas.addEventListener("keydown", onKeyDown);
    const handle = await connect({
      gatewayUrl: "ws://control.example.test",
      wsUrl: "/desktop/observe",
      credentials: { username: "operator", password: "secret" },
      background: "rgb(8, 8, 8)",
      sizingMode: "actual",
    });

    expect(instances[0]).toMatchObject({
      background: "rgb(8, 8, 8)",
      viewOnly: true,
      scaleViewport: false,
    });
    expect(instances[0]?.options).toEqual({
      credentials: { username: "operator", password: "secret" },
    });

    instances[0]!.dispatchEvent(new Event("connect"));
    expect(instances[0]?.viewOnly).toBe(false);
    handle.setSizingMode("fit");
    expect(instances[0]?.scaleViewport).toBe(true);
    handle.sendKeyboardEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK" }));
    expect(onKeyDown).toHaveBeenCalledOnce();
    expect((onKeyDown.mock.calls[0]?.[0] as KeyboardEvent | undefined)?.key).toBe("k");
    handle.sendText("m");
    handle.sendBackspace();
    expect(onKeyDown.mock.calls.map((call) => (call[0] as KeyboardEvent | undefined)?.key)).toEqual(
      ["k", "m"],
    );
    expect(instances[0]?.sendKey).toHaveBeenCalledExactlyOnceWith(0xff08, "Backspace");

    handle.disableInput();
    expect(instances[0]?.viewOnly).toBe(true);
    handle.disconnect();
    handle.disconnect();
    expect(instances[0]?.disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    { canResize: true, viewOnly: false, resizes: true },
    { canResize: true, viewOnly: true, resizes: false },
    { canResize: false, viewOnly: false, resizes: false },
    { canResize: undefined, viewOnly: false, resizes: false },
  ])(
    "gates Match at the authenticated controller boundary ($canResize/$viewOnly)",
    async ({ canResize, viewOnly, resizes }) => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      const { instances, connect } = setupClient();
      const handle = await connect({
        canResize,
        viewOnly,
        sizingMode: "match",
      });
      const rfb = instances[0]!;
      expect(rfb.scaleViewport).toBe(true);
      expect(rfb.resizeSession).toBe(false);
      rfb.dispatchEvent(new Event("connect"));
      expect(rfb.resizeSession).toBe(resizes);
      handle.setPresented(false);
      expect([rfb.viewOnly, rfb.resizeSession]).toEqual([true, false]);
      handle.setSizingMode("match");
      expect(rfb.resizeSession).toBe(false);
      handle.setPresented(true);
      expect([rfb.viewOnly, rfb.resizeSession]).toEqual([viewOnly, resizes]);
      handle.setSizingMode("actual");
      expect([rfb.scaleViewport, rfb.resizeSession]).toEqual([false, false]);
      for (const mode of ["fit-height", "fit-width"] as const) {
        handle.setSizingMode(mode);
        expect([rfb.scaleViewport, rfb.resizeSession]).toEqual([true, false]);
      }
      handle.setSizingMode("match");
      expect([rfb.scaleViewport, rfb.resizeSession]).toEqual([true, resizes]);
      handle.setSizingMode("fit");
      expect([rfb.scaleViewport, rfb.resizeSession]).toEqual([true, false]);
      handle.disconnect();
    },
  );

  it.each(["disableInput", "disconnect", "securityfailure", "stale", "onConnect"] as const)(
    "never re-enables resizing after %s",
    async (transition) => {
      const { instances, connect } = setupClient();
      let current = true;
      const handle = await connect({
        isCurrent: () => current,
        canResize: true,
        sizingMode: "match",
        onConnect: transition === "onConnect" ? () => handle.disconnect() : undefined,
      });
      const rfb = instances[0]!;
      rfb.dispatchEvent(new Event("connect"));
      if (transition === "stale") {
        current = false;
      } else if (transition === "securityfailure") {
        rfb.dispatchEvent(new CustomEvent("securityfailure", { detail: { status: 1 } }));
      } else if (transition !== "onConnect") {
        handle[transition]();
        expect(rfb.resizeSession).toBe(false);
      }
      handle.setSizingMode("match");
      handle.setPresented(false);
      handle.setPresented(true);
      rfb.dispatchEvent(new Event("connect"));
      expect(rfb.resizeSession).toBe(false);
      handle.disconnect();
    },
  );

  it.each([
    { clean: true, close: { code: 4000, reason: "control-taken" } },
    { clean: false, close: undefined },
  ])("preserves RFB clean=$clean with socket close $close", async ({ clean, close }) => {
    const { Rfb, instances } = createFakeRfb();
    const socket = new FakeSocket("ws://control.example.test/desktop/observe");
    const onDisconnect = vi.fn();
    const client = mockDesktopClient(Rfb, () => socket);

    const handle = await client.connect({
      wsUrl: "ws://control.example.test/desktop/observe",
      isCurrent: () => true,
      viewOnly: true,
      target: document.createElement("div"),
      onDisconnect,
    });
    onDisconnect.mockImplementation(() => handle.disconnect());
    if (close) {
      socket.dispatchEvent(new CloseEvent("close", close));
    }
    instances[0]?.dispatchEvent(new CustomEvent("disconnect", { detail: { clean } }));

    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({ ...close, clean });
    handle.disconnect();
    expect(instances[0]?.disconnect).not.toHaveBeenCalled();
    if (!close) {
      socket.dispatchEvent(new CloseEvent("close", { code: 1000 }));
      expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({ clean });
    }
  });

  it.each([
    ["LF", "é\nΩ", ["é", "Enter", "Ω"]],
    ["CRLF", "é\r\nΩ", ["é", "Enter", "Ω"]],
    ["CR", "é\rΩ", ["é", "Enter", "Ω"]],
    ["blank lines", "\n\r\n\r", ["Enter", "Enter", "Enter"]],
  ] as const)("sends %s text line breaks as single Enter presses", async (_name, text, keys) => {
    const { instances, canvas, connect } = setupClient();
    const events: KeyboardEvent[] = [];
    const onKey = (event: KeyboardEvent) => events.push(event);
    canvas.addEventListener("keydown", onKey);
    canvas.addEventListener("keyup", onKey);
    const handle = await connect();
    instances[0]!.dispatchEvent(new Event("connect"));

    handle.sendText(text);

    expect(events.map(({ type, key, code }) => ({ type, key, code }))).toEqual(
      keys.map((key) => ({ type: "keydown", key, code: "Unidentified" })),
    );
    handle.disconnect();
  });
});
