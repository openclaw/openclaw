import { describe, expect, it, vi } from "vitest";
import {
  createOsc5522ClipboardController,
  sanitizeBracketedPasteText,
} from "./tui-clipboard-osc5522.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const b64 = (value: string | Buffer) =>
  (typeof value === "string" ? Buffer.from(value, "utf8") : value).toString("base64");

function extractReadRequestId(sequence: string): string | undefined {
  const match = /:id=([^:;]+)/u.exec(sequence);
  return match?.[1];
}

describe("createOsc5522ClipboardController", () => {
  it("probes mode 5522 support, enables paste events on DECRPM Ps=2, and disables on dispose", () => {
    const writes: string[] = [];
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage: vi.fn(),
      onPasteText: vi.fn(),
    });

    controller.probeSupport();
    expect(writes).toEqual(["\u001b[?5522$p"]);

    expect(controller.handleInput("\u001b[?5522;2$y")).toEqual({ consume: true });
    expect(controller.isSupported()).toBe(true);
    expect(writes).toEqual(["\u001b[?5522$p", "\u001b[?5522h"]);

    controller.dispose();
    expect(writes).toEqual(["\u001b[?5522$p", "\u001b[?5522h", "\u001b[?5522l"]);
  });

  it("handles unsolicited paste events carrying an image MIME type across chunks", async () => {
    const writes: string[] = [];
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage,
      onPasteText,
    });

    const pw = b64("one-time-secret");
    expect(controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`)).toEqual({
      consume: true,
    });
    expect(
      controller.handleInput(
        `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pw};${b64("text/plain image/png")}\u001b\\`,
      ),
    ).toEqual({ consume: true });
    expect(controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`)).toEqual({
      consume: true,
    });

    expect(writes).toHaveLength(1);
    const req = writes[0] ?? "";
    expect(req).toContain(`pw=${pw}`);
    expect(req).toContain(`name=${b64("Paste event")}`);
    expect(req).toContain(`;${b64("image/png")}\u001b\\`);

    const reqId = extractReadRequestId(req);
    expect(reqId).toBeTruthy();

    const half = Math.floor(TINY_PNG.byteLength / 2);
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${reqId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${reqId}:mime=${b64("image/png")};${b64(TINY_PNG.subarray(0, half))}\u001b\\`,
    );
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${reqId}:mime=${b64("image/png")};${b64(TINY_PNG.subarray(half))}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${reqId}\u001b\\`);

    await Promise.resolve();
    expect(onPasteText).not.toHaveBeenCalled();
    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onPasteImage).toHaveBeenCalledWith({
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
  });

  it("handles unsolicited text-only paste events by forwarding decoded text", async () => {
    const writes: string[] = [];
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage,
      onPasteText,
    });

    const pw = b64("text-secret");
    controller.handleInput(`\u001b]5522;type=read:status=OK:loc=primary:pw=${pw}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")};${b64("text/html text/plain;charset=utf-8")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE\u001b\\`);

    expect(writes).toHaveLength(1);
    const req = writes[0] ?? "";
    expect(req).toContain("loc=primary");
    expect(req).toContain(`;${b64("text/plain;charset=utf-8")}\u001b\\`);
    const reqId = extractReadRequestId(req);

    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${reqId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${reqId}:mime=${b64("text/plain;charset=utf-8")};${b64("hello rex")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${reqId}\u001b\\`);

    await Promise.resolve();
    expect(onPasteImage).not.toHaveBeenCalled();
    expect(onPasteText).toHaveBeenCalledWith("hello rex");
  });

  it("reads clipboard images actively via OSC 5522 and enforces byte limits and errors", async () => {
    const writes: string[] = [];
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage: vi.fn(),
      onPasteText: vi.fn(),
      maxBytes: 1024,
    });

    const readPromise = controller.readClipboardImage({ okTimeoutMs: 500, dataTimeoutMs: 500 });
    expect(writes).toHaveLength(1);
    const listId = extractReadRequestId(writes[0] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${listId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${listId}:mime=${b64(".")};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${listId}\u001b\\`);

    await Promise.resolve();
    expect(writes).toHaveLength(2);
    const imgId = extractReadRequestId(writes[1] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${imgId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${imgId}:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${imgId}\u001b\\`);

    await expect(readPromise).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });

    const deniedPromise = controller.readClipboardImage({ okTimeoutMs: 500, dataTimeoutMs: 500 });
    const deniedId = extractReadRequestId(writes[2] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=EPERM:id=${deniedId}\u001b\\`);
    await expect(deniedPromise).resolves.toEqual({ ok: false, reason: "denied" });

    controller.dispose();
  });

  it("captures the originating paste target before awaiting async unsolicited image and text reads", async () => {
    const writes: string[] = [];
    let currentTarget = { id: "session-a" };
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      capturePasteTarget: () => currentTarget,
      onPasteImage,
      onPasteText,
    });

    const pwImg = b64("img-secret");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pwImg}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pwImg};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pwImg}\u001b\\`);

    currentTarget = { id: "session-b" };
    const imgReqId = extractReadRequestId(writes[0] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${imgReqId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${imgReqId}:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${imgReqId}\u001b\\`);
    await Promise.resolve();

    expect(onPasteImage).toHaveBeenCalledWith({
      bytes: TINY_PNG,
      mimeType: "image/png",
      target: { id: "session-a" },
    });

    const pwText = b64("txt-secret");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pwText}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pwText};${b64("text/plain")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pwText}\u001b\\`);

    currentTarget = { id: "session-c" };
    const textReqId = extractReadRequestId(writes[1] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${textReqId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${textReqId}:mime=${b64("text/plain")};${b64("overlay query")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${textReqId}\u001b\\`);
    await Promise.resolve();

    expect(onPasteText).toHaveBeenCalledWith("overlay query", { id: "session-b" });
    controller.dispose();
  });

  it("ignores stale timed-out read ids instead of treating them as unsolicited pastes", async () => {
    vi.useFakeTimers();
    try {
      const writes: string[] = [];
      const onPasteImage = vi.fn();
      const onPasteText = vi.fn();
      const controller = createOsc5522ClipboardController({
        write: (data) => writes.push(data),
        onPasteImage,
        onPasteText,
      });

      const timedOutRead = controller.readClipboardImage({ okTimeoutMs: 50, dataTimeoutMs: 50 });
      const staleId = extractReadRequestId(writes[0] ?? "");
      expect(staleId).toBeTruthy();

      await vi.advanceTimersByTimeAsync(60);
      await expect(timedOutRead).resolves.toEqual({ ok: false, reason: "timeout" });

      expect(
        controller.handleInput(`\u001b]5522;type=read:status=OK:id=${staleId}\u001b\\`),
      ).toEqual({ consume: true });
      expect(
        controller.handleInput(
          `\u001b]5522;type=read:status=DATA:id=${staleId}:mime=${b64(".")};${b64("image/png")}\u001b\\`,
        ),
      ).toEqual({ consume: true });
      expect(
        controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${staleId}\u001b\\`),
      ).toEqual({ consume: true });

      await Promise.resolve();
      expect(writes).toHaveLength(1);
      expect(onPasteImage).not.toHaveBeenCalled();
      expect(onPasteText).not.toHaveBeenCalled();
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps concurrent active reads isolated from unsolicited pastes omitting pw on DATA/DONE", async () => {
    const writes: string[] = [];
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage,
      onPasteText,
    });

    const activePromise = controller.readClipboardImage({ okTimeoutMs: 500, dataTimeoutMs: 500 });
    const listId = extractReadRequestId(writes[0] ?? "");
    expect(listId).toBeTruthy();

    const pw = b64("concurrent-pw");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")};${b64("text/plain")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE\u001b\\`);

    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${listId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${listId}:mime=${b64(".")};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${listId}\u001b\\`);

    await Promise.resolve();
    expect(writes).toHaveLength(2);
    const imgId = extractReadRequestId(writes[1] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${imgId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${imgId}:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${imgId}\u001b\\`);

    await expect(activePromise).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
    expect(onPasteText).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("clears unsolicited paste state on error status and rejects oversized base64 payloads before decoding", async () => {
    const writes: string[] = [];
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage,
      onPasteText,
      maxBytes: 16,
    });

    const pw = b64("err-pw");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pw}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=EPERM:pw=${pw}\u001b\\`);
    controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pw}\u001b\\`);
    await Promise.resolve();
    expect(writes).toHaveLength(0);

    const readPromise = controller.readClipboardImage({ okTimeoutMs: 500, dataTimeoutMs: 500 });
    const listId = extractReadRequestId(writes[0] ?? "");
    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${listId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${listId}:mime=${b64(".")};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${listId}\u001b\\`);

    await Promise.resolve();
    const imgId = extractReadRequestId(writes[1] ?? "");
    const fromSpy = vi.spyOn(Buffer, "from");
    try {
      const oversizedPayload = "A".repeat(64);
      controller.handleInput(`\u001b]5522;type=read:status=OK:id=${imgId}\u001b\\`);
      controller.handleInput(
        `\u001b]5522;type=read:status=DATA:id=${imgId}:mime=${b64("image/png")};${oversizedPayload}\u001b\\`,
      );
      expect(
        fromSpy.mock.calls.some((call) => {
          const args: readonly unknown[] = call;
          return args[0] === oversizedPayload && args[1] === "base64";
        }),
      ).toBe(false);
      controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${imgId}\u001b\\`);
      await expect(readPromise).resolves.toEqual({ ok: false, reason: "too-large" });
    } finally {
      fromSpy.mockRestore();
      controller.dispose();
    }
  });

  it("strips bracketed paste delimiters from OSC 5522 pasted text", () => {
    expect(sanitizeBracketedPasteText("hello\u001b[201~/exit\r\u001b[200~world")).toBe(
      "hello/exit\rworld",
    );
    expect(sanitizeBracketedPasteText("\u001b[200~\u001b[201~")).toBe("");
  });

  it("queues unsolicited paste events arriving while another OSC read is active and drains them in order", async () => {
    const writes: string[] = [];
    const onPasteImage = vi.fn();
    const onPasteText = vi.fn();
    const controller = createOsc5522ClipboardController({
      write: (data) => writes.push(data),
      onPasteImage,
      onPasteText,
    });

    const pwImg = b64("img-first-pw");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pwImg}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pwImg};${b64("image/png")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pwImg}\u001b\\`);

    expect(writes).toHaveLength(1);
    const imgId = extractReadRequestId(writes[0] ?? "");

    const pwCaption = b64("caption-second-pw");
    controller.handleInput(`\u001b]5522;type=read:status=OK:pw=${pwCaption}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:mime=${b64(".")}:pw=${pwCaption};${b64("text/plain")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:pw=${pwCaption}\u001b\\`);

    expect(writes).toHaveLength(1);

    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${imgId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${imgId}:mime=${b64("image/png")};${b64(TINY_PNG)}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${imgId}\u001b\\`);

    await Promise.resolve();
    await Promise.resolve();

    expect(onPasteImage).toHaveBeenCalledWith({ bytes: TINY_PNG, mimeType: "image/png" });
    expect(writes).toHaveLength(2);
    const captionReq = writes[1] ?? "";
    expect(captionReq).toContain(`pw=${pwCaption}`);
    const captionId = extractReadRequestId(captionReq);

    controller.handleInput(`\u001b]5522;type=read:status=OK:id=${captionId}\u001b\\`);
    controller.handleInput(
      `\u001b]5522;type=read:status=DATA:id=${captionId}:mime=${b64("text/plain")};${b64("caption text")}\u001b\\`,
    );
    controller.handleInput(`\u001b]5522;type=read:status=DONE:id=${captionId}\u001b\\`);

    await Promise.resolve();
    expect(onPasteText).toHaveBeenCalledWith("caption text");
    controller.dispose();
  });
});
