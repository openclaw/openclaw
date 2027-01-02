import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPendingImageAttachmentFromBytes,
  detectImageMimeFromMagicBytes,
  formatPendingImagesBar,
  loadPendingImageFromFile,
  parsePastedImageFilePaths,
  readBoundedRegularFile,
  resolveExistingPastedImagePaths,
  selectPreferredImageMimeType,
  toTuiChatAttachment,
  toTuiImageSource,
} from "./tui-image-attachments.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("tui-image-attachments", () => {
  it("detects PNG bytes and creates a validated pending attachment", () => {
    expect(detectImageMimeFromMagicBytes(TINY_PNG)).toBe("image/png");
    const created = createPendingImageAttachmentFromBytes({
      bytes: TINY_PNG,
      mimeType: "image/png",
      origin: "paste",
      index: 2,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.attachment).toMatchObject({
      type: "image",
      mimeType: "image/png",
      fileName: "pasted-image-2.png",
      origin: "paste",
      sizeBytes: TINY_PNG.byteLength,
      width: 1,
      height: 1,
      content: TINY_PNG.toString("base64"),
    });
    expect(toTuiChatAttachment(created.attachment)).toEqual({
      type: "image",
      mimeType: "image/png",
      fileName: "pasted-image-2.png",
      content: TINY_PNG.toString("base64"),
      origin: "paste",
      sizeBytes: TINY_PNG.byteLength,
      width: 1,
      height: 1,
    });
    expect(toTuiImageSource(created.attachment)).toEqual({
      source: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
    });
    expect(formatPendingImagesBar([created.attachment])).toContain(
      "[Image #1: pasted-image-2.png · 1x1 ·",
    );
  });

  it("rejects empty, non-image, and oversized buffers", () => {
    expect(
      createPendingImageAttachmentFromBytes({ bytes: Buffer.alloc(0), origin: "paste" }),
    ).toMatchObject({ ok: false });
    expect(
      createPendingImageAttachmentFromBytes({
        bytes: Buffer.from("not an image"),
        mimeType: "image/png",
        origin: "paste",
      }),
    ).toMatchObject({ ok: false });
    expect(
      createPendingImageAttachmentFromBytes({
        bytes: TINY_PNG,
        origin: "paste",
        maxBytes: 10,
      }),
    ).toMatchObject({ ok: false });
  });

  it("selects preferred image MIME types in priority order", () => {
    expect(selectPreferredImageMimeType(["text/plain", "image/jpeg", "image/png"])).toBe(
      "image/png",
    );
    expect(selectPreferredImageMimeType(["text/html", "image/jpg"])).toBe("image/jpg");
    expect(selectPreferredImageMimeType(["text/plain", "text/html"])).toBeUndefined();
  });

  it("parses single, quoted, escaped, file://, home, and multi-file pasted image paths", () => {
    expect(parsePastedImageFilePaths("/tmp/shot.png")).toEqual(["/tmp/shot.png"]);
    expect(parsePastedImageFilePaths("'/tmp/Screen Shot 1.png'")).toEqual([
      "/tmp/Screen Shot 1.png",
    ]);
    expect(parsePastedImageFilePaths('"/tmp/Screen Shot 2.jpg"')).toEqual([
      "/tmp/Screen Shot 2.jpg",
    ]);
    expect(parsePastedImageFilePaths("/tmp/My\\ Photo.webp", { platform: "linux" })).toEqual([
      "/tmp/My Photo.webp",
    ]);
    expect(parsePastedImageFilePaths("file:///tmp/My%20Shot.png")).toEqual(["/tmp/My Shot.png"]);
    expect(
      parsePastedImageFilePaths("~/Desktop/diagram.gif", {
        homeDir: "/home/tester",
        platform: "linux",
      }),
    ).toEqual(["/home/tester/Desktop/diagram.gif"]);
    expect(parsePastedImageFilePaths("/tmp/one.png\n/tmp/two.jpeg")).toEqual([
      "/tmp/one.png",
      "/tmp/two.jpeg",
    ]);
    expect(parsePastedImageFilePaths("'/tmp/one shot.png' '/tmp/two shot.webp'")).toEqual([
      "/tmp/one shot.png",
      "/tmp/two shot.webp",
    ]);
  });

  it("does not intercept normal prose, URLs, or non-image paths", () => {
    expect(parsePastedImageFilePaths("https://example.com/photo.png")).toBeNull();
    expect(parsePastedImageFilePaths("look at /tmp/shot.png please")).toBeNull();
    expect(parsePastedImageFilePaths("/tmp/notes.txt")).toBeNull();
    expect(parsePastedImageFilePaths("/tmp/shot.png /tmp/notes.txt")).toBeNull();
    expect(parsePastedImageFilePaths("screenshot.png")).toBeNull();
  });

  it("stops scanning a pasted draft at the first word that cannot be an image path", () => {
    const draft = Array.from({ length: 500 }, (_, index) => `line ${index} of a draft`).join("\n");
    const patternChecks = vi.spyOn(RegExp.prototype, "test");
    expect(parsePastedImageFilePaths(draft)).toBeNull();
    const checks = patternChecks.mock.calls.length;
    patternChecks.mockRestore();

    expect(checks).toBeLessThan(20);
  });

  it("accepts unquoted paths with spaces and apostrophes on their own lines", () => {
    expect(
      parsePastedImageFilePaths("/tmp/My Shot.png\r\n\r\n/tmp/it's here.jpg", {
        platform: "linux",
      }),
    ).toEqual(["/tmp/My Shot.png", "/tmp/it's here.jpg"]);
    expect(parsePastedImageFilePaths("/tmp/My Shot.png\nplain text")).toBeNull();
  });

  it("resolves existing pasted image files and loads them from disk", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-img-"));
    tempDirs.push(dir);
    const fileName = "Screenshot 2026-12-31 at 9.51.03\u202fPM.png";
    const pngPath = path.join(dir, fileName);
    await writeFile(pngPath, TINY_PNG);

    expect(resolveExistingPastedImagePaths(`'${pngPath}'`)).toEqual([pngPath]);
    const shellPath = pngPath.split(path.sep).join("/");
    const escapedPath = shellPath.replaceAll(" ", "\\ ");
    expect(resolveExistingPastedImagePaths(escapedPath, { platform: "darwin" })).toEqual([
      shellPath,
    ]);
    expect(resolveExistingPastedImagePaths(`'${path.join(dir, "missing.png")}'`)).toBeNull();

    const loaded = await loadPendingImageFromFile(pngPath);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.attachment.fileName).toBe(fileName);
      expect(loaded.attachment.origin).toBe("file");
      expect(loaded.attachment.width).toBe(1);
      expect(loaded.attachment.height).toBe(1);
    }

    const tooLarge = await loadPendingImageFromFile(pngPath, {
      maxBytes: TINY_PNG.byteLength - 1,
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.error).toContain("exceeds");
    }

    const dirResult = await readBoundedRegularFile(dir, 1024);
    expect(dirResult).toMatchObject({ ok: false, reason: "not-regular-file" });

    const exactResult = await readBoundedRegularFile(pngPath, TINY_PNG.byteLength);
    expect(exactResult).toEqual({ ok: true, bytes: TINY_PNG });
  });
});
