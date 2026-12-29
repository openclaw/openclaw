import { EventEmitter } from "node:events";
import fixtureFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as memory from "../../infra/host-memory.js";
import * as exchange from "../../infra/path-exchange.js";
import * as queue from "../../process/command-queue.js";
import { tryBeginGatewayIndependentRootWorkAdmission } from "../../process/gateway-work-admission.js";
import { CommandLane } from "../../process/lanes.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import * as updateStore from "../../update/store.js";
import { VERSION } from "../../version.js";
import * as consent from "./computer-consent.js";
import { createComputerRegistry } from "./computer-registry.test-support.js";
import { createGatewayComputerService } from "./computer-service.js";
import { computerCapabilities } from "./computer.test-support.js";
import {
  acquireMacGatewayDesktop,
  inspectMacGatewayDesktop,
  repairMacGatewayDesktop,
  provisionMacGatewayDesktop,
} from "./mac-gateway-desktop.js";
import { scheduleMacGatewayMaintenance } from "./mac-gateway-maintenance.js";

const mac = vi.hoisted(() => ({
  run: vi.fn(),
  spawn: vi.fn(),
  delay: vi.fn(),
  uid: 501,
  version: "2026.12.20",
  installed: new Set<string>(),
  rename: vi.fn(),
  fetch: vi.fn(),
  verify: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock("../../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../version.js")>()),
  get VERSION() {
    return mac.version;
  },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return {
    ...original,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mac.run }),
    spawn: mac.spawn,
  };
});
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: mac.delay,
}));
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    default: { ...original, userInfo: () => ({ uid: 501, homedir: "/Users/test" }) },
  };
});
vi.mock("../../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard: mac.fetch,
}));
vi.mock("./mac-gateway-archive.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./mac-gateway-archive.js")>();
  return {
    ...original,
    verifyMacGatewayArchive: mac.verify.mockImplementation(original.verifyMacGatewayArchive),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  mac.cleanup.mockImplementation((stage: string) =>
    original.rm(stage, { recursive: true, force: true }),
  );
  return {
    ...original,
    default: {
      ...original,
      stat: async () => ({ uid: mac.uid }),
      realpath: async (file: string) => {
        if (
          file.startsWith("/Applications/") &&
          file.endsWith(".app") &&
          !mac.installed.has(file)
        ) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return file;
      },
      mkdir: vi.fn(),
      mkdtemp: () => original.mkdtemp(join(tmpdir(), "mac-release-")),
      rename: mac.rename,
      rm: mac.cleanup,
      lstat: async (file: string) => {
        if (file.endsWith(".app") && !mac.installed.has(file)) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return {
          uid: 501,
          mode: 0o700,
          isSocket: () => file.endsWith(".sock"),
          isDirectory: () => !file.endsWith(".sock"),
        };
      },
    },
  };
});
const endpoint = {
  v: 1,
  binaryPath: `/Users/test/Library/Application Support/OpenClaw/GatewayDesktop/${VERSION}/OpenClawGatewayDesktop.app/Contents/Resources/cua-driver`,
  socketPath: "/Users/test/.oc-01234567-89AB-CD/OpenClaw/cua/0123456789abcdef/cua.sock",
};
function fixture(...responses: string[]) {
  const controller = new AbortController();
  const options = {
    interactive: true,
    signal: controller.signal,
    assertCurrent: vi.fn(),
    onStep: vi.fn(),
    onStop: vi.fn(async () => {}),
  };
  const children: (EventEmitter & { stdin: PassThrough; kill: ReturnType<typeof vi.fn> })[] = [];
  mac.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(),
      exitCode: null,
      signalCode: null,
    });
    children.push(child);
    child.stdin.once("finish", () => child.emit("close", 0, null));
    const line = responses.shift();
    if (!line) {
      throw new Error("unexpected launch");
    }
    queueMicrotask(() => child.stdout.write(line + "\n"));
    return child;
  });
  return { options, children, controller };
}
beforeEach(() => {
  mockProcessPlatform("darwin");
  vi.spyOn(updateStore, "readTrial").mockResolvedValue(null);
  mac.uid = 501;
  mac.version = "2026.12.20";
  mac.installed = new Set([endpoint.binaryPath.split("/Contents/")[0]!]);
  mac.fetch.mockReset();
  mac.run.mockImplementation(async () => ({ stdout: mac.version }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  ["screenRecording", "Screen & System Audio Recording"],
  ["eventPosting", "mouse and keyboard control"],
])(
  "requests only missing %s once, rechecks and retires the private endpoint on exit",
  async (grant, guidance) => {
    vi.stubEnv("OPENCLAW_PROFILE", "example");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "/fixture/profile/openclaw.json");
    vi.stubEnv("FIXTURE_PROVIDER_TOKEN", "provider-sentinel");
    vi.stubEnv("FIXTURE_MISSING_DATABASE", "database-sentinel");
    const { options, children } = fixture(grant, grant, JSON.stringify(endpoint));
    const lease = await acquireMacGatewayDesktop(options);
    expect(mac.spawn.mock.calls.map(([, args]) => args[1])).toEqual(["check", grant, "check"]);
    expect(options.onStep).toHaveBeenCalledWith(grant, expect.stringContaining(guidance));
    expect(lease.env.OPENCLAW_CUA_DRIVER_ENDPOINT).toBe(JSON.stringify(endpoint));
    expect(lease.env.OPENCLAW_PROFILE).toBe("example");
    expect(lease.env.OPENCLAW_CONFIG_PATH).toBe("/fixture/profile/openclaw.json");
    expect(lease.env.PATH).toBe(process.env.PATH);
    expect(lease.env.FIXTURE_PROVIDER_TOKEN).toBeUndefined();
    expect(lease.env.FIXTURE_MISSING_DATABASE).toBeUndefined();
    expect(lease.isCurrent()).toBe(true);
    children.at(-1)?.emit("close");
    expect(lease.isCurrent()).toBe(false);
    expect(options.onStop).toHaveBeenCalledOnce();
  },
);
it.each([undefined, 500, 210_000])(
  "charges Mac permission retries to one deadline (%s)",
  async (ms) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "desktop.mac-permissions": ms, "desktop.mac-signature": ms }),
    );
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { options } = fixture("accessibility", "accessibility", JSON.stringify(endpoint));
    options.onStep.mockImplementationOnce(() => {
      now = (ms ?? 180_000) - 20;
    });
    mac.delay.mockImplementationOnce(async (delay: number) => {
      now += delay;
    });
    await expect(acquireMacGatewayDesktop(options)).rejects.toMatchObject({
      reason: "accessibility",
    });
    expect(mac.delay).toHaveBeenCalledWith(
      20,
      undefined,
      expect.objectContaining({ signal: options.signal }),
    );
    expect(mac.spawn).toHaveBeenCalledTimes(2);
    expect(mac.run).toHaveBeenCalledWith(
      "/usr/bin/codesign",
      expect.anything(),
      expect.objectContaining({ timeout: ms ?? 60_000 }),
    );
  },
);

it.each([200, 8500])("waits for a confirmed Mac close after the stop budget (%i)", async (ms) => {
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({ "desktop.mac-stop": ms, "desktop.mac-exit": ms + 1 }),
  );
  const { options, children } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  const child = children[0]!;
  child.stdin.removeAllListeners("finish");
  vi.useFakeTimers();
  try {
    const rejected = expect(lease.release()).rejects.toMatchObject({ reason: "cleanup" });
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(ms + 1);
    await rejected;
  } finally {
    child.emit("close", 1, null);
    vi.useRealTimers();
  }
});

it("reports startup failure when the helper closes before replying to Configure", async () => {
  const { checkNativeGatewayDesktop } = await import("./computer-process.js");
  const { spawn } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  mac.spawn.mockImplementationOnce(() =>
    spawn(process.execPath, ["-e", "process.exit(1)"], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
    }),
  );
  await expect(
    checkNativeGatewayDesktop({
      signal: new AbortController().signal,
      assertCurrent: vi.fn(),
      update: vi.fn(),
    }),
  ).rejects.toThrow("The desktop helper could not start");
  expect(mac.spawn).toHaveBeenCalledOnce();
});

it.each([0, 1])(
  "joins an isolated helper and its driver before saving (driver exit %i)",
  async (status) => {
    const { spawn } =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const { options } = fixture();
    const driver = 'process.stdin.on("end",()=>process.exit(Number(process.env.STATUS))).resume();';
    const helper = [
      'const {spawn}=require("node:child_process");',
      'const driver = spawn(process.execPath,["-e",process.env.DRIVER],{stdio:["pipe","ignore","ignore"],env:{STATUS:process.env.STATUS}});',
      'driver.on("close",code=>process.exit(code ?? 1));',
      'process.stdin.on("end",()=>driver.stdin.end()).resume();',
      "console.log(process.env.ENDPOINT);",
    ].join("\n");
    mac.spawn.mockImplementationOnce(() =>
      spawn(process.execPath, ["-e", helper], {
        env: { STATUS: String(status), DRIVER: driver, ENDPOINT: JSON.stringify(endpoint) },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 5000,
      }),
    );
    const lease = await acquireMacGatewayDesktop(options);
    const save = vi.fn();
    const completion = lease.release().then(save);
    if (status === 0) {
      await completion;
      expect(save).toHaveBeenCalledOnce();
    } else {
      await expect(completion).rejects.toMatchObject({ reason: "cleanup" });
      expect(save).not.toHaveBeenCalled();
    }
  },
);
it("does not publish success before helper close", async () => {
  const { options, children } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  const child = children[0]!;
  child.stdin.removeAllListeners("finish");
  const saved = vi.fn();
  const completion = (async () => {
    await lease.release();
    saved();
  })();
  await Promise.resolve();
  expect(saved).not.toHaveBeenCalled();
  child.emit("exit", 0, null);
  await Promise.resolve();
  expect(saved).not.toHaveBeenCalled();
  child.emit("close", 0, null);
  await completion;
  expect(saved).toHaveBeenCalledOnce();
});
it.each([
  [1, null],
  [null, "SIGTERM"],
] as const)("rejects failed cleanup (%s, %s) even after disable", async (code, signal) => {
  const { options, children, controller } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  controller.abort();
  children[0]!.emit("close", code, signal);
  await expect(lease.release()).rejects.toMatchObject({ reason: "cleanup" });
  await expect(lease.release()).rejects.toMatchObject({ reason: "cleanup" });
  expect(options.onStop).not.toHaveBeenCalled();
});
it.each(["refused", "threw"])(
  "bounds forced shutdown but requires close before reuse (kill %s)",
  async (mode) => {
    const { options, children } = fixture(JSON.stringify(endpoint), JSON.stringify(endpoint));
    const lease = await acquireMacGatewayDesktop(options);
    const child = children[0]!;
    child.stdin.removeAllListeners("finish");
    child.kill.mockImplementation(() => {
      if (mode === "threw") {
        throw new Error("failed kill");
      }
      return false;
    });
    vi.useFakeTimers();
    try {
      const result = expect(lease.release()).rejects.toMatchObject({ reason: "cleanup" });
      await vi.advanceTimersByTimeAsync(6000);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      await vi.advanceTimersByTimeAsync(1000);
      await result;
      child.emit("exit", 1, null);
      await expect(acquireMacGatewayDesktop(options)).rejects.toMatchObject({ reason: "cleanup" });
      expect(mac.spawn).toHaveBeenCalledOnce();
    } finally {
      child.emit("close", 1, null);
      vi.useRealTimers();
    }
    const next = await acquireMacGatewayDesktop({ ...options, interactive: false });
    await next.release();
  },
);
it("allows onStop to join release without waiting on itself", async () => {
  const { options, children } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  options.onStop.mockImplementation(async () => {
    await lease.release();
  });
  children[0]!.emit("close", 0, null);
  await expect(options.onStop.mock.results[0]?.value).rejects.toMatchObject({ reason: "cleanup" });
  expect(options.onStop).toHaveBeenCalledOnce();
});
it("rejects unsafe helper output without echoing it", async () => {
  const error = await acquireMacGatewayDesktop(fixture("untrusted-fixture").options).catch(
    (err: unknown) => err,
  );
  expect(error).toMatchObject({
    reason: "startup",
    message: expect.stringMatching(/^COMPUTER_DRIVER_UNAVAILABLE: /u),
  });
  expect(String(error)).not.toContain("untrusted-fixture");
});
it("checks current authority again before launching the permission prompt", async () => {
  const { options } = fixture("screenRecording");
  options.onStep.mockImplementation(() => {
    options.assertCurrent.mockImplementation(() => {
      throw new Error("retired");
    });
  });
  await expect(acquireMacGatewayDesktop(options)).rejects.toThrow("retired");
  expect(mac.spawn).toHaveBeenCalledOnce();
});
it("resumes without prompting and stops on disable", async () => {
  const { options, controller } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.fetch).not.toHaveBeenCalled();
  controller.abort();
  expect(lease.isCurrent()).toBe(false);
  await lease.release();
  expect(options.onStop).not.toHaveBeenCalled();
});
it("never downloads a missing helper on a passive probe", async () => {
  mac.installed.clear();
  const { options } = fixture();
  await expect(
    provisionMacGatewayDesktop({ ...options, setupConfirmed: false, requireConsent: vi.fn() }),
  ).rejects.toThrow("not confirmed");
  await expect(acquireMacGatewayDesktop({ ...options, interactive: false })).rejects.toThrow(
    "verified",
  );
  expect(mac.fetch).not.toHaveBeenCalled();
  expect(mac.spawn).not.toHaveBeenCalled();
});

it.each(["accessibility", "screenRecording", "eventPosting", "console"])(
  "returns actionable %s guidance without prompting during passive startup",
  async (reason) => {
    const { options } = fixture(reason);
    await expect(
      acquireMacGatewayDesktop({ ...options, interactive: false }),
    ).rejects.toMatchObject({
      reason,
      message: expect.stringMatching(/^COMPUTER_DRIVER_UNAVAILABLE: /u),
    });
    expect(mac.spawn).toHaveBeenCalledOnce();
  },
);
it("refuses a different console user before installation", async () => {
  mac.uid = 502;
  await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("Sign in");
  expect(mac.run).not.toHaveBeenCalled();
});
const releaseUrl = `https://github.com/openclaw/openclaw/releases/download/v${VERSION}/OpenClaw-${VERSION}.zip`;
const signature = Buffer.alloc(64).toString("base64");
function feedFixture(url = releaseUrl, size = 3) {
  mac.installed.clear();
  const feed = `<item><enclosure url="${url}" length="${size}" type="application/octet-stream" sparkle:edSignature="${signature}"/></item>`;
  const release = vi.fn(async () => {});
  mac.fetch.mockResolvedValueOnce({ response: new Response(feed), release });
  return release;
}
function releaseFixture(url = releaseUrl, body: string | ReadableStream<Uint8Array> = "ZIP") {
  const release = feedFixture(url);
  mac.fetch.mockResolvedValueOnce({ response: new Response(body), release });
  return release;
}
const bundled = "/Applications/OpenClaw.app/Contents/Helpers/OpenClawGatewayDesktop.app";

function maintenanceFixture() {
  const available = vi.spyOn(memory, "readHostFreeMemoryBytes").mockReturnValue(1024 ** 3);
  const pressure = vi.spyOn(memory, "isMemoryPressureHigh").mockReturnValue(false);
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const id = "cua-computer";
  const registry = createComputerRegistry({
    id,
    label: id,
    capabilities: () => computerCapabilities({ id, label: id, generation: "fixture" }),
    isAvailable: () => true,
    openExecution: () => {
      throw new Error("unexpected worker");
    },
  });
  const config = {
    gateway: { reload: { mode: "off" as const } },
    desktop: { computer: "123e4567-e89b-42d3-a456-426614174000" },
    plugins: { entries: { [id]: { enabled: true } } },
  };
  const service = createGatewayComputerService({
    getConfig: () => config,
    getPluginRegistry: () => registry,
  });
  const warn = vi.fn();
  const task = scheduleMacGatewayMaintenance({
    service,
    scheduler,
    delayMs: 10,
    isClosing: () => false,
    isBusy: () => false,
    log: { warn },
  });
  return { clock, scheduler, service, config, warn, task, pressure, available };
}

it.each(["duplicate", "invalid", "untrusted", "newer"] as const)(
  "does not retry a %s Mac feed",
  async (mode) => {
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
    const { clock, scheduler, service, warn } = maintenanceFixture();
    mac.installed.clear();
    const previous = releaseUrl.replaceAll(VERSION, "2026.12.19");
    const urls = {
      duplicate: releaseUrl,
      invalid: previous,
      untrusted: previous.replace("github.com", "example.test"),
      newer: releaseUrl.replaceAll(VERSION, "2026.12.21"),
    };
    const item = `<enclosure url="${urls[mode]}" length="3" sparkle:edSignature="${mode === "invalid" ? "" : signature}"/>`;
    mac.fetch.mockResolvedValueOnce({
      response: new Response(mode === "duplicate" ? item + item : item),
      release: vi.fn(),
    });
    try {
      await clock.advanceBy(10);
      expect(warn).toHaveBeenCalledOnce();
      expect(capture).toHaveBeenCalledOnce();
      expect(scheduler.nextWakeAtMs).toBeNull();
      expect(mac.fetch).toHaveBeenCalledOnce();
    } finally {
      await scheduler.stop();
      await service.close();
    }
  },
);

it.each(["published", "absent", "revoked", "cancelled"] as const)(
  "rechecks a lagging Mac appcast: %s",
  async (mode) => {
    let approved = true;
    using capture = vi
      .spyOn(consent, "captureComputerConsent")
      .mockResolvedValue(async () => approved);
    const { clock, scheduler, service, task } = maintenanceFixture();
    const older = releaseUrl.replaceAll(VERSION, "2026.12.19");
    try {
      feedFixture(older);
      await clock.advanceBy(10);
      expect(mac.fetch).toHaveBeenCalledOnce();
      expect(scheduler.nextWakeAtMs).toBe(10 + 30 * 60_000);
      if (mode === "cancelled") {
        await task.stop();
      }
      approved = mode !== "revoked";
      feedFixture(older);
      await clock.advanceBy(30 * 60_000);
      if (mode === "published") {
        releaseFixture();
        mac.verify.mockResolvedValueOnce(true);
      } else {
        feedFixture(older);
      }
      await clock.advanceBy(2 * 60 * 60_000);
      expect(scheduler.nextWakeAtMs).toBeNull();
      const attempts = mode === "cancelled" || mode === "revoked" ? 1 : 3;
      expect(mac.cleanup).toHaveBeenCalledTimes(attempts);
      expect(capture).toHaveBeenCalledTimes(mode === "revoked" ? 2 : attempts);
      expect(mac.fetch).toHaveBeenCalledTimes(attempts + Number(mode === "published"));
      expect(mac.rename).toHaveBeenCalledTimes(Number(mode === "published"));
      if (mode === "published") {
        expect(mac.fetch).toHaveBeenLastCalledWith(expect.objectContaining({ url: releaseUrl }));
      }
    } finally {
      await scheduler.stop();
      await service.close();
    }
  },
);

it("bounds appcast requests and staging when the archive still exceeds available memory", async () => {
  using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
  const { clock, scheduler, service, available, warn } = maintenanceFixture();
  available.mockReturnValue(256 * 1024 ** 2);
  try {
    for (const delay of [10, 30_000, 60_000]) {
      feedFixture(releaseUrl, 512 * 1024 ** 2);
      await clock.advanceBy(delay);
    }
    expect(scheduler.nextWakeAtMs).toBeNull();
    expect(capture).toHaveBeenCalledTimes(3);
    expect(mac.fetch).toHaveBeenCalledTimes(3);
    expect(mac.cleanup).toHaveBeenCalledTimes(3);
    expect(mac.verify).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Free memory"));
  } finally {
    await scheduler.stop();
    await service.close();
  }
});

it.each(["fetch", "verify"])("waits for automatic archive headroom before %s", async (phase) => {
  using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
  const { clock, scheduler, service, available, warn } = maintenanceFixture();
  if (phase === "fetch") {
    available.mockReturnValue(256 * 1024 ** 2);
    feedFixture(releaseUrl, 512 * 1024 ** 2);
  } else {
    available.mockReturnValueOnce(3).mockReturnValue(2);
    releaseFixture();
  }
  try {
    await clock.advanceBy(10);
    expect(mac.fetch).toHaveBeenCalledTimes(phase === "fetch" ? 1 : 2);
    expect(mac.verify).not.toHaveBeenCalled();
    expect(mac.cleanup).toHaveBeenCalledOnce();
    expect(scheduler.nextWakeAtMs).toBe(30_010);
    available.mockReturnValue(3);
    releaseFixture();
    mac.verify.mockResolvedValueOnce(true);
    await clock.advanceBy(30_000);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(mac.rename).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    expect(scheduler.nextWakeAtMs).toBeNull();
  } finally {
    await scheduler.stop();
    await service.close();
  }
});

it.each(["foreground", CommandLane.Background, CommandLane.RestartRecovery, "pressure"])(
  "defers Mac provisioning until idle: %s",
  async (busy) => {
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
    using lanes = vi
      .spyOn(queue, "getQueueSize")
      .mockImplementation((lane) => Number(lane === busy));
    const { clock, scheduler, service, pressure } = maintenanceFixture();
    pressure.mockReturnValue(busy === "pressure");
    const work = busy === "foreground" ? tryBeginGatewayIndependentRootWorkAdmission() : null;
    releaseFixture();
    mac.verify.mockResolvedValueOnce(true);
    try {
      try {
        await clock.advanceBy(10);
      } finally {
        work?.release();
      }
      expect(capture).not.toHaveBeenCalled();
      expect(mac.fetch).not.toHaveBeenCalled();
      pressure.mockReturnValue(false);
      lanes.mockReturnValue(0);
      await clock.advanceBy(10);
      expect(mac.rename).toHaveBeenCalledOnce();
      expect(scheduler.nextWakeAtMs).toBeNull();
    } finally {
      await scheduler.stop();
      await service.close();
    }
  },
);

it.each([
  "ready",
  "login",
  "committed",
  "rolled-back",
  "disabled",
  "revoked",
  "shutdown",
  "install",
] as const)("settles Mac provisioning maintenance: %s", async (mode) => {
  const { clock, scheduler, service, config, warn, task } = maintenanceFixture();
  using consentCheck = vi
    .spyOn(consent, "captureComputerConsent")
    .mockResolvedValue(async () => true);
  const trial = vi.mocked(updateStore.readTrial);
  releaseFixture(mode === "install" ? "" : releaseUrl);
  const settlement = mode === "committed" || mode === "rolled-back";
  const success = mode === "ready" || mode === "login" || settlement;
  if (success) {
    mac.verify.mockReturnValueOnce(true);
  }
  if (settlement) {
    const record: updateStore.Trial = {
      v: 2,
      phase: mode === "committed" ? "trial" : "restoring",
      target: "B",
      previous: "A",
      version: "2",
      runId: "fixture",
      createdAt: 0,
      attempts: 1,
    };
    trial.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, phase: mode });
  } else if (mode !== "ready" && mode !== "install") {
    mac.uid = 502;
  }
  try {
    await clock.advanceBy(10);
    if (mode !== "ready" && mode !== "install") {
      expect(mac.fetch).not.toHaveBeenCalled();
    }
    if (mode === "shutdown") {
      await task.stop();
    }
    if (mode === "disabled") {
      config.desktop.computer = "off";
      await service.reconcileRuntimePolicy();
    }
    if (mode === "revoked") {
      consentCheck.mockResolvedValue(async () => false);
    }
    if (mode === "login") {
      await clock.advanceBy(30_000);
      expect(trial).not.toHaveBeenCalled();
      expect(mac.fetch).not.toHaveBeenCalled();
    }
    mac.uid = 501;
    await clock.advanceBy(30_000);
    if (settlement) {
      expect(trial).toHaveBeenCalledTimes(2);
    }
    expect(mac.rename).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(mac.fetch).toHaveBeenCalledTimes(success ? 2 : mode === "install" ? 1 : 0);
    expect(warn).toHaveBeenCalledTimes(mode === "install" || mode === "revoked" ? 1 : 0);
    expect(scheduler.nextWakeAtMs).toBeNull();
    expect(mac.spawn).not.toHaveBeenCalled();
  } finally {
    await scheduler.stop();
    await service.close();
  }
});

it.each(["download", "bundled", "staged", "unreadable", "approved"])(
  "checks saved approval during Mac provisioning without config reload: %s",
  async (mode) => {
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    const { clock, scheduler, service, warn } = maintenanceFixture();
    if (mode === "bundled") {
      mac.installed = new Set([bundled]);
    } else {
      releaseFixture(
        releaseUrl,
        new ReadableStream(
          {
            pull(controller) {
              if (mode === "download") {
                read.mockResolvedValue(false);
              }
              controller.enqueue(Buffer.from("ZIP"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      );
      mac.verify.mockResolvedValueOnce(true);
    }
    mac.run.mockImplementation(async (cmd) => {
      if (cmd === "/usr/bin/plutil") {
        if (mode === "staged" || mode === "bundled") {
          read.mockResolvedValue(false);
        } else if (mode === "unreadable") {
          read.mockRejectedValue(new Error("consent unavailable"));
        }
      }
      return { stdout: VERSION };
    });
    try {
      await clock.advanceBy(10);
      expect(capture).toHaveBeenCalledOnce();
      expect(
        mac.run.mock.calls.some(([cmd]) => cmd === "/usr/bin/tar" || cmd === "/usr/bin/ditto"),
      ).toBe(mode !== "download" && mode !== "bundled");
      expect(mac.rename).toHaveBeenCalledTimes(mode === "approved" ? 1 : 0);
      expect(warn).toHaveBeenCalledTimes(mode === "approved" ? 0 : 1);
      expect(scheduler.nextWakeAtMs).toBeNull();
      expect(mac.cleanup).toHaveBeenCalledOnce();
      const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      await expect(fs.stat(mac.cleanup.mock.calls[0]![0])).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await scheduler.stop();
      await service.close();
    }
  },
);

it.each(["network", "exhausted", "shutdown", "cancelled", "identity", "signature", "policy"])(
  "settles Mac download: %s",
  async (mode) => {
    using consentCheck = vi
      .spyOn(consent, "captureComputerConsent")
      .mockResolvedValue(async () => true);
    const { clock, scheduler, service, warn, task } = maintenanceFixture();
    const reset = new TypeError("fetch failed", {
      cause: Object.assign(new Error(), { code: "ECONNRESET" }),
    });
    const temporary = mode === "network" || mode === "exhausted" || mode === "shutdown";
    if (mode === "exhausted") {
      releaseFixture(
        releaseUrl,
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(reset);
          },
        }),
      );
    } else if (temporary) {
      mac.fetch.mockRejectedValueOnce(reset);
    } else if (mode === "cancelled") {
      mac.fetch.mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"));
    } else if (mode === "policy") {
      mac.fetch.mockResolvedValueOnce({
        response: new Response(null, { status: 403 }),
        release: vi.fn(),
      });
    }
    if (mode === "exhausted") {
      mac.fetch
        .mockResolvedValueOnce({ response: new Response(null, { status: 503 }), release: vi.fn() })
        .mockRejectedValueOnce(
          Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
        );
    }
    releaseFixture();
    if (mode === "identity" || mode === "network") {
      mac.verify.mockReturnValueOnce(true);
    }
    if (mode === "identity") {
      mac.run.mockImplementation(async (file: string) => {
        if (file === "/usr/bin/codesign") {
          throw Object.assign(new Error("rejected"), { code: "ECONNRESET" });
        }
        return { stdout: mac.version };
      });
    }
    if (mode === "signature") {
      mac.verify.mockReturnValueOnce(false);
    }
    try {
      await clock.advanceBy(10);
      if (temporary) {
        expect(scheduler.nextWakeAtMs).not.toBeNull();
        if (mode === "shutdown") {
          await task.stop();
        }
        await clock.advanceBy(29_999);
        expect(mac.fetch).toHaveBeenCalledTimes(mode === "exhausted" ? 2 : 1);
        await clock.advanceBy(1);
        if (mode === "exhausted") {
          await clock.advanceBy(59_999);
          expect(mac.fetch).toHaveBeenCalledTimes(3);
          await clock.advanceBy(1);
        }
      }
      const attempts = mode === "exhausted" ? 3 : mode === "network" ? 2 : 1;
      expect(consentCheck).toHaveBeenCalledTimes(attempts);
      expect(mac.cleanup).toHaveBeenCalledTimes(attempts);
      expect(mac.rename).toHaveBeenCalledTimes(mode === "network" ? 1 : 0);
      expect(warn).toHaveBeenCalledTimes(mode === "network" || mode === "shutdown" ? 0 : 1);
      expect(scheduler.nextWakeAtMs).toBeNull();
      if (mode === "identity") {
        expect(mac.run).toHaveBeenCalledWith(
          "/usr/bin/codesign",
          expect.anything(),
          expect.anything(),
        );
      }
    } finally {
      await scheduler.stop();
      await service.close();
    }
  },
);

it("copies and rechecks a matching signed local helper without fetching the archive", async () => {
  mac.installed = new Set([bundled]);
  await provisionMacGatewayDesktop({
    ...fixture().options,
    setupConfirmed: true,
    requireConsent: vi.fn(),
  });
  expect(mac.fetch).not.toHaveBeenCalled();
  expect(
    mac.run.mock.calls.filter(([cmd]) => cmd === "/usr/sbin/spctl").map(([, args]) => args.at(-1)),
  ).toEqual([bundled, mac.rename.mock.calls[0]?.[0]]);
  expect(mac.run).toHaveBeenCalledWith(
    "/usr/bin/ditto",
    [bundled, mac.rename.mock.calls[0]?.[0]],
    expect.anything(),
  );
  expect(mac.spawn).not.toHaveBeenCalled();
});

it.each(["ENOTEMPTY", "EEXIST", "invalid", "cancelled", "EIO"])(
  "only reuses a verified winner after a helper rename collision: %s",
  async (mode) => {
    const { options, controller } = fixture(JSON.stringify(endpoint));
    const app = endpoint.binaryPath.split("/Contents/")[0]!;
    mac.installed = new Set([bundled]);
    mac.rename.mockImplementationOnce(async () => {
      if (mode === "cancelled") {
        controller.abort();
      }
      const code = mode === "invalid" || mode === "cancelled" ? "ENOTEMPTY" : mode;
      throw Object.assign(new Error(code), { code });
    });
    mac.run.mockImplementation(async (cmd, args) => {
      if (mode === "invalid" && cmd === "/usr/bin/codesign" && args.at(-1) === app) {
        throw new Error("rejected identity");
      }
      return { stdout: VERSION };
    });
    const pending = acquireMacGatewayDesktop(options);
    if (mode === "ENOTEMPTY" || mode === "EEXIST") {
      const lease = await pending;
      await lease.release();
    } else {
      await expect(pending).rejects.toMatchObject(
        mode === "cancelled" ? { name: "AbortError" } : { reason: "install" },
      );
      expect(mac.spawn).not.toHaveBeenCalled();
    }
    const checked = mac.run.mock.calls.some(
      ([cmd, args]) => cmd === "/usr/bin/codesign" && args.at(-1) === app,
    );
    expect(checked).toBe(mode !== "cancelled" && mode !== "EIO");
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);

it("provisions the serving release once after confirmed setup without launching or prompting", async () => {
  vi.spyOn(memory, "readHostFreeMemoryBytes").mockReturnValue(0);
  const previous = "2026.12.19";
  releaseFixture();
  const oldDriver = endpoint.binaryPath.replace(VERSION, previous);
  mac.installed.add(oldDriver.split("/Contents/")[0]!);
  mac.installed.add(bundled);
  mac.run.mockImplementation(async (_file: string, args: string[]) => ({
    stdout: args.at(-1)?.startsWith(bundled) ? previous : mac.version,
  }));
  mac.verify.mockReturnValueOnce(true);
  const { options } = fixture(
    JSON.stringify(endpoint),
    JSON.stringify({ ...endpoint, binaryPath: oldDriver }),
  );
  const upgrade = {
    signal: options.signal,
    assertCurrent: options.assertCurrent,
    setupConfirmed: true,
    requireConsent: vi.fn(),
  };
  mac.rename.mockImplementationOnce(async (_source: string, app: string) => {
    mac.installed.add(app);
  });
  await provisionMacGatewayDesktop(upgrade);
  await provisionMacGatewayDesktop(upgrade);
  expect(mac.spawn).not.toHaveBeenCalled();
  expect(mac.rename).toHaveBeenCalledOnce();
  expect(mac.run.mock.calls.some(([cmd]) => cmd === "/usr/bin/ditto")).toBe(false);
  expect(mac.rename.mock.calls[0]?.[1]).toContain("GatewayDesktop/" + VERSION + "/");
  const lease = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.fetch).toHaveBeenCalledTimes(2);
  expect(mac.spawn).toHaveBeenCalledOnce();
  expect(options.onStep).not.toHaveBeenCalled();
  await lease.release();
  mac.version = previous;
  const rollback = await acquireMacGatewayDesktop({ ...options, interactive: false });
  expect(mac.spawn.mock.calls[1]?.[0]).toContain("GatewayDesktop/" + previous + "/");
  expect(mac.fetch).toHaveBeenCalledTimes(2);
  await rollback.release();
});

it("removes the staged archive without extracting if consent ends during verification", async () => {
  releaseFixture();
  const { options, controller } = fixture();
  mac.verify.mockImplementationOnce(async () => {
    controller.abort();
    return true;
  });
  await expect(acquireMacGatewayDesktop(options)).rejects.toMatchObject({ name: "AbortError" });
  expect(mac.run).not.toHaveBeenCalled();
  expect(mac.rename).not.toHaveBeenCalled();
  expect(mac.cleanup).toHaveBeenCalledOnce();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  await expect(fs.stat(mac.cleanup.mock.calls[0]![0])).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([undefined, 5000, 350_000])(
  "authenticates the exact Sparkle archive before extraction and installs only the helper (budget %s)",
  async (ms) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "desktop.mac-feed": ms,
        "desktop.mac-download": ms && ms + 1,
        "desktop.mac-install": ms && ms + 2,
      }),
    );
    vi.spyOn(memory, "readHostFreeMemoryBytes").mockReturnValue(1);
    const cleanup = releaseFixture();
    mac.verify.mockReturnValueOnce(true);
    const { options } = fixture(JSON.stringify(endpoint));
    const lease = await acquireMacGatewayDesktop(options);
    await lease.release();
    expect(mac.fetch.mock.calls.map(([request]) => request.timeoutMs)).toEqual([
      ms ?? 15000,
      ms === undefined ? 300000 : ms + 1,
    ]);
    expect(mac.run.mock.calls[0]?.[2]).toMatchObject({
      timeout: ms === undefined ? 120000 : ms + 2,
    });
    expect(mac.fetch.mock.calls.map(([request]) => request.url)).toEqual([
      "https://raw.githubusercontent.com/openclaw/openclaw/main/appcast.xml",
      releaseUrl,
    ]);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(mac.verify).toHaveBeenCalledWith(
      {
        publicKey: "AGCY8w5vHirVfGGDGc8Szc5iuOqupZSh9pMj/Qs67XI=",
        signatureBase64Url: signature,
        path: expect.stringMatching(/release[.]zip$/u),
        size: 3,
      },
      options.signal,
    );
    expect(mac.run).toHaveBeenCalledAfter(mac.verify);
    expect(mac.run.mock.calls[0]?.[1].at(-1)).toBe(
      "OpenClaw.app/Contents/Helpers/OpenClawGatewayDesktop.app",
    );
    expect(mac.run.mock.calls.map(([file]) => file)).toEqual([
      "/usr/bin/tar",
      "/usr/bin/codesign",
      "/usr/bin/codesign",
      "/usr/sbin/spctl",
      "/usr/bin/plutil",
    ]);
    const requirement = mac.run.mock.calls[1]?.[1][3];
    expect(requirement).toContain('identifier "ai.openclaw.gateway-desktop"');
    expect(requirement).toContain('certificate leaf[subject.OU] = "FWJYW4S8P8"');
    expect(mac.rename).toHaveBeenCalledWith(
      expect.stringMatching(/OpenClaw[.]app\/Contents\/Helpers\/OpenClawGatewayDesktop[.]app$/),
      expect.stringContaining("GatewayDesktop/" + VERSION + "/OpenClawGatewayDesktop.app"),
    );
    expect(mac.rename).toHaveBeenCalledAfter(mac.run);
    expect(mac.spawn).toHaveBeenCalledAfter(mac.rename);
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);
it.each(["absent", "wrong-version", "wrong-host", "truncated", "oversized", "invalid-signature"])(
  "rejects release before extraction: %s",
  async (reason) => {
    const urls: Record<string, string> = {
      absent: "",
      "wrong-version": releaseUrl.replaceAll(VERSION, "2000.1.1"),
      "wrong-host": releaseUrl.replace("github.com", "example.test"),
    };
    releaseFixture(
      urls[reason] ?? releaseUrl,
      reason === "truncated" ? "ZI" : reason === "oversized" ? "ZIP!" : "ZIP",
    );
    await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("verified");
    expect(mac.fetch).toHaveBeenCalledTimes(reason in urls ? 1 : 2);
    expect(mac.verify).toHaveBeenCalledTimes(reason === "invalid-signature" ? 1 : 0);
    expect(mac.run).not.toHaveBeenCalled();
    expect(mac.rename).not.toHaveBeenCalled();
    expect(mac.spawn).not.toHaveBeenCalled();
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);
it.each(["identity", "version", "notarization"])(
  "rejects incorrect helper %s inside an authenticated archive",
  async (reason) => {
    releaseFixture();
    mac.verify.mockReturnValueOnce(true);
    mac.run.mockImplementation(async (file: string) => {
      if (
        file ===
        (reason === "identity"
          ? "/usr/bin/codesign"
          : reason === "notarization"
            ? "/usr/sbin/spctl"
            : "")
      ) {
        throw new Error("rejected");
      }
      return { stdout: "2000.1.1" };
    });
    await expect(acquireMacGatewayDesktop(fixture().options)).rejects.toThrow("verified");
    expect(mac.rename).not.toHaveBeenCalled();
    expect(mac.spawn).not.toHaveBeenCalled();
    expect(mac.cleanup).toHaveBeenCalledOnce();
  },
);
it("refuses repair while a helper is leased", async () => {
  const { options } = fixture(JSON.stringify(endpoint));
  const lease = await acquireMacGatewayDesktop(options);
  try {
    mac.run.mockRejectedValueOnce(new Error("unverified"));
    await expect(
      repairMacGatewayDesktop({ ...options, repairConfirmed: true, requireConsent: vi.fn() }),
    ).rejects.toMatchObject({ reason: "cleanup" });
    expect(lease.isCurrent()).toBe(true);
    expect(mac.fetch).not.toHaveBeenCalled();
  } finally {
    await lease.release();
  }
});

const repairHomes = useAutoCleanupTempDirTracker(afterEach);

it.each([
  "invalid",
  "cancelled",
  "revoked",
  "busy",
  "unavailable",
  "repaired",
  "archive",
  "winner",
])("keeps the original helper across explicit repair: %s", async (mode) => {
  const disk = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const home = await disk.realpath(repairHomes.make("mac-repair-"));
  const parent = path.join(home, "Library/Application Support/OpenClaw/GatewayDesktop", VERSION);
  const app = path.join(parent, path.basename(bundled));
  const older = path.join(parent, "../2026.12.19", path.basename(bundled));
  for (const target of [app, older]) {
    await disk.mkdir(target, { recursive: true });
    await disk.writeFile(path.join(target, "original"), "preserved");
  }
  vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: home });
  vi.spyOn(fixtureFs, "lstat").mockImplementation(disk.lstat);
  vi.spyOn(fixtureFs, "mkdtemp").mockImplementation(disk.mkdtemp);
  vi.spyOn(fixtureFs, "realpath").mockImplementation(async (file) =>
    String(file).startsWith("/Applications/")
      ? mode === "archive"
        ? Promise.reject(new Error("not installed"))
        : String(file)
      : disk.realpath(file),
  );
  const { options, controller } = fixture();
  if (mode === "archive") {
    releaseFixture();
    mac.verify.mockResolvedValueOnce(true);
  }
  let staged = "";
  mac.run.mockImplementation(async (cmd, args) => {
    if (cmd === "/usr/bin/ditto" || cmd === "/usr/bin/tar") {
      staged = cmd === "/usr/bin/ditto" ? args[1] : path.join(args[3], args[4]);
      await disk.mkdir(path.join(staged, "Contents/MacOS"), { recursive: true });
      await disk.mkdir(path.join(staged, "Contents/Resources"));
      await disk.writeFile(path.join(staged, "Contents/MacOS/OpenClaw"), "new");
      await disk.writeFile(path.join(staged, "Contents/Resources/cua-driver"), "new");
    }
    if (cmd === "/usr/sbin/spctl" && args.at(-1) === staged) {
      if (mode === "winner") {
        await disk.cp(staged, app, { recursive: true });
      }
      if (mode === "invalid") {
        throw new Error("rejected");
      }
      if (mode === "cancelled") {
        controller.abort();
      }
    }
    if (cmd === "/usr/bin/pgrep" && mode !== "busy") {
      throw Object.assign(new Error("not found"), { code: 1 });
    }
    return { stdout: VERSION };
  });
  const swap = vi.spyOn(exchange, "exchangePaths").mockImplementation(async (copy, current) => {
    if (mode === "unavailable" && swap.mock.calls.length === 1) {
      return { status: "unavailable", reason: "fixture" };
    }
    await disk.rename(copy, copy + ".new");
    await disk.rename(current, copy);
    await disk.rename(copy + ".new", current);
    return { status: "exchanged", route: "fixture" };
  });
  const repair = () =>
    repairMacGatewayDesktop({
      ...options,
      repairConfirmed: true,
      requireConsent: async () => {
        if (mode === "revoked" && staged) {
          throw new Error("revoked");
        }
      },
    });
  expect(await inspectMacGatewayDesktop(options)).toBe("unverified");
  await expect(
    provisionMacGatewayDesktop({
      signal: options.signal,
      assertCurrent: options.assertCurrent,
      setupConfirmed: true,
      requireConsent: vi.fn(),
    }),
  ).rejects.toMatchObject({ reason: "install" });
  expect(staged).toBe("");
  if (mode === "winner") {
    await repair();
    expect(swap).not.toHaveBeenCalled();
    expect(await inspectMacGatewayDesktop(options)).toBe("verified");
  } else if (mode === "repaired" || mode === "archive") {
    await repair();
    expect(await inspectMacGatewayDesktop(options)).toBe("verified");
    await repair();
    expect(swap).toHaveBeenCalledExactlyOnceWith(staged, app);
    expect(await disk.readFile(path.join(staged, "original"), "utf8")).toBe("preserved");
  } else {
    await expect(repair()).rejects.toMatchObject(
      mode === "cancelled"
        ? { name: "AbortError" }
        : { reason: mode === "busy" ? "cleanup" : "install" },
    );
    expect(staged).toContain(parent + "/.repair-");
    expect(swap).toHaveBeenCalledTimes(Number(mode === "unavailable"));
    expect(await disk.readdir(parent)).toEqual([path.basename(app)]);
    expect(await disk.readFile(path.join(app, "original"), "utf8")).toBe("preserved");
    if (mode === "unavailable") {
      await repair();
      expect(await inspectMacGatewayDesktop(options)).toBe("verified");
      expect(await disk.readFile(path.join(staged, "original"), "utf8")).toBe("preserved");
    }
  }
  expect(await disk.readFile(path.join(older, "original"), "utf8")).toBe("preserved");
  expect(mac.spawn).not.toHaveBeenCalled();
  expect(mac.fetch).toHaveBeenCalledTimes(mode === "archive" ? 2 : 0);
  if (mode === "archive") {
    expect(mac.verify).toHaveBeenCalledOnce();
    expect(await disk.readdir(parent, { recursive: true })).not.toContainEqual(
      expect.stringContaining("release.zip"),
    );
  }
});

it("guides recovery without starting or replacing an unverifiable installed helper", async () => {
  const { options } = fixture(JSON.stringify(endpoint), JSON.stringify(endpoint));
  const app = endpoint.binaryPath.split("/Contents/")[0]!;
  mac.installed.add(bundled);
  mac.run.mockRejectedValueOnce(new Error("untrusted-fixture"));
  const failure = await acquireMacGatewayDesktop(options).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    message: expect.stringContaining("Application Support/OpenClaw/GatewayDesktop/2026.12.20"),
  });
  expect(String(failure)).toContain("OpenClawGatewayDesktop.app");
  expect(String(failure)).not.toMatch(/untrusted-fixture|Users|Update OpenClaw/u);
  expect(mac.spawn).not.toHaveBeenCalled();
  expect(mac.rename).not.toHaveBeenCalled();
  expect(mac.cleanup).not.toHaveBeenCalled();

  mac.installed.delete(app);
  mac.rename.mockImplementationOnce(async (_source: string, destination: string) => {
    mac.installed.add(destination);
  });
  await (await acquireMacGatewayDesktop(options)).release();
  await (await acquireMacGatewayDesktop({ ...options, interactive: false })).release();
  expect(mac.rename).toHaveBeenCalledOnce();
  expect(mac.fetch).not.toHaveBeenCalled();
  expect(
    mac.run.mock.calls.filter(([cmd]) => cmd === "/usr/sbin/spctl").map(([, args]) => args.at(-1)),
  ).toEqual([bundled, mac.rename.mock.calls[0]?.[0], app]);
});
it("never starts an unverifiable app during passive acquisition", async () => {
  mac.run.mockRejectedValueOnce(new Error("untrusted-fixture"));
  await expect(
    acquireMacGatewayDesktop({ ...fixture().options, interactive: false }),
  ).rejects.toMatchObject({
    reason: "install",
    message: expect.stringMatching(
      /^COMPUTER_DRIVER_UNAVAILABLE: The matching signed .*Update OpenClaw on the Gateway Mac and retry[.]$/u,
    ),
  });
  expect(mac.spawn).not.toHaveBeenCalled();
});
it("rejects a different MCP executable", async () => {
  const { options } = fixture(JSON.stringify({ ...endpoint, binaryPath: "/other/cua-driver" }));
  await expect(acquireMacGatewayDesktop(options)).rejects.toThrow(
    "Unexpected Gateway desktop endpoint",
  );
});
