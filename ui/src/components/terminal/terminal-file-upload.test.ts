/* @vitest-environment jsdom */

import type { GhosttyTerminalController } from "@openclaw/libterminal/browser";
import { afterEach, expect, it, vi } from "vitest";
import { createApplicationConfigCapability } from "../../app/config.ts";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createTerminalController } from "./terminal-controller.test-support.ts";
import { createTerminalPanelUpload, type TerminalPanelUpload } from "./terminal-panel-upload.ts";

const MAX_TERMINAL_UPLOAD_BYTES = 16 * 1024 * 1024;
const invalidNativePath =
  "OpenClaw can’t use the path returned for this file. Select Cancel to clear the batch.";

function dropUpload(path: string, shell: string, uploadPathStyle?: "native", oversized = false) {
  const base = createApplicationConfigCapability({ resourceBasePath: "" });
  const config = { ...base, current: { ...base.current, uploadsEnabled: true } };
  const terminal = createTerminalController();
  const tab = {
    gatewaySessionId: "session-1",
    shell,
    status: "live",
    controller: terminal as unknown as GhosttyTerminalController,
  };
  const request = vi.fn().mockResolvedValue({ path, size: 4, uploadPathStyle });
  let upload!: TerminalPanelUpload;
  mountSolid(() => {
    upload = createTerminalPanelUpload({
      config: () => config,
      activeTab: () => tab,
      client: () => ({ request, forceReconnect: () => {}, addEventListener: () => () => {} }),
      isCurrent: (candidate) => candidate === tab,
      fileInput: () => null,
      setError: vi.fn(),
    });
    return null;
  });
  const file = new File(["file"], oversized ? "archive.zip" : "report.pdf");
  const arrayBuffer = vi.fn(async () => new TextEncoder().encode("file").buffer);
  Object.defineProperty(file, "arrayBuffer", { value: arrayBuffer });
  if (oversized) {
    Object.defineProperty(file, "size", { value: MAX_TERMINAL_UPLOAD_BYTES + 1 });
  }
  const drop = new Event("drop", { cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [file] } });
  upload.handleDrop(drop as DragEvent);
  return { upload, terminal, request, arrayBuffer };
}

/** Same real upload owner as dropUpload, but without first starting a batch. */
function createUpload(path: string, shell: string) {
  const base = createApplicationConfigCapability({ resourceBasePath: "" });
  const config = { ...base, current: { ...base.current, uploadsEnabled: true } };
  const terminal = createTerminalController();
  const tab = {
    gatewaySessionId: "session-1",
    shell,
    status: "live",
    controller: terminal as unknown as GhosttyTerminalController,
  };
  const request = vi.fn().mockResolvedValue({ path, size: 4 });
  let upload!: TerminalPanelUpload;
  mountSolid(() => {
    upload = createTerminalPanelUpload({
      config: () => config,
      activeTab: () => tab,
      client: () => ({ request, forceReconnect: () => {}, addEventListener: () => () => {} }),
      isCurrent: (candidate) => candidate === tab,
      fileInput: () => null,
      setError: vi.fn(),
    });
    return null;
  });
  return { upload, terminal, request };
}

const expectUploadFailure = (upload: TerminalPanelUpload, error: unknown) =>
  waitForSolid(() =>
    expect(upload.progress()).toMatchObject({ state: "failed", retryable: false, error }),
  );

afterEach(async () => {
  await i18n.setLocale("en");
});

it.each([
  ["/tmp/report.pdf", "/bin/zsh", "/tmp/report.pdf"],
  ["/tmp/report final.pdf", "/bin/zsh", "'/tmp/report final.pdf'"],
  ["/tmp/it's.pdf", "/bin/zsh", "'/tmp/it'\\''s.pdf'"],
  ["C:\\Temp\\report final.pdf", "pwsh.exe", "'C:\\Temp\\report final.pdf'"],
  ["C:\\Temp\\report.pdf", "cmd.exe", '"C:\\Temp\\report.pdf"'],
  ["C:\\Temp\\x$(touch pwned).txt", "C:\\Git\\bin\\bash.exe", "'C:\\Temp\\x$(touch pwned).txt'"],
])("inserts an editable quoted path for %s in %s", async (path, shell, expected) => {
  const { terminal, request } = dropUpload(path, shell);
  await waitForSolid(() => expect(terminal.terminal.paste).toHaveBeenCalledWith(expected));
  expect(terminal.terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.terminal.input).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith(
    "terminal.upload",
    { sessionId: "session-1", name: "report.pdf", contentBase64: "ZmlsZQ==" },
    { signal: expect.any(AbortSignal) },
  );
});

it.each([
  ["/tmp/it's final.pdf", '"/tmp/it\'s final.pdf"'],
  ['/tmp/reviewer"s $notes`\\draft.pdf', '"/tmp/reviewer\\"s \\$notes\\`\\\\draft.pdf"'],
  [
    "C:\\Users\\O'Brien\\$cash%value!\\report final.pdf",
    '"C:\\Users\\O\'Brien\\$cash%value!\\report final.pdf"',
  ],
  ["\\\\server\\O'Brien\\report final.pdf", '"\\\\server\\O\'Brien\\report final.pdf"'],
  ["\\\\?\\C:\\Users\\O'Brien\\report.pdf", '"\\\\?\\C:\\Users\\O\'Brien\\report.pdf"'],
])("uses the native CLI path contract for %s", async (path, expected) => {
  const { terminal } = dropUpload(path, "claude --resume 12345678…", "native");
  await waitForSolid(() => expect(terminal.terminal.paste).toHaveBeenCalledWith(expected));
  expect(terminal.terminal.input).not.toHaveBeenCalled();
});

it.each([
  [
    "C:\\Temp\\x$(touch pwned).txt",
    "wsl.exe",
    undefined,
    "can’t insert uploaded file paths into wsl.exe",
  ],
  [
    "/tmp/report.pdf",
    "claude --resume 12345678…",
    undefined,
    "can’t insert uploaded file paths into claude --resume 12345678…",
  ],
  ["relative.pdf", "native CLI", "native", invalidNativePath],
  ["/tmp/report\nnext.pdf", "native CLI", "native", invalidNativePath],
  ['C:\\Temp\\bad"path.pdf', "native CLI", "native", invalidNativePath],
  [
    "C:\\Users\\bang!\\report.pdf",
    "cmd.exe",
    undefined,
    "can’t insert this path into Command Prompt because it contains % or !",
  ],
] as const)("refuses unsafe insertion for %s in %s", async (path, shell, style, message) => {
  const { upload, terminal } = dropUpload(path, shell, style);
  await expectUploadFailure(upload, expect.stringContaining(message));
  expect(terminal.terminal.paste).not.toHaveBeenCalled();
});

it("admits a WebKit clipboard image that only appears in clipboardData.items", async () => {
  const { upload, request } = createUpload("/tmp/shot.png", "/bin/zsh");
  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", {
    type: "image/png",
  });
  const paste = new Event("paste", { cancelable: true });
  // WebKit (the macOS WKWebView host) reports a pasted screenshot through items
  // while leaving `files` empty; a files-only reader would drop it.
  Object.defineProperty(paste, "clipboardData", {
    value: {
      files: [],
      items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
    },
  });

  upload.handlePaste(paste as ClipboardEvent);

  expect(paste.defaultPrevented).toBe(true);
  await waitForSolid(() =>
    expect(request.mock.calls.some(([method]) => method === "terminal.upload")).toBe(true),
  );
});

it("localizes validation and rejects files over 16 MiB before reading or sending", async () => {
  i18n.registerTranslation("pt-BR", {
    terminal: {
      uploadTooLarge: "O arquivo excede o limite de 16 MiB: {file}",
      uploadUnsupportedShell: "Shell sem suporte para caminho enviado: {shell}",
    },
  });
  await i18n.setLocale("pt-BR");
  const oversized = dropUpload("/tmp/archive.zip", "/bin/zsh", undefined, true);
  await expectUploadFailure(oversized.upload, "O arquivo excede o limite de 16 MiB: archive.zip");
  expect(oversized.arrayBuffer).not.toHaveBeenCalled();
  expect(oversized.request).not.toHaveBeenCalled();
  expect(oversized.terminal.terminal.paste).not.toHaveBeenCalled();
  const unsupported = dropUpload("/tmp/report.pdf", "nu");
  await waitForSolid(() => {
    expect(unsupported.upload.progress()?.error).toBe("Shell sem suporte para caminho enviado: nu");
  });
  expect(unsupported.terminal.terminal.paste).not.toHaveBeenCalled();
});
