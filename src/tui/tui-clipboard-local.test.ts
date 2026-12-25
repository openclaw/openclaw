import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  hasLocalClipboardDisplay,
  readLocalClipboardImage,
  type ExecClipboardFile,
} from "./tui-clipboard-local.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("tui-clipboard-local", () => {
  it("detects local clipboard availability across platforms and SSH sessions", () => {
    expect(hasLocalClipboardDisplay({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(hasLocalClipboardDisplay({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(hasLocalClipboardDisplay({}, "linux")).toBe(false);
    expect(hasLocalClipboardDisplay({}, "darwin")).toBe(true);
    expect(hasLocalClipboardDisplay({ SSH_CONNECTION: "1.2.3.4 1 2 3" }, "darwin")).toBe(false);
  });

  it("reads Wayland clipboard images via wl-paste", async () => {
    const execFile = vi.fn<ExecClipboardFile>(async (file, args) => {
      if (file === "wl-paste" && args[0] === "--list-types") {
        return { stdout: Buffer.from("text/plain\nimage/png\n") };
      }
      if (file === "wl-paste" && args.includes("image/png")) {
        return { stdout: TINY_PNG };
      }
      throw new Error(`unexpected call: ${file} ${args.join(" ")}`);
    });

    const result = await readLocalClipboardImage({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      execFile,
    });
    expect(result).toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
  });

  it("reads X11 clipboard images via xclip and reports unavailable when missing", async () => {
    const execFile = vi.fn<ExecClipboardFile>(async (file, args) => {
      if (file === "xclip" && args.includes("TARGETS")) {
        return { stdout: Buffer.from("TIMESTAMP\nimage/png\n") };
      }
      if (file === "xclip" && args.includes("image/png")) {
        return { stdout: TINY_PNG };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });

    await expect(
      readLocalClipboardImage({
        platform: "linux",
        env: { DISPLAY: ":0" },
        execFile,
      }),
    ).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });

    const missingExec = vi.fn<ExecClipboardFile>(async () => {
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    });
    await expect(
      readLocalClipboardImage({
        platform: "linux",
        env: { DISPLAY: ":0" },
        execFile: missingExec,
      }),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("reads macOS clipboard images via pngpaste when available", async () => {
    const execFile = vi.fn<ExecClipboardFile>(async (file) => {
      if (file === "pngpaste") {
        return { stdout: TINY_PNG };
      }
      throw new Error(`unexpected: ${file}`);
    });
    await expect(
      readLocalClipboardImage({ platform: "darwin", env: {}, execFile }),
    ).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
  });

  it("reads Windows clipboard images via powershell base64 output", async () => {
    const execFile = vi.fn<ExecClipboardFile>(async (file) => {
      if (file === "powershell.exe") {
        return { stdout: Buffer.from(TINY_PNG.toString("base64")) };
      }
      throw new Error(`unexpected: ${file}`);
    });
    await expect(
      readLocalClipboardImage({ platform: "win32", env: {}, execFile }),
    ).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
  });

  it("enforces maxBytes with bounded reads in the macOS osascript fallback", async () => {
    const execFile = vi.fn<ExecClipboardFile>(async (file, args) => {
      if (file === "pngpaste") {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      if (file === "osascript") {
        const tempPath = args.at(-1);
        expect(tempPath).toBeTruthy();
        await writeFile(tempPath!, TINY_PNG);
        return { stdout: Buffer.from("OK\n") };
      }
      throw new Error(`unexpected: ${file}`);
    });

    await expect(
      readLocalClipboardImage({
        platform: "darwin",
        env: {},
        execFile,
        maxBytes: TINY_PNG.byteLength - 1,
      }),
    ).resolves.toEqual({ ok: false, reason: "too-large" });

    await expect(
      readLocalClipboardImage({
        platform: "darwin",
        env: {},
        execFile,
        maxBytes: TINY_PNG.byteLength,
      }),
    ).resolves.toEqual({
      ok: true,
      bytes: TINY_PNG,
      mimeType: "image/png",
    });
  });
});
