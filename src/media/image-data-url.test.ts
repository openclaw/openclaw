import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { describe, expect, it, vi } from "vitest";
import { decodeDataUrl } from "./image-data-url.js";

describe("decodeDataUrl", () => {
  it("preserves line-wrapped base64, MIME parameters and normalizes MIME casing", () => {
    const result = decodeDataUrl(" DATA:IMAGE/PNG;charset=utf-8;BASE64,\r\nSGVs\r\nbG8=\n ", {
      maxBytes: 5,
    });
    expect(result.mimeType).toBe("image/png");
    expect(result.buffer.toString()).toBe("Hello");
    expect(
      decodeDataUrl("data:image/png;base64,SGVsbA=\r\n=", { maxBytes: 4 }).buffer.toString(),
    ).toBe("Hell");
    expect(() => decodeDataUrl("data:image/png;base64,\r\n=", { maxBytes: 0 })).toThrow(
      "Invalid data URL: empty payload.",
    );
  });

  it("rejects whitespace inside a base64 block", () => {
    expect(() => decodeDataUrl("data:image/png;base64,SGVs bG8=")).toThrow(
      "Invalid data URL (expected base64 data: URL).",
    );
  });

  it.each([
    [0, false],
    [1, false],
    [0, true],
    [1, true],
  ])("checks a canonical-size payload with %i extra bytes (wrapped=%s)", (extraBytes, wrapped) => {
    const bytes = MAX_IMAGE_BYTES + extraBytes;
    const raw = Buffer.alloc(bytes).toString("base64");
    const input = `data:image/png;base64,${wrapped ? raw.replace(/.{76}/g, "$&\r\n") : raw}`;
    if (extraBytes) {
      expect(() => decodeDataUrl(input, { maxBytes: MAX_IMAGE_BYTES })).toThrow(
        "Invalid data URL: payload exceeds size limit (",
      );
    } else {
      expect(decodeDataUrl(input, { maxBytes: MAX_IMAGE_BYTES }).buffer.byteLength).toBe(bytes);
    }
  });

  it.each([
    { dataUrl: "data:text/plain;charset=utf-8;base64,SGVsbG8=", error: /Unsupported data URL/i },
    { dataUrl: `data:image/png;name=a.png;base64,${"A".repeat(16)}`, maxBytes: 4, error: /size/i },
    { dataUrl: `data:image/png;base64,${"AAAA\r\n".repeat(4)}`, maxBytes: 4, error: /size/i },
    { dataUrl: "data:image/png;charset=utf-8;base64=1,SGVsbG8=", error: /expected base64/i },
  ])("rejects invalid data URLs before decoding: $error", ({ dataUrl, maxBytes, error }) => {
    using bufferFromSpy = vi.spyOn(Buffer, "from");
    using bufferWriteSpy = vi.spyOn(Buffer.prototype, "write");

    expect(() => decodeDataUrl(dataUrl, { maxBytes })).toThrow(error);
    expect(bufferFromSpy).not.toHaveBeenCalledWith(expect.any(String), "base64");
    expect(bufferWriteSpy).not.toHaveBeenCalled();
  });
});
