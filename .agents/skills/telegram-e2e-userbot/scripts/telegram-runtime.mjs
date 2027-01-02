import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { localTelegramLibrary } from "./telegram-user.mjs";

const scripts = process.env.TELEGRAM_E2E_SKILL_DIR
  ? path.resolve(process.env.TELEGRAM_E2E_SKILL_DIR, "scripts")
  : import.meta.dirname;
export const USER_DRIVER_PATH = path.join(scripts, "user-driver.mjs");
const execute = promisify(execFile);

function libraryEnvironment(hostEnv, config) {
  const library = localTelegramLibrary(hostEnv, config);
  if (!library) {
    return {};
  }
  const env = { TELEGRAM_USER_DRIVER_TDLIB_PATH: library };
  if (process.platform === "darwin" && hostEnv.DYLD_LIBRARY_PATH) {
    // dyld searches by filename before trying an absolute path. Keep the selected build first.
    const dir = path.dirname(library);
    if (dir.includes(path.delimiter)) {
      throw new Error("Use a TDLib directory without a colon or unset DYLD_LIBRARY_PATH.");
    }
    env.DYLD_LIBRARY_PATH = dir + path.delimiter + hostEnv.DYLD_LIBRARY_PATH;
  } else if (process.platform === "linux" && hostEnv.LD_LIBRARY_PATH) {
    env.LD_LIBRARY_PATH = hostEnv.LD_LIBRARY_PATH;
  }
  return env;
}

function probeOptions(signal) {
  const { PATH, SystemRoot, TMPDIR, TEMP, TMP } = process.env;
  return {
    signal,
    timeout: 30_000,
    killSignal: "SIGKILL",
    maxBuffer: 65536,
    env: { PATH, SystemRoot, TMPDIR, TEMP, TMP },
  };
}

// Verify the same detached runtime the worker will load. Never pass broker
// credentials to a native import or spend lease time installing dependencies.
export async function prepareTelegramLibrary(signal, hostEnv, { useSavedPath = false } = {}) {
  signal?.throwIfAborted();
  const options = probeOptions(signal);
  try {
    const overrides = libraryEnvironment(hostEnv, useSavedPath ? undefined : {});
    const selected = overrides.TELEGRAM_USER_DRIVER_TDLIB_PATH;
    const probe = await execute(
      process.execPath,
      [path.join(scripts, "telegram-tdlib.mjs"), "--json"],
      { ...options, env: { ...options.env, ...overrides } },
    );
    const result = JSON.parse(probe.stdout);
    const library = result.path;
    if (!path.isAbsolute(library) || (selected && selected !== library) || !result.version) {
      throw new Error("No TDLib library");
    }
    signal?.throwIfAborted();
    return { ...overrides, TELEGRAM_USER_DRIVER_TDLIB_PATH: library };
  } catch {
    signal?.throwIfAborted();
    throw new Error(
      "TDLib probe failed. Check the selected library and its search path, or run npm ci --include=optional --ignore-scripts in the skill's runtime directory.",
    );
  }
}

export async function prepareTelegramRuntime(signal, hostEnv = process.env) {
  const prepared = await prepareTelegramLibrary(signal, hostEnv, { useSavedPath: true });
  signal?.throwIfAborted();
  try {
    await execute("tar", ["--version"], probeOptions(signal));
  } catch {
    signal?.throwIfAborted();
    throw new Error("Install tar to restore the leased Telegram session.");
  }
  signal?.throwIfAborted();
  return prepared;
}

// Fixture failures have a structured recovery result even when the CLI exits
// with 1. A timeout or a crashed command can never supply a successful result.
export function telegramDriverResult({ status, timedOut, stdout, stderr }, failure) {
  if (!timedOut && (status === 0 || status === 1) && stdout) {
    let result;
    try {
      result = JSON.parse(stdout);
    } catch {
      throw new Error(failure + ": invalid driver output");
    }
    if (status === 0 || result?.ok === false) {
      return result;
    }
  }
  throw new Error(stderr ? failure + ": " + stderr : failure);
}

function runtimeDirectories(stateRoot, directories) {
  const root = path.join(stateRoot, "runtime");
  const env = {};
  for (const [key, name] of Object.entries(directories)) {
    env[key] = path.join(root, name);
    fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  return env;
}

export function createIsolatedTelegramEnvironment(stateRoot) {
  return runtimeDirectories(stateRoot, {
    HOME: "home",
    OPENCLAW_HOME: "home",
    TMPDIR: "tmp",
    TMP: "tmp",
    TEMP: "tmp",
    XDG_CACHE_HOME: "cache",
    XDG_CONFIG_HOME: "config",
    XDG_DATA_HOME: "data",
    XDG_STATE_HOME: "state",
    XDG_RUNTIME_DIR: "run",
    NODE_COMPILE_CACHE: "node-cache",
  });
}

export function createTelegramRuntimeEnvironment(
  stateRoot,
  hostEnv = process.env,
  prepared = libraryEnvironment(hostEnv),
) {
  const env = { ...createIsolatedTelegramEnvironment(stateRoot), ...prepared };
  // Playwright looks for its browsers under HOME, which is private to this run.
  const browsers = path.join(
    process.platform === "darwin"
      ? path.join(hostEnv.HOME ?? os.homedir(), "Library/Caches")
      : hostEnv.XDG_CACHE_HOME || path.join(hostEnv.HOME ?? os.homedir(), ".cache"),
    "ms-playwright",
  );
  const configured = ["", "npm_config_", "npm_package_config_"].some(
    (prefix) =>
      hostEnv[prefix + (prefix ? "playwright_browsers_path" : "PLAYWRIGHT_BROWSERS_PATH")] !==
      undefined,
  );
  if (!configured && fs.existsSync(browsers)) {
    env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  }
  return env;
}
