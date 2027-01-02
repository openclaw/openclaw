import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { createDeferred } from "../../test/helpers/promise.js";
import type { NoVncFirstImageHost } from "../../ui/src/components/desktop/novnc-first-image.ts";
import type { ComputerDesktopSession } from "../plugins/computer-desktop.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { createDesktopComputerRfbStream } from "./desktop-computer-rfb.js";

type ViewerRfb = {
  sendKey(keysym: number, code: string | null, down?: boolean): void;
  clipboardPasteFrom(text: string): void;
};

async function viewer(stream: Duplex, platform = "Linux x86_64") {
  const require = createRequire(path.join(process.cwd(), "ui/package.json"));
  const source = require.resolve("@novnc/novnc");
  const { default: Rfb }: { default: { prototype: ViewerRfb } } = await import(
    pathToFileURL(source).href
  );
  const {
    default: Keyboard,
  }: {
    default: new (target: HTMLElement) => {
      onkeyevent: (symbol: number, code: string, down: boolean) => void;
      grab(): void;
      ungrab(): void;
    };
  } = await import(pathToFileURL(path.join(path.dirname(source), "input/keyboard.js")).href);
  const browser = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  onTestFinished(() => browser.mockRestore());
  let bytes: number[] = [];
  const wire: Buffer[] = [];
  const socket = {
    sQpush8(value: number) {
      bytes.push(value & 255);
    },
    sQpush16(value: number) {
      bytes.push((value >>> 8) & 255, value & 255);
    },
    sQpush32(value: number) {
      bytes.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
    },
    sQpushBytes(value: Uint8Array) {
      bytes.push(...value);
    },
    flush() {
      const message = Buffer.from(bytes);
      bytes = [];
      wire.push(message);
      stream.write(message);
    },
  };
  const clients: ViewerRfbAdapter[] = [];
  /* eslint-disable no-underscore-dangle -- This external fixture implements the pinned noVNC 1.7.0 display contract observed by first-image readiness. */
  class ViewerRfbAdapter extends EventTarget {
    background = "";
    scaleViewport = false;
    resizeSession = false;
    _rfbConnectionState = "connected";
    viewOnly = false;
    _qemuExtKeyEventSupported = false;
    _clipboardServerCapabilitiesFormats = {};
    _clipboardServerCapabilitiesActions = {};
    _sock = socket;
    _display: NoVncFirstImageHost["_display"] = {
      width: 2,
      height: 2,
      _viewportLoc: { x: 0, y: 0, w: 2, h: 2 },
      _damageBounds: { left: 65535, top: 65535, right: 0, bottom: 0 },
      _damage(x, y, width, height) {
        this._damageBounds = { left: x, top: y, right: x + width, bottom: y + height };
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
    paint() {
      this._handleDataRect();
      this._display.flip();
    }
    private readonly keyboard: InstanceType<typeof Keyboard>;

    constructor(target: HTMLElement) {
      super();
      Object.defineProperty(this, "_viewOnly", { get: () => this.viewOnly });
      const canvas = document.createElement("canvas");
      target.append(canvas);
      this.keyboard = new Keyboard(canvas);
      this.keyboard.onkeyevent = (symbol, code, down) => this.sendKey(symbol, code, down);
      this.keyboard.grab();
      clients.push(this);
    }

    sendKey(symbol: number, code: string | null, down?: boolean) {
      Rfb.prototype.sendKey.call(this, symbol, code, down);
    }
    clipboardPasteFrom(text: string) {
      Rfb.prototype.clipboardPasteFrom.call(this, text);
    }
    disconnect() {
      this.keyboard.ungrab();
    }
  }
  /* eslint-enable no-underscore-dangle */
  vi.doMock(source, () => ({ default: ViewerRfbAdapter }));
  onTestFinished(() => {
    vi.doUnmock(source);
    vi.unstubAllGlobals();
  });
  vi.stubGlobal("WebSocket", class extends EventTarget {});
  const { DesktopClient } = await import("../../ui/src/components/desktop/desktop-client.ts");
  const target = document.createElement("div");
  document.body.append(target);
  const options = {
    target,
    wsUrl: "ws://desktop.test/observe",
    viewOnly: false,
    isCurrent: () => true,
    nativeInput: true,
  };
  const handle = await new DesktopClient().connect(options);
  onTestFinished(() => {
    handle.disconnect();
    target.remove();
  });
  const client = clients[0];
  if (!client) {
    throw new Error("expected viewer RFB client");
  }
  client.dispatchEvent(new Event("connect"));
  handle.sendText("not-ready");
  expect(wire).toEqual([]);
  client.paint();
  const event = (type: string, keyValue: string, code: string, modifiers: KeyboardEventInit = {}) =>
    handle.sendKeyboardEvent(
      new KeyboardEvent(type, {
        key: keyValue,
        code,
        location: /^(?:Meta|Control|Alt|Shift)Left$/u.test(code)
          ? 1
          : /^(?:Meta|Control|Alt|Shift)Right$/u.test(code)
            ? 2
            : 0,
        bubbles: true,
        cancelable: true,
        ...modifiers,
      }),
    );
  const pasteKey = (mac = false) => {
    const symbol = mac ? 0xffeb : 0xffe3;
    const code = mac ? "MetaLeft" : "ControlLeft";
    client.sendKey(symbol, code, true);
    client.sendKey(118, "KeyV");
    client.sendKey(symbol, code, false);
  };
  return {
    event,
    wire,
    pasteKey,
    paste(text: string, mac = false) {
      client.clipboardPasteFrom(text);
      pasteKey(mac);
    },
    clipboard(text: string) {
      client.clipboardPasteFrom(text);
    },
    text(text: string) {
      handle.sendText(text);
    },
  };
}

const RED =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
const BLUE =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgYPgPRmAKABf2A/1+6zfzAAAAAElFTkSuQmCC";
const streams: Duplex[] = [];
afterEach(async () => {
  await Promise.all(
    streams.splice(0).map(async (stream) => {
      if (stream.closed) {
        return;
      }
      const closed = new Promise<void>((resolve) => {
        stream.once("close", resolve);
      });
      stream.destroy();
      await closed;
    }),
  );
});

function image(base64 = RED): Awaited<ReturnType<ComputerDesktopSession["snapshot"]>> {
  return {
    format: "png",
    base64,
    width: 2,
    height: 2,
    referenceWidth: 1600,
    displayFrameId: `frame-${base64}`,
  };
}
function fixture(snapshot = vi.fn<ComputerDesktopSession["snapshot"]>(async () => image())) {
  const controller = new AbortController();
  const computer = {
    snapshot,
    act: vi.fn<ComputerDesktopSession["act"]>(async () => ({ ok: true })),
    close: vi.fn<ComputerDesktopSession["close"]>(async () => {}),
  };
  const stream = createDesktopComputerRfbStream({ computer, signal: controller.signal });
  stream.on("error", () => {});
  streams.push(stream);
  return { computer, stream, controller };
}
async function read(stream: Duplex, count: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  while (length < count) {
    const chunk: Buffer | null = stream.read(count - length);
    if (chunk) {
      chunks.push(chunk);
      length += chunk.length;
    } else {
      await once(stream, "readable");
    }
  }
  return Buffer.concat(chunks);
}
async function handshake(stream: Duplex, width = 2) {
  expect((await read(stream, 12)).toString()).toBe("RFB 003.008\n");
  stream.write(Buffer.from("RFB 003.008\n"));
  expect(await read(stream, 2)).toEqual(Buffer.from([1, 1]));
  stream.write(Buffer.from([1]));
  expect(await read(stream, 4)).toEqual(Buffer.alloc(4));
  stream.write(Buffer.from([1]));
  const init = await read(stream, 24);
  expect([init.readUInt16BE(0), init.readUInt16BE(2)]).toEqual([width, 2]);
  expect((await read(stream, init.readUInt32BE(20))).toString()).toBe("OpenClaw paired desktop");
  stream.write(Buffer.from([2, 0, 0, 2, 0, 0, 0, 7, 255, 255, 254, 252]));
}
const request = Buffer.from([3, 1, 0, 0, 0, 0, 0, 2, 0, 2]);
async function frame(stream: Duplex) {
  const header = await read(stream, 17);
  expect(header.subarray(0, 4)).toEqual(Buffer.from([0, 0, 0, 1]));
  expect(header.readInt32BE(12)).toBe(-260);
  expect(header[16]).toBe(0xa0);
  let byte = (await read(stream, 1))[0]!;
  let length = byte & 127;
  if (byte & 128) {
    byte = (await read(stream, 1))[0]!;
    length |= (byte & 127) << 7;
    if (byte & 128) {
      length |= (await read(stream, 1))[0]! << 14;
    }
  }
  return await read(stream, length);
}
function pointer(buttons: number, x: number, y: number): Buffer {
  const message = Buffer.from([5, buttons, 0, 0, 0, 0]);
  message.writeUInt16BE(x, 2);
  message.writeUInt16BE(y, 4);
  return message;
}
function key(down: boolean, symbol: number): Buffer {
  const message = Buffer.alloc(8);
  message[0] = 4;
  message[1] = down ? 1 : 0;
  message.writeUInt32BE(symbol, 4);
  return message;
}

it.each(["linux", "darwin"] as const)(
  "inserts one real viewer paste and preserves later shortcuts on %s",
  async (platform) => {
    const host = mockProcessPlatform(platform);
    onTestFinished(() => host.mockRestore());
    const { stream, computer } = fixture();
    await handshake(stream);
    stream.write(request);
    await frame(stream);
    const client = await viewer(stream, platform === "darwin" ? "MacIntel" : "Linux x86_64");
    const mac = platform === "darwin";
    const pasted = "café 東京 🦀";
    client.clipboard(Buffer.from(pasted).toString("latin1"));
    stream.write(request);
    await frame(stream);
    expect(computer.act).not.toHaveBeenCalled();
    client.pasteKey(mac);
    client.pasteKey(mac);
    client.text("x");
    stream.write(request);
    await frame(stream);
    expect(client.wire[0]?.[0]).toBe(6);
    expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
      { action: "type", text: pasted, refWidth: 1600, screenIndex: 0 },
      { action: "key", keys: `${mac ? "meta" : "ctrl"}+v`, refWidth: 1600, screenIndex: 0 },
      { action: "type", text: "x", refWidth: 1600, screenIndex: 0 },
    ]);
    client.paste("again", mac);
    client.paste("twice", mac);
    client.event("keydown", "Shift", "ShiftLeft", { shiftKey: true });
    client.paste("plain", mac);
    client.event("keyup", "Shift", "ShiftLeft");
    client.paste("", mac);
    client.text("y");
    stream.write(request);
    await frame(stream);
    expect(computer.act.mock.calls.slice(3).map(([action]) => action)).toEqual(
      ["again", "twice", "plain", "y"].map((text) => ({
        action: "type",
        text,
        refWidth: 1600,
        screenIndex: 0,
      })),
    );
    expect(stream.destroyed).toBe(false);
  },
);

it("drains real mobile text bursts in order while native input is pending", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  const pending = createDeferred<{ ok: true }>();
  const started = createDeferred();
  computer.act.mockImplementationOnce(async () => {
    started.resolve();
    return await pending.promise;
  });
  onTestFinished(() => pending.resolve({ ok: true }));
  const text = "abcdefghijklmnopqrstuvwxyz0123456789ΩЖ😀";
  client.text(text[0]!);
  await started.promise;
  client.text(text.slice(1));
  client.event("keydown", "Enter", "Enter");
  client.event("keyup", "Enter", "Enter");
  stream.write(Buffer.concat([pointer(1, 1, 1), pointer(0, 1, 1)]));
  client.text("after");
  expect(stream.destroyed).toBe(false);
  expect(computer.act).toHaveBeenCalledTimes(1);
  pending.resolve({ ok: true });
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    ...Array.from(text).map((character) => ({
      action: "type",
      text: character,
      refWidth: 1600,
      screenIndex: 0,
    })),
    { action: "key", keys: "Return", refWidth: 1600, screenIndex: 0 },
    {
      action: "left_click",
      x: 1,
      y: 1,
      refWidth: 1600,
      screenIndex: 0,
      displayFrameId: image().displayFrameId,
    },
    ...Array.from("after").map((character) => ({
      action: "type",
      text: character,
      refWidth: 1600,
      screenIndex: 0,
    })),
  ]);
  expect(stream.destroyed).toBe(false);
});

it("delivers a fresh frame while every native move has another move queued", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const capturedAfter: number[] = [];
  computer.snapshot.mockImplementation(async () => {
    capturedAfter.push(computer.act.mock.calls.length);
    return { ...image(), base64: BLUE };
  });
  const moving = createDeferred();
  const pending = createDeferred<{ ok: true }>();
  onTestFinished(() => pending.resolve({ ok: true }));
  computer.act.mockImplementation(async () => {
    const count = computer.act.mock.calls.length;
    if (count === 1) {
      stream.write(Buffer.concat([pointer(0, 1, 0), request, pointer(0, 0, 0), request]));
    } else {
      stream.write(pointer(0, count % 2, 0));
    }
    if (count === 5) {
      moving.resolve();
      return await pending.promise;
    }
    return { ok: true };
  });
  stream.write(pointer(0, 0, 0));
  await moving.promise;
  expect(capturedAfter).toEqual([2]);
  expect(stream.readableLength).toBeGreaterThan(0);
  expect(await frame(stream)).toEqual(Buffer.from(BLUE, "base64"));
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual(
    [0, 1, 0, 1, 0].map((x) => expect.objectContaining({ action: "mouse_move", x, y: 0 })),
  );
  stream.destroy();
});

it("settles a backpressured write on abort without dispatching queued input", async () => {
  const { stream, computer, controller } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const pending = createDeferred<{ ok: true }>();
  const started = createDeferred();
  computer.act.mockImplementationOnce(async () => {
    started.resolve();
    return await pending.promise;
  });
  onTestFinished(() => pending.resolve({ ok: true }));
  let written = false;
  stream.write(
    Buffer.concat(Array.from({ length: 50 }, () => [key(true, 97), key(false, 97)]).flat()),
    () => {
      written = true;
    },
  );
  await started.promise;
  expect(written).toBe(false);
  expect(computer.act).toHaveBeenCalledTimes(1);
  const closed = once(stream, "close");
  controller.abort();
  await closed;
  expect(written).toBe(true);
  expect(computer.close).toHaveBeenCalledOnce();
  expect(computer.act.mock.calls[0]![1].aborted).toBe(true);
  pending.resolve({ ok: true });
  await pending.promise;
  expect(computer.act).toHaveBeenCalledTimes(1);
});

it("translates keypad keys and NumLock-off navigation through the real viewer", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  for (const [value, code] of [
    ["1", "Numpad1"],
    ["+", "NumpadAdd"],
    ["9", "Numpad9"],
    [".", "NumpadDecimal"],
    ["Enter", "NumpadEnter"],
    ["ArrowLeft", "Numpad4"],
    ["Clear", "Numpad5"],
    ["Delete", "NumpadDecimal"],
  ] as const) {
    client.event("keydown", value, code, { location: 3 });
    client.event("keyup", value, code, { location: 3 });
  }
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    ...Array.from("1+9.", (text) => ({ action: "type", text, refWidth: 1600, screenIndex: 0 })),
    ...["Return", "Left", "Delete"].map((keys) => ({
      action: "key",
      keys,
      refWidth: 1600,
      screenIndex: 0,
    })),
  ]);
});

it("leaves lock state to the viewer and types its resolved character", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  for (const code of ["CapsLock", "NumLock", "ScrollLock"]) {
    client.event("keydown", code, code);
    client.event("keyup", code, code);
  }
  client.event("keydown", "A", "KeyA");
  client.event("keyup", "A", "KeyA");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    { action: "type", text: "A", refWidth: 1600, screenIndex: 0 },
  ]);
});

it("decodes the real viewer's legacy Greek, Cyrillic and other Unicode keyboard messages", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  const text = "ΩάςЖёяҐїŁشאกカ€😀";
  client.text(text);
  stream.write(request);
  await frame(stream);
  expect(client.wire[0]?.readUInt32BE(4)).toBe(0x07d9);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual(
    Array.from(text).map((character) => ({
      action: "type",
      text: character,
      refWidth: 1600,
      screenIndex: 0,
    })),
  );
  expect(stream.destroyed).toBe(false);
});

it.each(
  (["darwin", "linux", "win32"] as const).flatMap((guest) =>
    ["MacIntel", "Linux x86_64", "Win32"].map((viewerPlatform) => ({ guest, viewerPlatform })),
  ),
)(
  "normalizes production viewer $viewerPlatform modifiers for native $guest shortcuts and layout text",
  async ({ guest, viewerPlatform }) => {
    const host = mockProcessPlatform(guest);
    onTestFinished(() => host.mockRestore());
    const { stream, computer } = fixture();
    await handshake(stream);
    stream.write(request);
    await frame(stream);
    const mac = viewerPlatform === "MacIntel";
    const client = await viewer(stream, viewerPlatform);
    client.event(
      "keydown",
      mac ? "Meta" : "Control",
      mac ? "MetaLeft" : "ControlLeft",
      mac ? { metaKey: true } : { ctrlKey: true },
    );
    client.event("keydown", "a", "KeyA", mac ? { metaKey: true } : { ctrlKey: true });
    client.event("keyup", "a", "KeyA", mac ? { metaKey: true } : { ctrlKey: true });
    client.event("keyup", mac ? "Meta" : "Control", mac ? "MetaLeft" : "ControlLeft");
    client.event("keydown", "Alt", "AltLeft", { altKey: true });
    client.event("keydown", "ArrowLeft", "ArrowLeft", { altKey: true });
    client.event("keyup", "ArrowLeft", "ArrowLeft", { altKey: true });
    client.event("keyup", "Alt", "AltLeft");
    if (mac) {
      client.event("keydown", "Alt", "AltRight", { altKey: true });
      client.event("keydown", "ArrowRight", "ArrowRight", { altKey: true });
      client.event("keyup", "ArrowRight", "ArrowRight", { altKey: true });
      client.event("keyup", "Alt", "AltRight");
      client.event("keydown", "Alt", "AltLeft", { altKey: true });
      client.text("Ω@");
      client.event("keyup", "Alt", "AltLeft");
    }
    stream.write(request);
    await frame(stream);
    expect(client.wire[0]?.readUInt32BE(4)).toBe(mac ? 0xffeb : 0xffe3);
    expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
      { action: "key", keys: `${mac ? "meta" : "ctrl"}+a`, refWidth: 1600, screenIndex: 0 },
      { action: "key", keys: "alt+Left", refWidth: 1600, screenIndex: 0 },
      ...(mac
        ? [
            { action: "key", keys: "alt+Right", refWidth: 1600, screenIndex: 0 },
            { action: "type", text: "Ω", refWidth: 1600, screenIndex: 0 },
            { action: "type", text: "@", refWidth: 1600, screenIndex: 0 },
          ]
        : []),
    ]);
    expect(stream.destroyed).toBe(false);
  },
);

it("handshakes in-process and sends newly captured real PNG pixels only on update demand", async () => {
  const snapshot = vi
    .fn<ComputerDesktopSession["snapshot"]>(async () => image())
    .mockResolvedValueOnce(image())
    .mockResolvedValueOnce(image(RED))
    .mockResolvedValueOnce(image(BLUE));
  const { stream, computer } = fixture(snapshot);
  await handshake(stream);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(stream.readableLength).toBe(0);
  stream.write(request);
  expect(await frame(stream)).toEqual(Buffer.from(RED, "base64"));
  expect(snapshot).toHaveBeenCalledTimes(2);
  stream.write(request);
  expect(await frame(stream)).toEqual(Buffer.from(BLUE, "base64"));
  expect(snapshot).toHaveBeenCalledTimes(3);
  expect(computer.act).not.toHaveBeenCalled();
});

it("coalesces requests behind one native capture and bounds unread frame output", async () => {
  const png = Buffer.from(RED, "base64");
  const text = Buffer.concat([Buffer.from("fixture\0"), Buffer.alloc(70_000, 65)]);
  const chunk = Buffer.alloc(text.length + 12);
  chunk.writeUInt32BE(text.length, 0);
  chunk.write("tEXt", 4);
  text.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const large = image(
    Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]).toString("base64"),
  );
  const captured = createDeferred();
  const pending = createDeferred<Awaited<ReturnType<ComputerDesktopSession["snapshot"]>>>();
  const snapshot = vi
    .fn<ComputerDesktopSession["snapshot"]>(async () => image())
    .mockResolvedValueOnce(image())
    .mockImplementationOnce(async () => {
      captured.resolve();
      return await pending.promise;
    })
    .mockResolvedValue(large);
  const { stream } = fixture(snapshot);
  await handshake(stream);
  stream.write(request);
  await captured.promise;
  stream.write(Buffer.concat(Array.from({ length: 100 }, () => request)));
  const readable = once(stream, "readable");
  pending.resolve(large);
  await readable;
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(stream.readableLength).toBeGreaterThan(64 * 1024);
  await frame(stream);
  await frame(stream);
  expect(snapshot).toHaveBeenCalledTimes(3);
});

it.each(["queued click", "held drag"] as const)(
  "refuses a %s when a same-size capture changes the display mapping",
  async (gesture) => {
    const { stream, computer } = fixture();
    await handshake(stream);
    stream.write(request);
    await frame(stream);
    const started = createDeferred();
    const next = createDeferred<ReturnType<typeof image>>();
    computer.snapshot.mockImplementationOnce(async () => {
      started.resolve();
      return await next.promise;
    });
    const outcome = createDeferred<string>();
    stream.once("error", (error) => outcome.resolve(error.message));
    computer.act.mockImplementationOnce(async () => {
      outcome.resolve("input dispatched");
      return { ok: true };
    });
    stream.write(request);
    await started.promise;
    stream.write(pointer(1, 0, 0));
    if (gesture === "queued click") {
      stream.write(pointer(0, 0, 0));
      next.resolve(image(BLUE));
    } else {
      next.resolve({ ...image(), referenceWidth: 800 });
      await frame(stream);
      stream.write(pointer(0, 1, 1));
    }
    expect(await outcome.promise).toContain("desktop mapping changed");
    expect(computer.act).not.toHaveBeenCalled();
  },
);

async function pointerFixture() {
  const png = createSolidPngBuffer(8, 2, { r: 255, g: 0, b: 0 });
  const snapshot = { ...image(png.toString("base64")), width: 8 };
  const { stream, computer } = fixture(
    vi.fn<ComputerDesktopSession["snapshot"]>(async () => snapshot),
  );
  await handshake(stream, 8);
  return { stream, computer, png, snapshot };
}

it("maps completed clicks, drags, wheel, text and key chords using the last captured frame", async () => {
  const { stream, computer, snapshot } = await pointerFixture();
  stream.write(request);
  await frame(stream);
  const acted = createDeferred();
  computer.act.mockImplementation(async () => {
    if (computer.act.mock.calls.length === 5) {
      acted.resolve();
    }
    return { ok: true };
  });
  stream.write(
    Buffer.concat([
      pointer(1, 0, 0),
      pointer(0, 0, 0),
      pointer(1, 0, 0),
      pointer(1, 5, 1),
      pointer(0, 5, 1),
      pointer(8, 1, 1),
      pointer(0, 1, 1),
      key(true, 0xffe3),
      key(true, 99),
      key(false, 99),
      key(false, 0xffe3),
      key(true, 49),
      key(false, 49),
    ]),
  );
  await acted.promise;
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    {
      action: "left_click",
      x: 0,
      y: 0,
      refWidth: 1600,
      screenIndex: 0,
      displayFrameId: snapshot.displayFrameId,
    },
    {
      action: "left_click_drag",
      fromX: 0,
      fromY: 0,
      x: 5,
      y: 1,
      refWidth: 1600,
      screenIndex: 0,
      displayFrameId: snapshot.displayFrameId,
    },
    {
      action: "scroll",
      x: 1,
      y: 1,
      scrollDirection: "up",
      scrollAmount: 1,
      refWidth: 1600,
      screenIndex: 0,
      displayFrameId: snapshot.displayFrameId,
    },
    { action: "key", keys: "ctrl+c", refWidth: 1600, screenIndex: 0 },
    { action: "type", text: "1", refWidth: 1600, screenIndex: 0 },
  ]);
});

it("types completed Shift punctuation using the browser-resolved character", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const acted = createDeferred();
  computer.act.mockImplementation(async () => {
    if (computer.act.mock.calls.length === 3) {
      acted.resolve();
    }
    return { ok: true };
  });
  stream.write(
    Buffer.concat([
      key(true, 0xffe1),
      ...["@", "!", ":"].flatMap((text) => [
        key(true, text.codePointAt(0)!),
        key(false, text.codePointAt(0)!),
      ]),
      key(false, 0xffe1),
    ]),
  );
  await acted.promise;
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual(
    ["@", "!", ":"].map((text) => ({ action: "type", text, refWidth: 1600, screenIndex: 0 })),
  );
});

it.each([
  ["oversized clipboard", Buffer.from([6, 0, 0, 0, 0, 1, 0, 0]), "clipboard text exceeds"],
  ["oversized encoding list", Buffer.from([2, 0, 1, 1]), "too many encodings"],
  ["out-of-frame request", Buffer.from([3, 0, 0, 1, 0, 0, 0, 2, 0, 2]), "request bounds"],
  ["unmatched key release", key(false, 0xff67), "key release without matching tap"],
  ["invalid Unicode scalar", key(true, 0x0100d800), "unsupported keysym"],
  ["unsupported extension", Buffer.from([251]), "unsupported client message"],
])("closes visibly for %s without dispatching native input", async (_label, bytes, error) => {
  const { stream, computer } = fixture();
  await handshake(stream);
  const failed = once(stream, "error");
  const closed = new Promise<void>((resolve) => {
    stream.once("close", resolve);
  });
  stream.write(bytes);
  expect(String((await failed)[0])).toContain(error);
  await closed;
  expect(computer.act).not.toHaveBeenCalled();
  expect(computer.close).toHaveBeenCalledOnce();
});

it("refuses a focus change while a completed tap waits for an earlier key", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  client.event("keydown", "a", "KeyA");
  client.event("keydown", "b", "KeyB");
  client.event("keyup", "b", "KeyB");
  const next = frame(stream);
  stream.write(Buffer.concat([pointer(1, 0, 0), pointer(0, 0, 0), request]));
  await next;
  expect(computer.act).not.toHaveBeenCalled();
  client.event("keyup", "a", "KeyA");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action.action)).toEqual(["type", "type"]);
});

it("delivers overlapping physical key taps in press order through the viewer", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  client.event("keydown", "a", "KeyA");
  client.event("keydown", "b", "KeyB");
  client.event("keyup", "b", "KeyB");
  stream.write(request);
  await frame(stream);
  expect(computer.act).not.toHaveBeenCalled();
  client.event("keyup", "a", "KeyA");
  client.event("keydown", "c", "KeyC");
  client.event("keydown", "d", "KeyD");
  client.event("keyup", "c", "KeyC");
  client.event("keyup", "d", "KeyD");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual(
    Array.from("abcd", (text) => ({ action: "type", text, refWidth: 1600, screenIndex: 0 })),
  );
  expect(stream.destroyed).toBe(false);
});

it("ignores unsupported named keys and shortcuts without losing Space chords, text or images", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  for (const name of ["ContextMenu", "AudioVolumeMute"]) {
    client.event("keydown", name, name);
    client.event("keyup", name, name);
  }
  expect(client.wire.map((event) => event.readUInt32BE(4))).toEqual([
    0xff67, 0xff67, 0x1008ff12, 0x1008ff12,
  ]);
  client.event("keydown", "Control", "ControlLeft", { ctrlKey: true });
  for (const [keyValue, code] of [
    [".", "Period"],
    ["1", "Digit1"],
  ] as const) {
    client.event("keydown", keyValue, code, { ctrlKey: true });
    client.event("keyup", keyValue, code, { ctrlKey: true });
  }
  for (const location of [0, 3]) {
    client.event("keydown", " ", "Space", { ctrlKey: true, location });
    client.event("keyup", " ", "Space", { ctrlKey: true, location });
  }
  expect(client.wire.slice(-4).map((event) => event.readUInt32BE(4))).toEqual([
    0x20, 0x20, 0xff80, 0xff80,
  ]);
  client.event("keyup", "Control", "ControlLeft");
  client.event("keydown", " ", "Space");
  client.event("keyup", " ", "Space");
  client.text("x");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    { action: "key", keys: "ctrl+Space", refWidth: 1600, screenIndex: 0 },
    { action: "key", keys: "ctrl+Space", refWidth: 1600, screenIndex: 0 },
    { action: "type", text: " ", refWidth: 1600, screenIndex: 0 },
    { action: "type", text: "x", refWidth: 1600, screenIndex: 0 },
  ]);
  expect(stream.destroyed).toBe(false);
});

it("types regular and keypad spaces under Shift and layout modifiers", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  for (const modifier of [0xffe1, 0xfe03, 0xff7e]) {
    stream.write(key(true, modifier));
    for (const space of [0x20, 0xff80]) {
      stream.write(key(true, space));
      stream.write(key(false, space));
    }
    stream.write(key(false, modifier));
  }
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual(
    Array.from({ length: 6 }, () => ({
      action: "type",
      text: " ",
      refWidth: 1600,
      screenIndex: 0,
    })),
  );
});

it("keeps a shortcut intact during passive mouse movement", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  client.event("keydown", "Shift", "ShiftLeft", { shiftKey: true });
  stream.write(pointer(0, 1, 1));
  client.event("keydown", "ArrowLeft", "ArrowLeft", { shiftKey: true });
  client.event("keyup", "ArrowLeft", "ArrowLeft", { shiftKey: true });
  client.event("keyup", "Shift", "ShiftLeft");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    { action: "key", keys: "shift+Left", refWidth: 1600, screenIndex: 0 },
  ]);
});

it("keeps jitter at the press point and never clicks after a drag returns", async () => {
  const { stream, computer, png } = await pointerFixture();
  stream.write(request);
  await frame(stream);
  const next = frame(stream);
  stream.write(
    Buffer.concat([
      pointer(1, 1, 0),
      pointer(0, 2, 0),
      pointer(1, 0, 0),
      pointer(1, 7, 0),
      pointer(1, 0, 0),
      pointer(0, 0, 0),
      pointer(1, 0, 0),
      pointer(1, 7, 0),
      pointer(0, 1, 0),
      pointer(4, 0, 0),
      pointer(0, 1, 0),
      pointer(2, 2, 0),
      pointer(0, 4, 0),
      pointer(4, 0, 0),
      pointer(0, 7, 0),
      pointer(2, 0, 0),
      pointer(2, 7, 0),
      pointer(0, 0, 0),
      pointer(1, 6, 1),
      pointer(0, 6, 1),
      request,
    ]),
  );
  expect(await next).toEqual(png);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    expect.objectContaining({ action: "left_click", x: 1, y: 0 }),
    expect.objectContaining({ action: "right_click", x: 0, y: 0 }),
    expect.objectContaining({ action: "middle_click", x: 2, y: 0 }),
    expect.objectContaining({ action: "left_click", x: 6, y: 1 }),
  ]);
});

it.each([
  [key(true, 0xffe1), pointer(1, 0, 0), pointer(0, 0, 0), key(false, 0xffe1)],
  [key(true, 0xffe3), pointer(1, 0, 0), key(false, 0xffe3), pointer(1, 1, 1), pointer(0, 1, 1)],
  [pointer(1, 0, 0), key(true, 0xffe1), pointer(0, 1, 1), key(false, 0xffe1)],
  [pointer(1, 0, 0), key(true, 0xffe1), key(false, 0xffe1), pointer(0, 1, 1)],
  [pointer(1, 0, 0), pointer(9, 0, 0), pointer(1, 0, 0), pointer(0, 0, 0)],
  [pointer(5, 0, 0), pointer(4, 0, 0), pointer(0, 0, 0)],
  [pointer(4, 0, 0), pointer(1, 0, 0), pointer(0, 0, 0)],
])("keeps clicks and frames after an unsupported gesture (%#)", async (...messages) => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  computer.snapshot.mockResolvedValueOnce(image(BLUE));
  const next = frame(stream);
  stream.write(Buffer.concat([...messages, pointer(1, 1, 0), pointer(0, 1, 0), request]));
  expect(await next).toEqual(Buffer.from(BLUE, "base64"));
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    {
      action: "left_click",
      x: 1,
      y: 0,
      refWidth: 1600,
      screenIndex: 0,
      displayFrameId: image().displayFrameId,
    },
  ]);
});

it("suppresses viewer key repeats until release and accepts the next tap", async () => {
  const { stream, computer } = fixture();
  await handshake(stream);
  stream.write(request);
  await frame(stream);
  const client = await viewer(stream);
  client.event("keydown", "Backspace", "Backspace");
  client.event("keydown", "Backspace", "Backspace", { repeat: true });
  client.event("keyup", "Backspace", "Backspace");
  client.event("keydown", "Backspace", "Backspace");
  client.event("keyup", "Backspace", "Backspace");
  stream.write(request);
  await frame(stream);
  expect(computer.act.mock.calls.map(([action]) => action)).toEqual([
    { action: "key", keys: "Backspace", refWidth: 1600, screenIndex: 0 },
    { action: "key", keys: "Backspace", refWidth: 1600, screenIndex: 0 },
  ]);
});

it("aborts an in-flight capture and closes the native owner once without late pixels", async () => {
  const captured = createDeferred();
  const pending = createDeferred<Awaited<ReturnType<ComputerDesktopSession["snapshot"]>>>();
  const snapshot = vi
    .fn<ComputerDesktopSession["snapshot"]>(async () => image())
    .mockResolvedValueOnce(image())
    .mockImplementationOnce(async () => {
      captured.resolve();
      return await pending.promise;
    });
  const { stream, computer, controller } = fixture(snapshot);
  await handshake(stream);
  stream.write(request);
  await captured.promise;
  const closed = once(stream, "close");
  controller.abort();
  await closed;
  expect(snapshot.mock.calls[1]![0].aborted).toBe(true);
  pending.resolve(image(BLUE));
  await pending.promise;
  stream.destroy();
  expect(computer.close).toHaveBeenCalledOnce();
  expect(stream.readableLength).toBe(0);
});
/* @vitest-environment jsdom */
