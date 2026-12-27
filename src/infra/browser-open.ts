import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { spawnAndWait } from "../process/spawn-utils.js";
import { detectBinary } from "./detect-binary.js";
import { getWindowsSystem32ExePath } from "./windows-install-roots.js";
import { isWSL } from "./wsl.js";

export type BrowserOpenOptions = {
  browserCommand?: readonly string[];
};

async function resolveBrowserOpenCommand(): Promise<string[] | null> {
  const platform = process.platform;
  const env = process.env;
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const isSsh = Boolean(env.SSH_CLIENT) || Boolean(env.SSH_TTY) || Boolean(env.SSH_CONNECTION);

  if (isSsh && !hasDisplay && platform !== "win32" && platform !== "darwin") {
    return null;
  }

  if (platform === "win32") {
    const rundll32 = getWindowsSystem32ExePath("rundll32.exe");
    return [rundll32, "url.dll,FileProtocolHandler"];
  }

  if (platform !== "darwin" && platform !== "linux") {
    return null;
  }

  if (platform === "linux") {
    const wsl = await isWSL();
    if (!hasDisplay && !wsl) {
      return null;
    }
    if (wsl) {
      const hasWslview = await detectBinary("wslview");
      if (hasWslview) {
        return ["wslview"];
      }
      if (!hasDisplay) {
        return null;
      }
    }
  }
  const command = platform === "darwin" ? "open" : "xdg-open";
  return (await detectBinary(command)) ? [command] : null;
}

export async function detectBrowserOpenSupport(): Promise<{ ok: boolean }> {
  return { ok: Boolean(await resolveBrowserOpenCommand()) };
}

export async function openUrl(url: string): Promise<boolean> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return false;
  }
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    return false;
  }
  const normalizedUrl = parsed.toString();
  return await openBrowserPath(normalizedUrl);
}

export async function openLocalFile(
  filePath: string,
  options?: BrowserOpenOptions,
): Promise<boolean> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return false;
  }
  const windows = process.platform === "win32";
  const platformPath = windows ? path.win32 : path.posix;
  if (!platformPath.isAbsolute(filePath)) {
    return false;
  }
  const normalizedPath = pathToFileURL(platformPath.resolve(filePath), { windows }).toString();
  return await openBrowserPath(normalizedPath, options);
}

async function openBrowserPath(
  normalizedPath: string,
  options?: BrowserOpenOptions,
): Promise<boolean> {
  const argv = options?.browserCommand ?? (await resolveBrowserOpenCommand());
  if (!argv) {
    return false;
  }
  const command = [...argv, normalizedPath];
  try {
    if (options?.browserCommand && process.platform !== "darwin") {
      const child = await spawnAndWait({
        argv: command,
        options: { detached: true, stdio: "ignore", windowsHide: false },
      });
      child.unref();
      return true;
    }
    const result = await runCommandWithTimeout(command, {
      timeoutMs: resolveTimeoutMs("infra.browser-open.open-browser-path", 5_000),
    });
    return result.code === 0 && result.termination === "exit";
  } catch {
    return false;
  }
}
