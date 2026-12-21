import { Duplex } from "node:stream";
import type {
  ComputerDesktopSession,
  ComputerDesktopSnapshot,
} from "../plugins/computer-desktop.js";
import type { ComputerActParams } from "../plugins/computer-use-contract.js";

type DesktopInput = Extract<
  ComputerActParams,
  {
    action:
      | "left_click"
      | "right_click"
      | "middle_click"
      | "double_click"
      | "triple_click"
      | "mouse_move"
      | "left_click_drag"
      | "scroll"
      | "type"
      | "key";
  }
>;

const VERSION = Buffer.from("RFB 003.008\n");
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_IMAGE_BYTES = 0x3fffff;
const TIGHT = 7;
const TIGHT_PNG = -260;
const MODIFIERS = new Map([
  [0xffe1, "shift"],
  [0xffe2, "shift"],
  [0xffe3, "ctrl"],
  [0xffe4, "ctrl"],
  [0xffe7, "meta"],
  [0xffe8, "meta"],
  [0xffe9, "alt"],
  [0xffea, "alt"],
  [0xffeb, "meta"],
  [0xffec, "meta"],
]);
const KEYS = new Map([
  [0xff08, "Backspace"],
  [0xff09, "Tab"],
  [0xff0d, "Return"],
  [0xff1b, "Escape"],
  [0xff50, "Home"],
  [0xff51, "Left"],
  [0xff52, "Up"],
  [0xff53, "Right"],
  [0xff54, "Down"],
  [0xff55, "PageUp"],
  [0xff56, "PageDown"],
  [0xff57, "End"],
  [0xff63, "Insert"],
  [0xffff, "Delete"],
]);
for (let index = 0; index < 12; index++) {
  KEYS.set(0xffbe + index, `F${index + 1}`);
}

function protocolError(message: string): Error {
  return new Error(`DESKTOP_COMPUTER_RFB: ${message}`);
}

function compactLength(length: number): Buffer {
  if (length < 128) {
    return Buffer.from([length]);
  }
  if (length < 16384) {
    return Buffer.from([(length & 127) | 128, length >> 7]);
  }
  return Buffer.from([(length & 127) | 128, ((length >> 7) & 127) | 128, length >> 14]);
}

type Frame = {
  width: number;
  height: number;
  referenceWidth: number;
  id: string;
  format: "png" | "jpeg";
  bytes: Buffer;
};

/** RFB framing inside an already admitted paired carrier; never a listening VNC server. */
export function createDesktopComputerRfbStream(options: {
  computer: ComputerDesktopSession;
  signal: AbortSignal;
}): Duplex {
  return new ComputerRfbStream(options.computer, options.signal);
}

class ComputerRfbStream extends Duplex {
  private input = Buffer.alloc(0);
  private phase: "version" | "security" | "client-init" | "initializing" | "messages" = "version";
  private encodings = new Set<number>();
  private width = 0;
  private height = 0;
  private frame: Frame | undefined;
  private requested = false;
  private blocked = false;
  private busy = false;
  private actions: DesktopInput[] = [];
  private keys = new Set<number>();
  private key: { symbol: number; modifiers: string[] } | undefined;
  private pointer: { button: number; x: number; y: number } | undefined;
  private buttons = 0;
  private readonly controller = new AbortController();
  private readonly abort = () => this.destroy();

  constructor(
    private readonly computer: ComputerDesktopSession,
    private readonly signal: AbortSignal,
  ) {
    super({ readableHighWaterMark: 64 * 1024, writableHighWaterMark: MAX_INPUT_BYTES });
    signal.addEventListener("abort", this.abort, { once: true });
    this.push(VERSION);
    if (signal.aborted) {
      queueMicrotask(this.abort);
    }
  }

  override _read(): void {
    this.blocked = false;
    this.pump();
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      if (this.input.length + chunk.length > MAX_INPUT_BYTES) {
        throw protocolError("client buffer exceeded");
      }
      this.input = Buffer.concat([this.input, chunk]);
      this.parse();
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : protocolError("invalid client message"));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.destroy();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.signal.removeEventListener("abort", this.abort);
    this.controller.abort();
    this.input = Buffer.alloc(0);
    this.actions = [];
    this.frame = undefined;
    this.keys.clear();
    this.key = undefined;
    this.pointer = undefined;
    void this.computer.close(error ? "error" : "closed").then(
      () => callback(error),
      (failure: unknown) =>
        callback(error ?? (failure instanceof Error ? failure : protocolError("cleanup failed"))),
    );
  }

  private send(bytes: Buffer): void {
    if (!this.destroyed && !this.push(bytes)) {
      this.blocked = true;
    }
  }

  private parse(): void {
    while (!this.destroyed) {
      let size: number;
      if (this.phase === "version") {
        if (this.input.length < 12) {
          return;
        }
        if (!this.input.subarray(0, 12).equals(VERSION)) {
          throw protocolError("RFB 3.8 required");
        }
        size = 12;
        this.phase = "security";
        // Authentication belongs to the paired carrier, not another OS/VNC login.
        this.send(Buffer.from([1, 1]));
      } else if (this.phase === "security") {
        if (this.input.length < 1) {
          return;
        }
        if (this.input[0] !== 1) {
          throw protocolError("unsupported security selection");
        }
        size = 1;
        this.phase = "client-init";
        this.send(Buffer.alloc(4));
      } else if (this.phase === "client-init") {
        if (this.input.length < 1) {
          return;
        }
        size = 1;
        this.phase = "initializing";
      } else if (this.phase === "initializing") {
        this.pump();
        return;
      } else {
        size = this.messageSize();
        if (!size || this.input.length < size) {
          return;
        }
        this.message(this.input.subarray(0, size));
      }
      this.input = this.input.subarray(size);
    }
  }

  private messageSize(): number {
    switch (this.input[0]) {
      case undefined:
        return 0;
      case 0:
        return 20;
      case 2: {
        if (this.input.length < 4) {
          return 0;
        }
        const count = this.input.readUInt16BE(2);
        if (count > 256) {
          throw protocolError("too many encodings");
        }
        return 4 + count * 4;
      }
      case 3:
        return 10;
      case 4:
        return 8;
      case 5:
        return 6;
      case 6: {
        if (this.input.length < 8) {
          return 0;
        }
        const count = this.input.readUInt32BE(4);
        if (count > MAX_TEXT_BYTES) {
          throw protocolError("clipboard text exceeds limit or extension unsupported");
        }
        return 8 + count;
      }
      default:
        throw protocolError(`unsupported client message ${this.input[0]}`);
    }
  }

  private message(message: Buffer): void {
    switch (message[0]) {
      case 0:
        if (
          message[4] !== 32 ||
          message[5] !== 24 ||
          message[7] !== 1 ||
          message.readUInt16BE(8) !== 255 ||
          message.readUInt16BE(10) !== 255 ||
          message.readUInt16BE(12) !== 255
        ) {
          throw protocolError("32-bit true-color pixel format required");
        }
        break;
      case 2:
        this.encodings.clear();
        for (let offset = 4; offset < message.length; offset += 4) {
          this.encodings.add(message.readInt32BE(offset));
        }
        break;
      case 3:
        if (
          message[1]! > 1 ||
          message.readUInt16BE(2) + message.readUInt16BE(6) > this.width ||
          message.readUInt16BE(4) + message.readUInt16BE(8) > this.height ||
          !message.readUInt16BE(6) ||
          !message.readUInt16BE(8)
        ) {
          throw protocolError("invalid framebuffer request bounds");
        }
        this.requested = true;
        break;
      case 4:
        if (message[1]! > 1) {
          throw protocolError("invalid key event");
        }
        this.keyEvent(message[1] === 1, message.readUInt32BE(4));
        break;
      case 5:
        this.pointerEvent(message[1]!, message.readUInt16BE(2), message.readUInt16BE(4));
        break;
      case 6:
        // RFB ClientCutText is Latin-1. This provider types text; it never reads a clipboard.
        if (message.length > 8) {
          this.enqueue({ action: "type", text: message.subarray(8).toString("latin1") });
        }
        break;
      default:
        throw protocolError(`unsupported client message ${message[0]}`);
    }
    this.pump();
  }

  private enqueue(action: DesktopInput): void {
    if (!this.frame) {
      throw protocolError("input requires a delivered desktop image");
    }
    if (action.action === "mouse_move" && this.actions.at(-1)?.action === "mouse_move") {
      this.actions.pop();
    }
    if (this.actions.length >= 32) {
      throw protocolError("input queue exceeded");
    }
    this.actions.push(action);
  }

  private keyEvent(down: boolean, symbol: number): void {
    if (MODIFIERS.has(symbol)) {
      if (down) {
        this.keys.add(symbol);
      } else {
        this.keys.delete(symbol);
      }
      return;
    }
    if (down) {
      if (this.key) {
        throw protocolError("held or simultaneous keys unsupported; use completed key taps");
      }
      this.key = {
        symbol,
        modifiers: [...new Set([...this.keys].map((key) => MODIFIERS.get(key)!))],
      };
      return;
    }
    if (!this.key || this.key.symbol !== symbol) {
      throw protocolError("key release without matching tap");
    }
    const modifiers = this.key.modifiers;
    this.key = undefined;
    const named = KEYS.get(symbol);
    if (!named && symbol > 255 && symbol < 0x01000000) {
      throw protocolError("unsupported legacy keysym");
    }
    const codepoint = symbol >= 0x01000000 ? symbol - 0x01000000 : symbol;
    if (
      !named &&
      (codepoint < 32 || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff))
    ) {
      throw protocolError("unsupported keysym");
    }
    const text = named ? undefined : String.fromCodePoint(codepoint);
    // noVNC already resolves Shift and the browser's layout into the printable keysym.
    if (!named && modifiers.every((modifier) => modifier === "shift")) {
      this.enqueue({ action: "type", text });
    } else {
      if (!named && !/^[a-z]$/i.test(text!)) {
        throw protocolError("layout-dependent key chord unsupported");
      }
      this.enqueue({ action: "key", keys: [...modifiers, named ?? text!].join("+") });
    }
  }

  private pointerEvent(buttons: number, x: number, y: number): void {
    if (!this.frame || x >= this.width || y >= this.height) {
      throw protocolError("pointer outside delivered desktop");
    }
    if (buttons & 128 || this.keys.size) {
      throw protocolError("extra buttons or modifier-held pointer input unsupported");
    }
    const pressed = buttons & 7;
    if (buttons & 120 && (pressed || this.pointer)) {
      throw protocolError("wheel during held pointer gesture unsupported");
    }
    if (pressed && pressed !== 1 && pressed !== 2 && pressed !== 4) {
      throw protocolError("simultaneous buttons unsupported");
    }
    for (const [mask, direction] of [
      [8, "up"],
      [16, "down"],
      [32, "left"],
      [64, "right"],
    ] as const) {
      if (buttons & mask && !(this.buttons & mask)) {
        this.enqueue({ action: "scroll", x, y, scrollDirection: direction, scrollAmount: 1 });
      }
    }
    if (pressed && this.pointer && pressed !== this.pointer.button) {
      throw protocolError("button changed during gesture");
    }
    if (pressed && !this.pointer) {
      this.pointer = { button: pressed, x, y };
    } else if (!pressed && this.pointer) {
      const start = this.pointer;
      this.pointer = undefined;
      if (start.x !== x || start.y !== y) {
        if (start.button !== 1) {
          throw protocolError("only completed left-button drags supported");
        }
        this.enqueue({ action: "left_click_drag", fromX: start.x, fromY: start.y, x, y });
      } else {
        this.enqueue({
          action:
            start.button === 1 ? "left_click" : start.button === 2 ? "middle_click" : "right_click",
          x,
          y,
        });
      }
    } else if (!pressed && buttons === 0 && this.buttons === 0) {
      this.enqueue({ action: "mouse_move", x, y });
    }
    this.buttons = buttons;
  }

  private async capture(): Promise<Frame> {
    const image: ComputerDesktopSnapshot = await this.computer.snapshot(this.controller.signal);
    if (
      !Number.isSafeInteger(image.referenceWidth) ||
      image.referenceWidth < 1 ||
      !Number.isInteger(image.width) ||
      !Number.isInteger(image.height) ||
      !image.width ||
      !image.height ||
      image.width < 1 ||
      image.height < 1 ||
      image.width > 65535 ||
      image.height > 65535 ||
      image.width * image.height > 40_000_000 ||
      !image.displayFrameId ||
      image.base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(image.base64)
    ) {
      throw protocolError("invalid or oversized native image");
    }
    const bytes = Buffer.from(image.base64, "base64");
    if (
      !bytes.length ||
      bytes.length > MAX_IMAGE_BYTES ||
      (image.format !== "png" && image.format !== "jpeg")
    ) {
      throw protocolError("unsupported native image");
    }
    return {
      width: image.width,
      height: image.height,
      referenceWidth: image.referenceWidth,
      id: image.displayFrameId,
      format: image.format,
      bytes,
    };
  }

  private pump(): void {
    if (this.busy || this.destroyed) {
      return;
    }
    this.busy = true;
    void this.work()
      .catch((error: unknown) =>
        this.destroy(error instanceof Error ? error : protocolError("native operation failed")),
      )
      .finally(() => {
        this.busy = false;
        if (
          this.phase === "initializing" ||
          this.actions.length ||
          (this.phase === "messages" && this.requested && !this.blocked)
        ) {
          this.pump();
        }
      });
  }

  private async work(): Promise<void> {
    if (this.phase === "initializing") {
      const image = await this.capture();
      if (this.destroyed) {
        return;
      }
      this.width = image.width;
      this.height = image.height;
      const name = Buffer.from("OpenClaw paired desktop");
      const init = Buffer.alloc(24);
      init.writeUInt16BE(this.width, 0);
      init.writeUInt16BE(this.height, 2);
      Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4);
      init.writeUInt32BE(name.length, 20);
      this.send(Buffer.concat([init, name]));
      this.phase = "messages";
      this.parse();
    }
    while (!this.destroyed) {
      const action = this.actions.shift();
      if (action) {
        const frame = this.frame!;
        const pointer = "x" in action;
        const result = await this.computer.act(
          {
            ...action,
            refWidth: frame.referenceWidth,
            screenIndex: 0,
            ...(pointer ? { displayFrameId: frame.id } : {}),
          },
          this.controller.signal,
        );
        if (!result.ok) {
          throw protocolError("native input refused");
        }
      } else if (this.phase === "messages" && this.requested && !this.blocked) {
        this.requested = false;
        const image = await this.capture();
        if (this.destroyed) {
          return;
        }
        if (image.width !== this.width || image.height !== this.height) {
          throw protocolError("desktop size changed; reopen the viewer");
        }
        const encoding =
          image.format === "png" ? TIGHT_PNG : this.encodings.has(TIGHT) ? TIGHT : TIGHT_PNG;
        if (!this.encodings.has(encoding)) {
          throw protocolError("client lacks the native image encoding");
        }
        const header = Buffer.alloc(17);
        header.writeUInt16BE(1, 2);
        header.writeUInt16BE(this.width, 8);
        header.writeUInt16BE(this.height, 10);
        header.writeInt32BE(encoding, 12);
        header[16] = image.format === "png" ? 0xa0 : 0x90;
        this.frame = image;
        this.send(Buffer.concat([header, compactLength(image.bytes.length), image.bytes]));
      } else {
        return;
      }
    }
  }
}
