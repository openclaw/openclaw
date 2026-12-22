import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCommandWithTimeout } from "../process/exec.js";
import { spawnAndWait } from "../process/spawn-utils.js";
import { detectBinary } from "./detect-binary.js";
import { getWindowsSystem32ExePath } from "./windows-install-roots.js";
import { convertWslPath, isWSL } from "./wsl.js";

export type BrowserOpenOptions = {
  browserCommand?: readonly string[];
};

type BrowserOpenCommand = {
  argv: string[];
  // A Windows program started through WSL interop: it needs Windows paths for local files.
  windowsInterop?: true;
};

const WSL_WINDOWS_RUNDLL32 = "C:\\Windows\\System32\\rundll32.exe";

// Stock WSL distros ship without wslview, but WSL interop can start the opener native Windows uses.
// The absolute System32 path, not a PATH lookup, keeps a planted rundll32.exe from being picked.
async function resolveWslWindowsOpener(): Promise<BrowserOpenCommand | null> {
  const rundll32 = convertWslPath("toLinux", WSL_WINDOWS_RUNDLL32);
  if (!rundll32 || !(await detectBinary(rundll32))) {
    return null;
  }
  return { argv: [rundll32, "url.dll,FileProtocolHandler"], windowsInterop: true };
}

async function resolveBrowserOpenCommand(): Promise<BrowserOpenCommand | null> {
  const platform = process.platform;
  const env = process.env;
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const isSsh = Boolean(env.SSH_CLIENT) || Boolean(env.SSH_TTY) || Boolean(env.SSH_CONNECTION);

  if (isSsh && !hasDisplay && platform !== "win32" && platform !== "darwin") {
    return null;
  }

  if (platform === "win32") {
    const rundll32 = getWindowsSystem32ExePath("rundll32.exe");
    return { argv: [rundll32, "url.dll,FileProtocolHandler"] };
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
        return { argv: ["wslview"] };
      }
      const windowsOpener = await resolveWslWindowsOpener();
      if (windowsOpener) {
        return windowsOpener;
      }
      if (!hasDisplay) {
        return null;
      }
    }
  }
  const command = platform === "darwin" ? "open" : "xdg-open";
  return (await detectBinary(command)) ? { argv: [command] } : null;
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
  const opener = await resolveBrowserOpenCommand();
  if (!opener) {
    return false;
  }
  return await launchBrowser(opener.argv, parsed.toString());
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
  const resolvedPath = platformPath.resolve(filePath);
  if (options?.browserCommand) {
    return await launchBrowser(
      options.browserCommand,
      pathToFileURL(resolvedPath, { windows }).toString(),
      { detached: process.platform !== "darwin" },
    );
  }
  const opener = await resolveBrowserOpenCommand();
  if (!opener) {
    return false;
  }
  if (!opener.windowsInterop) {
    return await launchBrowser(opener.argv, pathToFileURL(resolvedPath, { windows }).toString());
  }
  // The Windows browser reads the private file through the distro's \\wsl.localhost share.
  const windowsPath = convertWslPath("toWindows", resolvedPath);
  if (!windowsPath) {
    return false;
  }
  return await launchBrowser(opener.argv, pathToFileURL(windowsPath, { windows: true }).toString());
}

async function launchBrowser(
  argv: readonly string[],
  target: string,
  options?: { detached?: boolean },
): Promise<boolean> {
  const command = [...argv, target];
  try {
    if (options?.detached) {
      const child = await spawnAndWait({
        argv: command,
        options: { detached: true, stdio: "ignore", windowsHide: false },
      });
      child.unref();
      return true;
    }
    const result = await runCommandWithTimeout(command, { timeoutMs: 5_000 });
    return result.code === 0 && result.termination === "exit";
  } catch {
    return false;
  }
}
