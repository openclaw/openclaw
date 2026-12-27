import { Buffer } from "node:buffer";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { isWSL2Sync } from "./wsl.js";

const WSL_CLIPBOARD_ARGV = ["/bin/sh", "-c", "exec /mnt/c/Windows/System32/clip.exe"];
const POWERSHELL_CLIPBOARD_ARGV = [
  "powershell",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "$encoded = [Console]::In.ReadToEnd(); $bytes = [Convert]::FromBase64String($encoded); Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($bytes))",
];

export async function copyToClipboard(value: string): Promise<boolean> {
  const ascii = Buffer.byteLength(value, "utf8") === value.length;
  const windows: { argv: string[]; input: string } = {
    argv: POWERSHELL_CLIPBOARD_ARGV,
    input: Buffer.from(value, "utf8").toString("base64"),
  };
  const wsl = isWSL2Sync();
  const bridge = ascii
    ? { argv: WSL_CLIPBOARD_ARGV, input: value }
    : {
        argv: [
          "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
          ...POWERSHELL_CLIPBOARD_ARGV.slice(1),
        ],
        input: windows.input,
      };
  const attempts = [
    ...(wsl ? [bridge] : []),
    { argv: ["pbcopy"], input: value },
    { argv: ["xclip", "-selection", "clipboard"], input: value },
    { argv: ["wl-copy"], input: value },
    ...(ascii ? [{ argv: ["clip.exe"], input: value }] : []),
    windows,
  ];
  for (const attempt of attempts) {
    try {
      const result = await runCommandWithTimeout(attempt.argv, {
        timeoutMs: resolveTimeoutMs("infra.clipboard", 3_000),
        input: attempt.input,
      });
      if (result.code === 0 && !result.killed) {
        return true;
      }
    } catch {}
  }
  return false;
}
