import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Each offline discovery probe takes about a second, up to 18 s on a loaded host, and
// once 52 s while its cache write stalled in the kernel. A stalled child blocks until
// that call returns, deadline or not; the bound stops a hung probe.
const DISCOVERY_TIMEOUT_MS = 60_000;

// Commands may start in a different directory. Keep the launcher's base without
// collapsing ".." across a symlink in an operator-supplied path.
function fromLauncherDirectory(value) {
  return path.isAbsolute(value) ? value : `${process.cwd()}/${value}`;
}

// These drivers use only the standard library. Running the script directly
// makes UV build an inline-script venv; its launcher resolves shared temporary
// ancestors even when the caller confines all writes to its own root.
export function telegramPythonArgs(env, script, ...args) {
  return [
    "run",
    "--no-project",
    "--no-config",
    "--python",
    env.UV_PYTHON ?? ">=3.12",
    "python",
    "-B",
    script,
    ...args,
  ];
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

export function createTelegramRuntimeEnvironment(stateRoot, hostEnv = process.env) {
  const env = {
    ...createIsolatedTelegramEnvironment(stateRoot),
    ...runtimeDirectories(stateRoot, {
      UV_CACHE_DIR: "uv-cache",
      UV_PYTHON_INSTALL_DIR: "python",
      UV_TOOL_DIR: "uv-tools",
      UV_TOOL_BIN_DIR: "bin",
      PYTHONPYCACHEPREFIX: "pycache",
      TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR: "tdlib",
    }),
  };
  Object.assign(env, { PYTHONDONTWRITEBYTECODE: "1", UV_PYTHON_DOWNLOADS: "never" });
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
  // Discovery retains the host's approved installations, but even its cache and
  // temporary writes belong to this run. No project/config or download is admitted.
  const discoveryEnv = {
    UV_CACHE_DIR: env.UV_CACHE_DIR,
    TMPDIR: env.TMPDIR,
    TMP: env.TMP,
    TEMP: env.TEMP,
    PYTHONDONTWRITEBYTECODE: "1",
    ...Object.fromEntries(
      ["HOME", "PATH", "XDG_DATA_HOME", "UV_PYTHON_INSTALL_DIR"].flatMap((key) =>
        hostEnv[key] === undefined ? [] : [[key, hostEnv[key]]],
      ),
    ),
  };
  const found = spawnSync(
    "uv",
    [
      "python",
      "find",
      "--no-project",
      "--no-config",
      "--offline",
      "--no-python-downloads",
      ">=3.12",
    ],
    { env: discoveryEnv, encoding: "utf8", timeout: DISCOVERY_TIMEOUT_MS },
  );
  if (found.error?.code === "ETIMEDOUT") {
    throw new Error(`uv Python discovery did not finish within ${DISCOVERY_TIMEOUT_MS / 1000} s`);
  }
  if (found.status !== 0) {
    // Credential restoration can run without uv; readiness owns its diagnostic.
    return env;
  }
  env.UV_PYTHON = fs.realpathSync(found.stdout.trim());
  if (hostEnv.TELEGRAM_USER_DRIVER_TDLIB_PATH) {
    env.TELEGRAM_USER_DRIVER_TDLIB_PATH = hostEnv.TELEGRAM_USER_DRIVER_TDLIB_PATH;
  } else {
    // The driver's HOME is private. Preserve the host cache as a read-only source
    // and let the interpreter that loads TDLib select its own architecture.
    const cache = hostEnv.TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR;
    const home = fromLauncherDirectory((hostEnv.HOME ?? os.userInfo().homedir) || "/");
    if (cache) {
      env.TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR = cache.startsWith("~")
        ? cache.replace(/^~(?=\/|$)/u, () => home.replace(/\/+$/u, "")) || "/"
        : fromLauncherDirectory(cache);
    } else {
      env.TELEGRAM_USER_DRIVER_TDLIB_READ_HOME = home;
    }
  }
  return env;
}
