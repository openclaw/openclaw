import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCommandWithTimeout } from "../process/exec.js";
import { spawnAndWait } from "../process/spawn-utils.js";
import { isContainerEnvironment } from "./container-environment.js";
import { detectBinary } from "./detect-binary.js";
import { isRemoteEnvironment } from "./remote-env.js";
import { getWindowsSystem32ExePath } from "./windows-install-roots.js";
import { convertWslPath, isWSL } from "./wsl.js";

export type BrowserOpenOptions = {
  browserCommand?: readonly string[];
};

export type BrowserOpenResult = boolean | "unconfirmed";

const WSL_WINDOWS_RUNDLL32 = "C:\\Windows\\System32\\rundll32.exe";

async function resolveWslWindowsOpener(): Promise<string[] | null> {
  if (
    process.platform !== "linux" ||
    !(await isWSL()) ||
    isContainerEnvironment() ||
    isRemoteEnvironment({ wsl: true })
  ) {
    return null;
  }
  const rundll32 = convertWslPath("toLinux", WSL_WINDOWS_RUNDLL32);
  if (!rundll32 || !(await detectBinary(rundll32))) {
    return null;
  }
  return [rundll32, "url.dll,FileProtocolHandler"];
}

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

  if (platform === "darwin") {
    return (await detectBinary("open")) ? ["open"] : null;
  }

  if ((await isWSL()) && (await detectBinary("wslview"))) {
    return ["wslview"];
  }
  if (hasDisplay && (await detectBinary("xdg-open"))) {
    return ["xdg-open"];
  }
  return null;
}

export async function detectBrowserOpenSupport(options?: {
  localFile?: boolean;
}): Promise<{ ok: boolean }> {
  const opener =
    (await resolveBrowserOpenCommand()) ??
    (options?.localFile ? await resolveWslWindowsOpener() : null);
  return { ok: Boolean(opener) };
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
  return (await launchBrowser(opener, parsed.toString())) === "opened";
}

export async function openLocalFile(
  filePath: string,
  options?: BrowserOpenOptions,
): Promise<BrowserOpenResult> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return false;
  }
  const windows = process.platform === "win32";
  const platformPath = windows ? path.win32 : path.posix;
  if (!platformPath.isAbsolute(filePath)) {
    return false;
  }
  const resolvedPath = platformPath.resolve(filePath);
  const fileUrl = pathToFileURL(resolvedPath, { windows }).toString();
  if (options?.browserCommand) {
    const launch = await launchBrowser(options.browserCommand, fileUrl, {
      detached: process.platform !== "darwin",
    });
    return launch === "opened";
  }
  const opener = await resolveBrowserOpenCommand();
  if (opener) {
    const launch = await launchBrowser(opener, fileUrl);
    if (launch !== "failed") {
      return launch === "opened";
    }
  }
  const windowsOpener = await resolveWslWindowsOpener();
  const windowsPath = windowsOpener && convertWslPath("toWindows", resolvedPath);
  if (!windowsPath) {
    return false;
  }
  const launch = await launchBrowser(
    windowsOpener,
    pathToFileURL(windowsPath, { windows: true }).toString(),
  );
  return launch === "opened" && "unconfirmed";
}

async function launchBrowser(
  argv: readonly string[],
  target: string,
  options?: { detached?: boolean },
): Promise<"opened" | "failed" | "timed-out"> {
  const command = [...argv, target];
  try {
    if (options?.detached) {
      const child = await spawnAndWait({
        argv: command,
        options: { detached: true, stdio: "ignore", windowsHide: false },
      });
      child.unref();
      return "opened";
    }
    const result = await runCommandWithTimeout(command, { timeoutMs: 5_000 });
    if (result.termination === "timeout") {
      return "timed-out";
    }
    return result.code === 0 && result.termination === "exit" ? "opened" : "failed";
  } catch {
    return "failed";
  }
}
