import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  detectImageMimeFromMagicBytes,
  normalizeTuiImageMimeType,
  readBoundedRegularFile,
  selectPreferredImageMimeType,
  TUI_IMAGE_ATTACH_MAX_BYTES,
  type SupportedTuiImageMimeType,
} from "./tui-image-attachments.js";

const execFileAsync = promisify(execFileCallback);

const DEFAULT_CLIPBOARD_TIMEOUT_MS = 5_000;

export type LocalClipboardImageResult =
  | { ok: true; bytes: Buffer; mimeType: SupportedTuiImageMimeType }
  | {
      ok: false;
      reason: "no-image" | "unavailable" | "too-large" | "error";
      message?: string;
    };

export type ExecClipboardFile = (
  file: string,
  args: readonly string[],
  options: { encoding: "buffer"; maxBuffer: number; timeout: number },
) => Promise<{ stdout: Buffer }>;

function defaultExecClipboardFile(
  file: string,
  args: readonly string[],
  options: { encoding: "buffer"; maxBuffer: number; timeout: number },
): Promise<{ stdout: Buffer }> {
  return execFileAsync(file, [...args], {
    encoding: "buffer",
    maxBuffer: options.maxBuffer,
    timeout: options.timeout,
    windowsHide: true,
  });
}

function isMaxBufferError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  const message = "message" in error ? error.message : undefined;
  return (
    code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    (typeof message === "string" && message.includes("maxBuffer"))
  );
}

function isCommandNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export function hasLocalClipboardDisplay(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") {
    return Boolean(env.WAYLAND_DISPLAY || env.DISPLAY);
  }
  if (platform === "darwin" || platform === "win32") {
    return !(env.SSH_CONNECTION || env.SSH_TTY);
  }
  return false;
}

async function readLinuxClipboard(params: {
  env: NodeJS.ProcessEnv;
  maxBytes: number;
  timeoutMs: number;
  execFile: ExecClipboardFile;
}): Promise<LocalClipboardImageResult> {
  const isWayland = Boolean(params.env.WAYLAND_DISPLAY);
  const isX11 = Boolean(params.env.DISPLAY);
  if (!isWayland && !isX11) {
    return { ok: false, reason: "unavailable" };
  }

  const backends: Array<{
    listCmd: [string, readonly string[]];
    readCmd: (mime: string) => [string, readonly string[]];
  }> = [];
  if (isWayland) {
    backends.push({
      listCmd: ["wl-paste", ["--list-types"]],
      readCmd: (mime) => ["wl-paste", ["--no-newline", "--type", mime]],
    });
  }
  if (isX11) {
    backends.push({
      listCmd: ["xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]],
      readCmd: (mime) => ["xclip", ["-selection", "clipboard", "-t", mime, "-o"]],
    });
  }

  let sawAvailableTool = false;
  for (const backend of backends) {
    let listed: Buffer;
    try {
      listed = (
        await params.execFile(backend.listCmd[0], backend.listCmd[1], {
          encoding: "buffer",
          maxBuffer: 64 * 1024,
          timeout: params.timeoutMs,
        })
      ).stdout;
      sawAvailableTool = true;
    } catch (error) {
      if (isCommandNotFound(error)) {
        continue;
      }
      sawAvailableTool = true;
      continue;
    }
    const mimeList = listed
      .toString("utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const chosenMime = selectPreferredImageMimeType(mimeList);
    if (!chosenMime) {
      return { ok: false, reason: "no-image" };
    }
    const [readFileCmd, readArgs] = backend.readCmd(chosenMime);
    try {
      const bytes = (
        await params.execFile(readFileCmd, readArgs, {
          encoding: "buffer",
          maxBuffer: params.maxBytes + 1024,
          timeout: params.timeoutMs,
        })
      ).stdout;
      if (bytes.byteLength === 0) {
        return { ok: false, reason: "no-image" };
      }
      if (bytes.byteLength > params.maxBytes) {
        return { ok: false, reason: "too-large" };
      }
      const mimeType =
        detectImageMimeFromMagicBytes(bytes) ?? normalizeTuiImageMimeType(chosenMime);
      if (!mimeType) {
        return { ok: false, reason: "no-image" };
      }
      return { ok: true, bytes, mimeType };
    } catch (error) {
      if (isMaxBufferError(error)) {
        return { ok: false, reason: "too-large" };
      }
      return {
        ok: false,
        reason: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { ok: false, reason: sawAvailableTool ? "no-image" : "unavailable" };
}

async function readMacosClipboard(params: {
  maxBytes: number;
  timeoutMs: number;
  execFile: ExecClipboardFile;
}): Promise<LocalClipboardImageResult> {
  try {
    const bytes = (
      await params.execFile("pngpaste", ["-"], {
        encoding: "buffer",
        maxBuffer: params.maxBytes + 1024,
        timeout: params.timeoutMs,
      })
    ).stdout;
    if (bytes.byteLength > 0) {
      if (bytes.byteLength > params.maxBytes) {
        return { ok: false, reason: "too-large" };
      }
      const mimeType = detectImageMimeFromMagicBytes(bytes) ?? "image/png";
      return { ok: true, bytes, mimeType };
    }
  } catch (error) {
    if (isMaxBufferError(error)) {
      return { ok: false, reason: "too-large" };
    }
  }

  let tempDir: string | undefined;
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-tui-clip-"));
    const tempPath = path.join(tempDir, "clipboard.img");
    const script = [
      "on run argv",
      "  set outPath to POSIX file (item 1 of argv)",
      "  set imageData to missing value",
      "  try",
      "    set imageData to the clipboard as «class PNGf»",
      "  on error",
      "    try",
      "      set imageData to the clipboard as JPEG picture",
      "    on error",
      "      try",
      "        set imageData to the clipboard as GIF picture",
      "      on error",
      '        return "NO_IMAGE"',
      "      end try",
      "    end try",
      "  end try",
      "  set f to open for access outPath with write permission",
      "  set eof of f to 0",
      "  write imageData to f",
      "  close access f",
      '  return "OK"',
      "end run",
    ].join("\n");
    const result = (
      await params.execFile("osascript", ["-e", script, "--", tempPath], {
        encoding: "buffer",
        maxBuffer: 16 * 1024,
        timeout: params.timeoutMs,
      })
    ).stdout
      .toString("utf8")
      .trim();
    if (result !== "OK") {
      return { ok: false, reason: "no-image" };
    }
    const read = await readBoundedRegularFile(tempPath, params.maxBytes);
    if (!read.ok) {
      if (read.reason === "too-large") {
        return { ok: false, reason: "too-large" };
      }
      return { ok: false, reason: "no-image" };
    }
    const bytes = read.bytes;
    if (bytes.byteLength === 0) {
      return { ok: false, reason: "no-image" };
    }
    const mimeType = detectImageMimeFromMagicBytes(bytes);
    if (!mimeType) {
      return { ok: false, reason: "no-image" };
    }
    return { ok: true, bytes, mimeType };
  } catch (error) {
    if (isCommandNotFound(error)) {
      return { ok: false, reason: "unavailable" };
    }
    return { ok: false, reason: "no-image" };
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function readWindowsClipboard(params: {
  maxBytes: number;
  timeoutMs: number;
  execFile: ExecClipboardFile;
}): Promise<LocalClipboardImageResult> {
  const psScript = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "Add-Type -AssemblyName System.Drawing;",
    "$img = [System.Windows.Forms.Clipboard]::GetImage();",
    "if ($null -eq $img) { exit 2 }",
    "$ms = New-Object System.IO.MemoryStream;",
    "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);",
    "[Console]::Write([Convert]::ToBase64String($ms.ToArray()));",
  ].join(" ");
  try {
    const stdout = (
      await params.execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          encoding: "buffer",
          maxBuffer: Math.ceil((params.maxBytes * 4) / 3) + 4096,
          timeout: params.timeoutMs,
        },
      )
    ).stdout
      .toString("utf8")
      .trim();
    if (!stdout) {
      return { ok: false, reason: "no-image" };
    }
    const bytes = Buffer.from(stdout, "base64");
    if (bytes.byteLength === 0) {
      return { ok: false, reason: "no-image" };
    }
    if (bytes.byteLength > params.maxBytes) {
      return { ok: false, reason: "too-large" };
    }
    const mimeType = detectImageMimeFromMagicBytes(bytes) ?? "image/png";
    return { ok: true, bytes, mimeType };
  } catch (error) {
    if (isCommandNotFound(error)) {
      return { ok: false, reason: "unavailable" };
    }
    if (isMaxBufferError(error)) {
      return { ok: false, reason: "too-large" };
    }
    return { ok: false, reason: "no-image" };
  }
}

export async function readLocalClipboardImage(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  timeoutMs?: number;
  execFile?: ExecClipboardFile;
}): Promise<LocalClipboardImageResult> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const maxBytes = options?.maxBytes ?? TUI_IMAGE_ATTACH_MAX_BYTES;
  const timeoutMs =
    options?.timeoutMs ??
    resolveTimeoutMs("tui.tui-clipboard-local.clipboard", DEFAULT_CLIPBOARD_TIMEOUT_MS);
  const execFile = options?.execFile ?? defaultExecClipboardFile;

  if (platform === "darwin") {
    return await readMacosClipboard({ maxBytes, timeoutMs, execFile });
  }
  if (platform === "linux") {
    return await readLinuxClipboard({ env, maxBytes, timeoutMs, execFile });
  }
  if (platform === "win32") {
    return await readWindowsClipboard({ maxBytes, timeoutMs, execFile });
  }
  return { ok: false, reason: "unavailable" };
}
