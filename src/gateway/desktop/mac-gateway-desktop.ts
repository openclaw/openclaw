import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { exchangePaths } from "../../infra/path-exchange.js";
import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";
import { VERSION } from "../../version.js";
import { computerWorkerProfileEnv } from "./computer-launch.js";
import {
  downloadMacGatewayRelease,
  MacArchiveDeferredError,
  PendingMacReleaseError,
  TemporaryMacDownloadError,
} from "./mac-gateway-release.js";
import type { DesktopComputerLease } from "./managed-linux.js";

const appName = "OpenClawGatewayDesktop.app";
const helperFolder = "Application Support/OpenClaw/GatewayDesktop";
const identity =
  'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "FWJYW4S8P8"';
const run = promisify(execFile);
const endpoint = z.strictObject({
  v: z.literal(1),
  binaryPath: z.string(),
  socketPath: z.string(),
});
const steps = {
  console: "Sign in and unlock the Gateway Mac as the user running OpenClaw.",
  accessibility:
    "On the Gateway Mac, allow OpenClaw Gateway Desktop in System Settings → Privacy & Security → Accessibility.",
  eventPosting:
    "On the Gateway Mac, allow mouse and keyboard control (Event Posting) for OpenClaw Gateway Desktop with full access in System Settings → Privacy & Security → Accessibility.",
  screenRecording:
    "On the Gateway Mac, allow OpenClaw Gateway Desktop in System Settings → Privacy & Security → Screen & System Audio Recording.",
};

export function cachedHelperGuidance() {
  return `Could not verify the installed OpenClaw Gateway Desktop helper. Retry first. If this persists, stop using desktop control on the Gateway Mac. In Finder, hold Option and choose Go → Library. Open ${helperFolder}/${VERSION} and move only ${appName} to another folder. Do not open it.`;
}

const guidance = {
  ...steps,
  download: "Check the Gateway Mac’s network connection and retry desktop setup.",
  install:
    "The matching signed OpenClaw Gateway Desktop helper is missing or could not be verified. Update OpenClaw on the Gateway Mac and retry.",
  get cached() {
    return `${cachedHelperGuidance()} Choose Retry in Configure.`;
  },
  startup: "The desktop helper could not start. Retry desktop setup on the Gateway Mac.",
  cleanup:
    "Could not confirm a clean desktop shutdown. Check OpenClaw Gateway Desktop on the Gateway Mac and retry setup.",
};

export function macHelperPreparationGuidance(error: unknown) {
  const reason = error instanceof Error && "reason" in error ? error.reason : undefined;
  return reason === "download" || reason === "install" ? guidance[reason] : undefined;
}

class MacGatewayDesktopError extends Error {
  constructor(readonly reason: keyof typeof guidance) {
    super("COMPUTER_DRIVER_UNAVAILABLE: " + guidance[reason]);
  }
}

export type MacGatewayDesktopLease = Omit<DesktopComputerLease, "release"> & {
  release(): Promise<void>;
};

type Guard = {
  signal: AbortSignal;
  assertCurrent(): void;
};

type Options = Guard & {
  interactive: boolean;
  onStep(step: keyof typeof steps, guidance: string): void;
  onStop(): Promise<void>;
};

function check(options: Guard) {
  options.signal.throwIfAborted();
  options.assertCurrent();
}

function driver(app: string) {
  return path.join(app, "Contents/Resources/cua-driver");
}

async function verify(app: string, signal: AbortSignal) {
  const opts = {
    signal,
    timeout: resolveTimeoutMs("desktop.mac-signature", 60_000),
    env: { PATH: "/usr/bin:/bin" },
  };
  for (const file of [app, path.join(app, "Contents/MacOS/OpenClaw"), driver(app)]) {
    if ((await fs.realpath(file)) !== file) {
      throw new Error("Unexpected Gateway desktop helper link");
    }
  }
  await run(
    "/usr/bin/codesign",
    [
      "--verify",
      "--deep",
      "--strict",
      '-R=identifier "ai.openclaw.gateway-desktop" and ' + identity,
      app,
    ],
    opts,
  );
  await run("/usr/bin/codesign", ["--verify", "--strict", "-R=" + identity, driver(app)], opts);
  await run("/usr/sbin/spctl", ["--assess", "--type", "execute", app], opts);
  const { stdout } = await run(
    "/usr/bin/plutil",
    [
      "-extract",
      "CFBundleShortVersionString",
      "raw",
      "-o",
      "-",
      path.join(app, "Contents/Info.plist"),
    ],
    opts,
  );
  if (stdout.trim() !== VERSION) {
    throw new Error("Gateway desktop helper version mismatch");
  }
}

async function inspectInstallation(home: string, signal: AbortSignal) {
  if (!/^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(VERSION)) {
    throw new Error("Invalid Gateway desktop version");
  }
  const parent = path.join(home, "Library", helperFolder, VERSION);
  const app = path.join(parent, appName);
  const installed = await fs.lstat(app, { bigint: true }).catch((error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  });
  if (!installed) {
    return { parent, app, status: "missing" as const };
  }
  try {
    await verify(app, signal);
    return { parent, app, status: "verified" as const };
  } catch (error) {
    signal.throwIfAborted();
    return { parent, app, status: "unverified" as const, installed, error };
  }
}

type RepairOptions = Guard & { repairConfirmed: true; requireConsent(): Promise<void> };
type InstallMode = "existing" | "install" | "repair";

async function install(
  options: Options | ProvisionOptions | RepairOptions,
  home: string,
  mode: InstallMode,
) {
  const { signal } = options;
  const found = await inspectInstallation(home, signal);
  const { parent, app } = found;
  check(options);
  if (found.status !== "verified") {
    if (found.status === "unverified") {
      if (mode !== "repair" || !found.installed.isDirectory()) {
        if ("interactive" in options && options.interactive) {
          throw new MacGatewayDesktopError("cached");
        }
        throw found.error;
      }
      assertRepairIdle();
    }
    if (mode === "existing") {
      throw new Error("Run desktop setup to install the matching signed helper");
    }
    const requireConsent = "requireConsent" in options ? options.requireConsent : undefined;
    await requireConsent?.();
    check(options);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    if ((await fs.realpath(parent)) !== parent) {
      throw new Error("Unexpected Gateway desktop install link");
    }
    check(options);
    const stage = await fs.mkdtemp(
      path.join(parent, found.status === "unverified" ? ".repair-" : ".install-"),
    );
    let retain = false;
    try {
      const archive = path.join(stage, "release.zip");
      const member = "OpenClaw.app/Contents/Helpers/" + appName;
      const bundled = path.join("/Applications", member);
      const local = await verify(bundled, signal).then(
        () => true,
        () => false,
      );
      check(options);
      const copy = path.join(stage, local ? appName : member);
      const opts = {
        signal,
        timeout: resolveTimeoutMs("desktop.mac-install", 120_000),
        env: { PATH: "/usr/bin:/bin" },
      };
      if (!local) {
        await downloadMacGatewayRelease(
          VERSION,
          archive,
          signal,
          () => options.assertCurrent(),
          "setupConfirmed" in options,
        );
      }
      await requireConsent?.();
      check(options);
      if (local) {
        await run("/usr/bin/ditto", [bundled, copy], opts);
      } else {
        await run("/usr/bin/tar", ["-xf", archive, "-C", stage, member], opts);
      }
      await verify(copy, signal);
      if (found.status === "unverified") {
        if (!local) {
          await fs.unlink(archive);
        }
        check(options);
        assertRepairIdle();
        exchanging = true;
        try {
          const latest = await inspectInstallation(home, signal);
          if (latest.status === "verified") {
            return app;
          }
          if (
            latest.status !== "unverified" ||
            latest.installed.dev !== found.installed.dev ||
            latest.installed.ino !== found.installed.ino
          ) {
            throw new MacGatewayDesktopError("install");
          }
          await assertNoRunningHelper(signal);
          await requireConsent?.();
          check(options);
          retain = true;
          const result = await exchangePaths(copy, app);
          if (result.status === "unavailable") {
            retain = false;
            throw new MacGatewayDesktopError("install");
          }
          return app;
        } finally {
          exchanging = false;
        }
      }
      await requireConsent?.();
      check(options);
      try {
        await fs.rename(copy, app);
        return app;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOTEMPTY") && !hasErrnoCode(error, "EEXIST")) {
          throw error;
        }
      }
    } finally {
      if (!retain) {
        await fs.rm(stage, { recursive: true, force: true });
      }
    }
    check(options);
    await verify(app, signal);
  }
  return app;
}

let runningHelpers = 0;
let exchanging = false;

function assertRepairIdle() {
  if (runningHelpers || exchanging) {
    throw new MacGatewayDesktopError("cleanup");
  }
}

async function assertNoRunningHelper(signal: AbortSignal) {
  try {
    await run(
      "/usr/bin/pgrep",
      [
        "-u",
        String(os.userInfo().uid),
        "-f",
        "OpenClawGatewayDesktop[.]app/Contents/MacOS/OpenClaw --gateway-desktop-host",
      ],
      {
        signal,
        timeout: resolveTimeoutMs("desktop.mac-process-check", 5_000),
        env: { PATH: "/usr/bin:/bin" },
      },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === 1) {
      return;
    }
  }
  throw new MacGatewayDesktopError("cleanup");
}

const awaitingClose = new Set<ChildProcess>();

function assertHelperAvailable() {
  if (exchanging || awaitingClose.size > 0) {
    throw new MacGatewayDesktopError("cleanup");
  }
}

function start(app: string, home: string, request: string, options: Options, remainingMs: number) {
  check(options);
  assertHelperAvailable();
  const child = spawn(
    path.join(app, "Contents/MacOS/OpenClaw"),
    ["--gateway-desktop-host", request],
    {
      cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  runningHelpers++;
  const response = createDeferredCore<string>();
  const shutdown = createDeferredCore<boolean>();
  const { signal } = options;
  let stopping = false;
  let finished = false;
  let leased = false;
  let failed = false;
  let deadline: NodeJS.Timeout | undefined;
  const responseMs =
    request === "check"
      ? resolveTimeoutMs("desktop.mac-check", 20_000)
      : resolveTimeoutMs("desktop.mac-prompt", 120_000);
  const startup = setTimeout(fail, Math.min(responseMs, remainingMs));

  function finish(clean: boolean) {
    if (finished) {
      return;
    }
    finished = true;
    runningHelpers--;
    awaitingClose.delete(child);
    clearTimeout(startup);
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    response.reject(new MacGatewayDesktopError("startup"));
    shutdown.resolve(clean && !failed && (!leased || stopping));
    if (leased && !stopping) {
      void options.onStop().catch(() => {});
    }
  }
  function stop() {
    if (stopping || finished) {
      return;
    }
    stopping = true;
    clearTimeout(startup);
    response.reject(new MacGatewayDesktopError("startup"));
    deadline = setTimeout(
      () => {
        failed = true;
        awaitingClose.add(child);
        deadline = setTimeout(
          () => shutdown.resolve(false),
          resolveTimeoutMs("desktop.mac-exit", 1_000),
        );
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            clearTimeout(deadline);
            shutdown.resolve(false);
          }
        }
      },
      resolveTimeoutMs("desktop.mac-stop", 6_000),
    );
    child.stdin.end();
  }
  function fail() {
    if (finished) {
      return;
    }
    failed = true;
    const notify = leased && !stopping;
    stop();
    if (notify) {
      void options.onStop().catch(() => {});
    }
  }
  async function release() {
    stop();
    if (!(await shutdown.promise)) {
      if (finished && !leased && !signal.aborted) {
        await response.promise;
      }
      throw new MacGatewayDesktopError("cleanup");
    }
  }
  let data = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (finished || stopping) {
      return;
    }
    data += chunk;
    if (data.length > 4096 || (data.includes("\n") && data.indexOf("\n") !== data.length - 1)) {
      fail();
    } else if (data.endsWith("\n")) {
      clearTimeout(startup);
      response.resolve(data.trim());
    }
  });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.once("exit", () => {
    if (leased && !stopping) {
      fail();
    }
  });
  child.once("close", (code, exitSignal) => finish(code === 0 && exitSignal === null));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  return {
    response: response.promise,
    release,
    lease(value: string): MacGatewayDesktopLease {
      if (stopping || finished || child.exitCode !== null || child.signalCode !== null) {
        throw new MacGatewayDesktopError("startup");
      }
      leased = true;
      return {
        env: {
          ...resolveDiagnosticProcessEnv(),
          ...computerWorkerProfileEnv(process.env),
          OPENCLAW_CUA_DRIVER_ENDPOINT: value,
        },
        isCurrent: () => !stopping && !finished,
        release,
      };
    },
  };
}

type ProvisionOptions = Guard & { setupConfirmed: boolean; requireConsent: () => Promise<void> };

export async function provisionMacGatewayDesktop(
  options: ProvisionOptions,
): Promise<"retry" | "retryDownload" | "retryMemory" | "retryRelease" | void> {
  if (!options.setupConfirmed) {
    throw new Error("Gateway desktop setup not confirmed");
  }
  const user = await consoleUser(options);
  if (!user) {
    return "retry";
  }
  const { readTrial } = await import("../../update/store.js");
  const trial = await readTrial();
  check(options);
  if (trial && trial.phase !== "committed" && trial.phase !== "rolled-back") {
    return "retry";
  }
  try {
    await prepare(options, user.homedir, "install");
  } catch (error) {
    if (error instanceof PendingMacReleaseError) {
      return "retryRelease";
    }
    if (error instanceof MacArchiveDeferredError) {
      return "retryMemory";
    }
    if (error instanceof MacGatewayDesktopError && error.reason === "download") {
      return "retryDownload";
    }
    throw error;
  }
}

async function consoleUser(options: Guard) {
  check(options);
  const user = os.userInfo();
  const owner =
    process.platform === "darwin" && user.uid > 0
      ? await fs.stat("/dev/console").catch(() => undefined)
      : undefined;
  check(options);
  if (!owner) {
    throw new MacGatewayDesktopError("console");
  }
  return owner.uid === user.uid ? user : undefined;
}

export async function inspectMacGatewayDesktop(options: Guard) {
  const user = await consoleUser(options);
  if (!user) {
    throw new MacGatewayDesktopError("console");
  }
  const found = await inspectInstallation(user.homedir, options.signal).catch(() => {
    check(options);
    throw new MacGatewayDesktopError("install");
  });
  check(options);
  return found.status;
}

export async function repairMacGatewayDesktop(options: RepairOptions): Promise<void> {
  if (!options.repairConfirmed) {
    throw new Error("Gateway desktop repair not confirmed");
  }
  const user = await consoleUser(options);
  if (!user) {
    throw new MacGatewayDesktopError("console");
  }
  await options.requireConsent();
  await prepare(options, user.homedir, "repair");
}

async function prepare(
  options: Options | ProvisionOptions | RepairOptions,
  home: string,
  mode: InstallMode,
) {
  check(options);
  const app = await install(options, home, mode).catch((error: unknown) => {
    check(options);
    if (
      error instanceof MacGatewayDesktopError ||
      error instanceof MacArchiveDeferredError ||
      error instanceof PendingMacReleaseError
    ) {
      throw error;
    }
    throw new MacGatewayDesktopError(
      error instanceof TemporaryMacDownloadError ? "download" : "install",
    );
  });
  check(options);
  return app;
}

export async function acquireMacGatewayDesktop(options: Options): Promise<MacGatewayDesktopLease> {
  const user = await consoleUser(options);
  if (!user) {
    options.onStep("console", steps.console);
    throw new MacGatewayDesktopError("console");
  }
  assertHelperAvailable();
  const app = await prepare(options, user.homedir, options.interactive ? "install" : "existing");
  const prompted = new Set<string>();
  let request = "check";
  const deadline = monotonicDeadlineAfter(resolveTimeoutMs("desktop.mac-permissions", 180_000));
  let lastPermission: keyof typeof steps | undefined;
  for (;;) {
    const remainingMs = Math.ceil(remainingMonotonicMs(deadline));
    if (remainingMs <= 0) {
      check(options);
      throw new MacGatewayDesktopError(lastPermission ?? "startup");
    }
    const host = start(app, user.homedir, request, options, remainingMs);
    let leased = false;
    try {
      const line = await host.response;
      check(options);
      if (
        line === "console" ||
        line === "accessibility" ||
        line === "screenRecording" ||
        line === "eventPosting"
      ) {
        if (!prompted.has(line)) {
          options.onStep(line, steps[line]);
        }
        if (!options.interactive || line === "console" || remainingMonotonicMs(deadline) <= 0) {
          throw new MacGatewayDesktopError(line);
        }
        lastPermission = line;
        request = prompted.has(line) ? "check" : line;
        prompted.add(line);
        if (request === "check") {
          await delay(Math.min(2000, Math.max(0, remainingMonotonicMs(deadline))), undefined, {
            signal: options.signal,
          });
        }
        continue;
      }
      let parsed: z.infer<typeof endpoint>;
      try {
        parsed = endpoint.parse(JSON.parse(line));
      } catch {
        throw new MacGatewayDesktopError("startup");
      }
      const relative = path.relative(user.homedir, parsed.socketPath);
      if (
        parsed.binaryPath !== driver(app) ||
        !/^\.oc-[A-F0-9-]{16}\/OpenClaw\/cua\/[a-f0-9]{16}\/cua\.sock$/.test(relative) ||
        path.join(user.homedir, relative) !== parsed.socketPath ||
        (await fs.realpath(parsed.socketPath)) !== parsed.socketPath
      ) {
        throw new Error("Unexpected Gateway desktop endpoint");
      }
      const dir = await fs.lstat(path.dirname(parsed.socketPath));
      const socket = await fs.lstat(parsed.socketPath);
      if (
        !dir.isDirectory() ||
        dir.uid !== user.uid ||
        (dir.mode & 0o777) !== 0o700 ||
        !socket.isSocket() ||
        socket.uid !== user.uid
      ) {
        throw new Error("Untrusted Gateway desktop socket");
      }
      check(options);
      const lease = host.lease(line);
      leased = true;
      return lease;
    } finally {
      if (!leased) {
        await host.release();
      }
    }
  }
}
