import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";

const fixture = vi.hoisted(() => ({
  root: "",
  spawn: vi.fn(),
  readChromeVersion: vi.fn(),
  processListingBytes: undefined as number | undefined,
}));
vi.mock("openclaw/plugin-sdk/text-utility-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/text-utility-runtime")>()),
  get CONFIG_DIR() {
    return fixture.root;
  },
}));
vi.mock("./paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./paths.js")>()),
  get DEFAULT_DOWNLOAD_DIR() {
    return path.join(fixture.root, "downloads");
  },
}));
vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/security-runtime")>()),
  ensurePortAvailable: async () => {},
}));
vi.mock("./chrome.diagnostics.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chrome.diagnostics.js")>()),
  diagnoseChromeCdp: async () => ({ ok: true }),
  readChromeVersionWithCredentialFallback: fixture.readChromeVersion,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: fixture.spawn,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      if (
        fixture.processListingBytes !== undefined &&
        args[0] === "ps" &&
        Array.isArray(args[1]) &&
        args[1].includes("pid=,command=")
      ) {
        // Keep the real subprocess capture limit; only the process listing is synthetic.
        return actual.execFileSync(
          process.execPath,
          [
            "-e",
            "process.stdout.write('123 /unrelated ' + 'x'.repeat(Number(process.argv[1])) + '\\n')",
            String(fixture.processListingBytes),
          ],
          args[2],
        );
      }
      return actual.execFileSync(...args);
    },
  };
});

import { launchOpenClawChrome, resolveOpenClawUserDataDir } from "./chrome.js";
import { resolveBrowserConfig, resolveProfile } from "./config.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  fixture.root = tempDirs.make("openclaw-headless-launch-");
  fixture.readChromeVersion.mockResolvedValue({ Browser: "Chrome/Test" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fixture.spawn.mockReset();
  fixture.readChromeVersion.mockReset();
  fixture.processListingBytes = undefined;
});

it("prepares a managed launch without filesystem mutations on the calling thread", async () => {
  const executablePath = path.join(fixture.root, "chrome");
  fs.writeFileSync(executablePath, "");
  const resolved = resolveBrowserConfig({ executablePath });
  const profile = resolveProfile(resolved, "openclaw")!;
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  fixture.spawn.mockReturnValue(proc);
  const mutations: string[] = [];
  for (const method of ["mkdirSync", "rmSync", "renameSync"] as const) {
    const original = fs[method].bind(fs);
    vi.spyOn(fs, method).mockImplementation((...args: unknown[]) => {
      if (String(args[0]).startsWith(fixture.root)) {
        mutations.push(method);
      }
      return Reflect.apply(original, fs, args);
    });
  }
  for (const method of ["fchmodSync", "writeSync", "fsyncSync"] as const) {
    const original = fs[method].bind(fs);
    vi.spyOn(fs, method).mockImplementation((...args: unknown[]) => {
      mutations.push(method);
      return Reflect.apply(original, fs, args);
    });
  }
  const running = await launchOpenClawChrome(resolved, profile);
  expect(running.proc).toBe(proc);
  expect(fixture.spawn).toHaveBeenCalledTimes(1);
  expect(mutations).toEqual([]);
  const userDataDir = resolveOpenClawUserDataDir(profile.name);
  expect(
    JSON.parse(fs.readFileSync(path.join(userDataDir, "Default", "Preferences"), "utf8")),
  ).toMatchObject({ net: { network_prediction_options: 2 }, profile: { name: "openclaw" } });
  expect(JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"))).toMatchObject({
    profile: { info_cache: { Default: { name: "openclaw" } } },
  });
});

it("starts managed Chrome without giving it the launching turn's async store", async () => {
  const executablePath = path.join(fixture.root, "chrome");
  fs.writeFileSync(executablePath, "");
  const resolved = resolveBrowserConfig({ executablePath, headless: true });
  const profile = resolveProfile(resolved, "openclaw")!;
  const turnContext = new AsyncLocalStorage<object>();
  const spawnContext = vi.fn();
  const readinessContext = vi.fn();
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  fixture.spawn.mockImplementation(() => {
    spawnContext(turnContext.getStore());
    return proc;
  });
  fixture.readChromeVersion.mockImplementation(async () => {
    readinessContext(turnContext.getStore());
    return { Browser: "Chrome/Test" };
  });

  const running = await turnContext.run({}, () => launchOpenClawChrome(resolved, profile));

  expect(running.proc).toBe(proc);
  expect(spawnContext).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(readinessContext).toHaveBeenCalledWith(undefined);
});

it("preserves filesystem error codes when the lifecycle lock cannot be created", async () => {
  fs.writeFileSync(path.join(fixture.root, "browser"), "not a directory");
  const resolved = resolveBrowserConfig({});
  await expect(
    launchOpenClawChrome(resolved, resolveProfile(resolved, "openclaw")!),
  ).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTDIR|EEXIST)$/) });
  expect(fixture.spawn).not.toHaveBeenCalled();
});

it.each([
  {
    platform: "linux",
    largeProcessListing: false,
    preload: "/opt/libfirst.so:/usr/lib/x86_64-linux-gnu/libjemalloc.so.2 liblast.so",
    expectedPreload: "/opt/libfirst.so:liblast.so",
  },
  {
    platform: "darwin",
    largeProcessListing: false,
    preload: "libjemalloc.so",
    expectedPreload: undefined,
  },
  {
    platform: "win32",
    largeProcessListing: false,
    preload: "/opt/libjemalloc/custom.so",
    expectedPreload: "/opt/libjemalloc/custom.so",
  },
  {
    platform: "darwin",
    largeProcessListing: true,
    preload: "libjemalloc.so.2:libjemalloc.so.2.0.0",
    expectedPreload: undefined,
  },
] as const)(
  "seeds a fresh headless profile before its only launch on $platform (large listing: $largeProcessListing)",
  async ({ platform, largeProcessListing, preload, expectedPreload }) => {
    const allocatorConfig =
      "background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:1000,prof:true";
    const longTmpDir = `/tmp/${"gateway-".repeat(10)}`;
    vi.stubEnv("TMPDIR", longTmpDir);
    vi.stubEnv("MALLOC_CONF", allocatorConfig);
    vi.stubEnv("LD_PRELOAD", preload);
    if (largeProcessListing) {
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      fixture.processListingBytes = 2 * 1024 * 1024;
    }
    const executablePath = path.join(fixture.root, "chrome");
    fs.writeFileSync(executablePath, "");
    const resolved = resolveBrowserConfig({ executablePath });
    const profile = resolveProfile(resolved, "openclaw")!;
    const userDataDir = resolveOpenClawUserDataDir(profile.name);
    const preferencesPath = path.join(userDataDir, "Default", "Preferences");
    const readPrefs = () => JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
    const proc = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    fixture.spawn.mockImplementation((_command, args: string[], options) => {
      expect(options.env.TMPDIR).toBe(process.platform === "linux" ? "/tmp" : longTmpDir);
      expect(options.env).not.toHaveProperty("MALLOC_CONF");
      expect(options.env.LD_PRELOAD).toBe(expectedPreload);
      expect(args).toContain("--headless=new");
      expect(args).toContain("--disable-gpu");
      expect(args).not.toEqual(expect.arrayContaining(["--use-angle=swiftshader"]));
      expect(args).not.toContain("--enable-unsafe-swiftshader");
      expect(args).not.toContain("--in-process-gpu");
      expect(args).not.toContain("--no-sandbox");
      expect(readPrefs()).toMatchObject({
        download: {
          default_directory: path.join(fixture.root, "downloads"),
          prompt_for_download: false,
        },
        net: { network_prediction_options: 2 },
        profile: { name: "openclaw" },
      });
      return proc;
    });

    const running = await launchOpenClawChrome(resolved, profile, {
      env: { DISPLAY: ":99" },
      platform,
    });
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
    expect(process.env.TMPDIR).toBe(longTmpDir);
    expect(process.env.MALLOC_CONF).toBe(allocatorConfig);
    expect(process.env.LD_PRELOAD).toBe(preload);
    expect(running).toMatchObject({ headless: true, headlessSource: "default", proc });
    if (process.platform !== "win32") {
      expect(fs.statSync(preferencesPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(userDataDir, "Local State")).mode & 0o777).toBe(0o600);
    }
  },
);

it("rejects an actual headed launch of an explicit headless-only executable", async () => {
  const executablePath = path.join(fixture.root, "chrome-headless-shell");
  fs.writeFileSync(executablePath, "");
  const resolved = resolveBrowserConfig({ executablePath, headless: false });
  await expect(
    launchOpenClawChrome(resolved, resolveProfile(resolved, "openclaw")!, {
      env: { DISPLAY: ":99" },
      platform: "linux",
    }),
  ).rejects.toThrow("cannot open a headed window");
  expect(fixture.spawn).not.toHaveBeenCalled();
});

it.each([
  { established: false, expected: true },
  { established: true, expected: false },
])(
  "opts a headed macOS profile into the mock keychain only when new (established: $established)",
  async ({ established, expected }) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const executablePath = path.join(fixture.root, "chrome");
    fs.writeFileSync(executablePath, "");
    const resolved = resolveBrowserConfig({ executablePath, headless: false });
    const profile = resolveProfile(resolved, "openclaw")!;
    const userDataDir = resolveOpenClawUserDataDir(profile.name);
    const localStatePath = path.join(userDataDir, "Local State");
    // Stands in for Chrome writing its profile files on first run.
    const writeChromeProfile = () => {
      if (fs.existsSync(localStatePath)) {
        return;
      }
      fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
      fs.writeFileSync(localStatePath, "{}");
      fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), "{}");
    };
    if (established) {
      writeChromeProfile();
    }
    const launches: string[][] = [];
    fixture.spawn.mockImplementation((_command, args: string[]) => {
      launches.push(args);
      writeChromeProfile();
      const proc = Object.assign(new EventEmitter(), {
        pid: 4242 + launches.length,
        exitCode: null,
        signalCode: null as NodeJS.Signals | null,
        stderr: new EventEmitter(),
        kill: vi.fn((signal: NodeJS.Signals) => {
          proc.signalCode = signal;
          proc.emit("exit", null, signal);
          return true;
        }),
      });
      return proc;
    });

    await launchOpenClawChrome(resolved, profile, { platform: "darwin" });
    expect(launches).toHaveLength(established ? 1 : 2);
    for (const args of launches) {
      expect(args).not.toContain("--headless=new");
      expect(args.includes("--use-mock-keychain")).toBe(expected);
    }
    const localState = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
    expect(localState.profile.info_cache.Default.openclaw_mock_keychain === true).toBe(expected);
  },
);

it("refuses launch when the process listing exceeds the bounded capture", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  fixture.processListingBytes = 5 * 1024 * 1024;
  const resolved = resolveBrowserConfig({});
  const profile = resolveProfile(resolved, "openclaw")!;
  await expect(launchOpenClawChrome(resolved, profile)).rejects.toThrow(
    "Headless shell profile ownership could not be verified",
  );
  expect(fixture.spawn).not.toHaveBeenCalled();
  expect(fs.existsSync(resolveOpenClawUserDataDir(profile.name))).toBe(false);
});
