import syncFs, { unlinkSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

import { lookupLlamaServerCuda } from "./llama-server-cuda-probe.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const CUDA_LISTING = "Available devices:\n  CUDA0: NVIDIA GB10 (124608 MiB, 114741 MiB free)";
const NO_DEVICE = "Available devices:\n  (none)";
// The --help option lines of a b10809 build and of a build before --load-mode (b9000). The
// pinned b12774 prints the same --load-mode line and no longer has --mlock.
const PINNED_HELP = [
  "--mlock                                 DEPRECATED in favor of `--load-mode`: force system to keep model in RAM",
  "-lm,   --load-mode MODE                 model loading mode (default: auto)",
].join("\n");
const OLD_HELP = "--mlock                                 force system to keep model in RAM";
const timedOut = () =>
  Object.assign(new Error("Command failed: llama-server --list-devices"), {
    killed: true,
    signal: "SIGTERM",
  });
function fail(): string {
  throw new Error("exit 1");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  execFile.mockReset();
});

type ProbeOptions = {
  timeout?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: unknown;
  killSignal?: string;
};
type Service = Parameters<typeof lookupLlamaServerCuda>[1];

// Same callback contract as node:child_process execFile, like the installer tests use.
function mockCommand(
  run: (options: ProbeOptions) => string | Promise<string>,
  help: () => string = () => PINNED_HELP,
) {
  execFile.mockImplementation(
    (
      _command: string,
      args: string[],
      options: ProbeOptions,
      callback: (error: unknown, stdout: string, stderr: string) => void,
    ) => {
      void Promise.resolve()
        .then(() => (args[0] === "--help" ? help() : run(options)))
        .then(
          (output) => callback(null, output, ""),
          (error: unknown) => callback(error, "", ""),
        );
    },
  );
}

async function createCommand() {
  const command = path.join(tempDirs.make("llama-server-probe-"), "llama-server");
  await fs.writeFile(command, "custom build");
  return command;
}

const probes = (command: string) =>
  execFile.mock.calls
    .filter(([file, args]) => file === command && args[0] === "--list-devices")
    .map(([, args]) => args);

// The lookup never waits. This lets a background probe that can finish do so, then asks again.
async function answer(command: string, service?: Service) {
  lookupLlamaServerCuda(command, service);
  await setImmediate();
  return lookupLlamaServerCuda(command, service);
}

it.each([
  ["yes for a CUDA device", () => CUDA_LISTING, true],
  ["no for no device", () => NO_DEVICE, false],
  ["nothing for a failed probe", fail, undefined],
  [
    "nothing for a timed-out probe",
    () => {
      throw timedOut();
    },
    undefined,
  ],
])(
  "answers %s, and only once the background probe has finished",
  async (_label, output, expected) => {
    const command = await createCommand();
    const launches: ProbeOptions[] = [];
    mockCommand((options) => {
      launches.push(options);
      return output();
    });
    expect(lookupLlamaServerCuda(command)).toBeUndefined();
    expect(probes(command)).toEqual([["--list-devices"]]);
    await setImmediate();
    expect(lookupLlamaServerCuda(command)).toBe(expected);
    expect(probes(command)).toEqual([["--list-devices"]]);
    // No request's signal reaches the commands: only the probe's own, which nothing ended here.
    expect(
      launches.map(({ timeout, signal, killSignal }) => [
        timeout,
        (signal as AbortSignal).aborted,
        killSignal,
      ]),
    ).toEqual([[15_000, false, "SIGKILL"]]);
  },
);

// A real child that handles the timeout's default SIGTERM and exits 0 with no output, which
// execFile reports as a success. Only the deadline is shortened.
it.skipIf(process.platform === "win32")(
  "answers nothing for a timed-out probe whose command would exit cleanly on the timeout signal",
  async () => {
    const root = tempDirs.make("llama-server-probe-timeout-");
    const command = path.join(root, "llama-server.mjs");
    await fs.writeFile(
      command,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        'process.once("SIGTERM", () => process.exit(0));',
        'fs.writeFileSync("started", "");',
        "setTimeout(() => process.exit(1), 30000);",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const finished = createDeferred<void>();
    const timeouts: unknown[] = [];
    execFile.mockImplementation(
      (
        file: string,
        args: string[],
        options: ProbeOptions,
        callback: (error: unknown, stdout: string, stderr: string) => void,
      ) => {
        timeouts.push(options.timeout);
        actual.execFile(
          file,
          args,
          { ...options, timeout: 2500 } as never,
          (error, stdout, stderr) => {
            callback(error, String(stdout), String(stderr));
            finished.resolve();
          },
        );
      },
    );
    expect(lookupLlamaServerCuda(command, { cwd: root })).toBeUndefined();
    await finished.promise;
    await setImmediate();
    // The command was running, with its handler installed, when the deadline came.
    expect(await fs.readFile(path.join(root, "started"), "utf8")).toBe("");
    // A failure, retried a minute later: not a "no", which would remove a written line.
    expect(lookupLlamaServerCuda(command, { cwd: root })).toBeUndefined();
    expect(timeouts).toEqual([15_000]);
  },
  20_000,
);

// The same real child, stopped by its Gateway service's retirement instead of the deadline.
// execFile hands the abort signal to spawn without killSignal, so Node's own stop is SIGTERM.
it.skipIf(process.platform === "win32")(
  "stops a retired Gateway service's running probe command with SIGKILL",
  async () => {
    const root = tempDirs.make("llama-server-probe-retired-");
    const command = path.join(root, "llama-server.mjs");
    await fs.writeFile(
      command,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        'process.once("SIGTERM", () => process.exit(0));',
        'fs.writeFileSync("started", "");',
        "setTimeout(() => process.exit(1), 30000);",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const closed = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
    execFile.mockImplementation(
      (
        file: string,
        args: string[],
        options: ProbeOptions,
        callback: (error: unknown, stdout: string, stderr: string) => void,
      ) =>
        actual
          .execFile(file, args, options as never, (error, stdout, stderr) =>
            callback(error, String(stdout), String(stderr)),
          )
          .once("close", (code, signal) => closed.resolve({ code, signal })),
    );
    const service = new AbortController();
    expect(lookupLlamaServerCuda(command, { cwd: root, signal: service.signal })).toBeUndefined();
    // The command is running, with its SIGTERM handler installed, when the service is retired.
    await vi.waitFor(() => fs.access(path.join(root, "started")), { timeout: 10_000 });
    service.abort();
    expect(await closed.promise).toEqual({ code: null, signal: "SIGKILL" });
    expect(execFile).toHaveBeenCalledTimes(1);
  },
  20_000,
);

it.each([
  ["a failure's cooldown has passed", false],
  ["the binary was replaced", true],
])(
  "ends a probe that a request starts after %s when the live Gateway service is retired",
  async (_label, replaced) => {
    const command = await createCommand();
    const root = path.dirname(command);
    const launches: ProbeOptions[] = [];
    let outcome: () => string | Promise<string> = fail;
    mockCommand((options) => {
      launches.push(options);
      return outcome();
    });
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    const service = new AbortController();
    expect(await answer(command, { cwd: root, signal: service.signal })).toBeUndefined();
    expect(launches).toHaveLength(1);
    outcome = () => new Promise<string>(() => {});
    if (replaced) {
      await fs.writeFile(command, "another custom build");
    } else {
      now.mockReturnValue(1_060_000);
    }
    // The request names the same directory another way and has no service signal.
    expect(lookupLlamaServerCuda(command, { cwd: `${root}${path.sep}.` })).toBeUndefined();
    await setImmediate();
    expect(launches.map(({ signal }) => (signal as AbortSignal).aborted)).toEqual([false, false]);
    service.abort();
    expect(launches.map(({ signal }) => (signal as AbortSignal).aborted)).toEqual([false, true]);
    // The replacement service starts over at once.
    const replacement = new AbortController();
    expect(
      lookupLlamaServerCuda(command, { cwd: root, signal: replacement.signal }),
    ).toBeUndefined();
    await setImmediate();
    expect(launches).toHaveLength(3);
    expect((launches[2]!.signal as AbortSignal).aborted).toBe(false);
  },
);

it("ends a request's probe for a command file that was missing when the live Gateway service asked", async () => {
  const command = await createCommand();
  const launches: ProbeOptions[] = [];
  mockCommand((options) => {
    launches.push(options);
    return new Promise<string>(() => {});
  });
  await fs.rm(command);
  const service = new AbortController();
  expect(lookupLlamaServerCuda(command, { signal: service.signal })).toBeUndefined();
  await fs.writeFile(command, "custom build");
  expect(lookupLlamaServerCuda(command)).toBeUndefined();
  await setImmediate();
  expect(launches).toHaveLength(1);
  service.abort();
  expect((launches[0]!.signal as AbortSignal).aborted).toBe(true);
});

it("does not end a request's later probe for a Gateway service of another launch context", async () => {
  const command = await createCommand();
  const root = path.dirname(command);
  const launches: ProbeOptions[] = [];
  mockCommand((options) => {
    launches.push(options);
    return new Promise<string>(() => {});
  });
  const service = new AbortController();
  lookupLlamaServerCuda(command, { cwd: root, env: { OTHER: "1" }, signal: service.signal });
  lookupLlamaServerCuda(command, { cwd: root });
  await setImmediate();
  service.abort();
  expect(launches.map(({ signal }) => (signal as AbortSignal).aborted)).toEqual([true, false]);
});

it.each(["began", "joined"])(
  "runs no further command once the Gateway service that %s the probe is retired",
  async (order) => {
    const command = await createCommand();
    const listing = createDeferred<string>();
    const launches: ProbeOptions[] = [];
    mockCommand((options) => {
      launches.push(options);
      return listing.promise;
    });
    const flags = () => execFile.mock.calls.map(([, args]) => args[0]);
    const service = new AbortController();
    if (order === "joined") {
      // A request began the probe; the Gateway service's start finds it running.
      expect(lookupLlamaServerCuda(command)).toBeUndefined();
    }
    expect(lookupLlamaServerCuda(command, { signal: service.signal })).toBeUndefined();
    await setImmediate();
    expect(flags()).toEqual(["--list-devices"]);
    service.abort();
    // The running command is cancelled, and one that answers all the same is not followed up.
    expect(launches.map(({ signal }) => (signal as AbortSignal).aborted)).toEqual([true]);
    listing.resolve(CUDA_LISTING);
    await setImmediate();
    expect(flags()).toEqual(["--list-devices"]);
    // The retired service starts nothing, and its replacement need not wait a minute.
    expect(lookupLlamaServerCuda(command, { signal: service.signal })).toBeUndefined();
    expect(flags()).toEqual(["--list-devices"]);
    mockCommand(() => CUDA_LISTING);
    const replacement = new AbortController();
    expect(await answer(command, { signal: replacement.signal })).toBe(true);
    expect(flags()).toEqual(["--list-devices", "--list-devices", "--help"]);
    // An answer outlives the service that asked.
    replacement.abort();
    expect(lookupLlamaServerCuda(command)).toBe(true);
  },
);

it("keeps a request's probe running when a retired Gateway service asks", async () => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING);
  const retired = new AbortController();
  retired.abort();
  expect(lookupLlamaServerCuda(command)).toBeUndefined();
  expect(lookupLlamaServerCuda(command, { signal: retired.signal })).toBeUndefined();
  await setImmediate();
  expect(lookupLlamaServerCuda(command)).toBe(true);
});

it("does not run a command that is not a file", async () => {
  mockCommand(() => CUDA_LISTING);
  const root = tempDirs.make("llama-server-probe-missing-");
  expect(await answer(path.join(root, "missing"))).toBeUndefined();
  expect(await answer(root)).toBe(false);
  expect(await answer(path.join(await createCommand(), "below-a-file"))).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
});

it("answers nothing, without throwing or probing, when the launch identity cannot be read", async () => {
  mockCommand(() => CUDA_LISTING);
  // A deleted working directory makes process.cwd() throw.
  const command = await createCommand();
  vi.spyOn(process, "cwd").mockImplementation(() => {
    throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
  });
  expect(lookupLlamaServerCuda(command)).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
});

it("never runs a relative command, which the service launcher rejects", async () => {
  mockCommand(() => CUDA_LISTING);
  // A regular file that exists relative to the current directory, so only the path rule stops it.
  const relative = path.relative(process.cwd(), await createCommand());
  expect(await answer(relative)).toBe(false);
  expect(await answer("llama-server")).toBe(false);
  expect(execFile).not.toHaveBeenCalled();
});

it.each([
  ["lists --load-mode", () => PINNED_HELP, true],
  ["predates --load-mode", () => OLD_HELP, false],
  ["names --load-mode only in prose", () => PINNED_HELP.split("\n")[0]!, false],
  ["fails", fail, undefined],
])("needs a CUDA build whose help %s", async (_label, help, expected) => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING, help);
  expect(await answer(command)).toBe(expected);
  expect(execFile.mock.calls.map(([, args, options]) => [args, options.timeout])).toEqual([
    [["--list-devices"], 15_000],
    [["--help"], 15_000],
  ]);
});

it("finds the CUDA device when a diagnostic on stderr follows a listing without a final newline", async () => {
  const command = await createCommand();
  execFile.mockImplementation(
    (
      _command: string,
      args: string[],
      _options: ProbeOptions,
      callback: (error: unknown, stdout: string, stderr: string) => void,
    ) => callback(null, args[0] === "--help" ? PINNED_HELP : CUDA_LISTING, "status: done\n"),
  );
  expect(await answer(command)).toBe(true);
});

it("does not ask for help when no CUDA device is listed", async () => {
  const command = await createCommand();
  mockCommand(() => NO_DEVICE);
  expect(await answer(command)).toBe(false);
  expect(execFile.mock.calls.map(([, args]) => args)).toEqual([["--list-devices"]]);
});

const failingCommands: [string, () => string, () => string][] = [
  ["device listing", fail, () => PINNED_HELP],
  [
    "help",
    () => CUDA_LISTING,
    () => {
      throw timedOut();
    },
  ],
];
it.each(failingCommands)(
  "retries a failed %s after a minute of elapsed time",
  async (_label, listing, help) => {
    const command = await createCommand();
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    mockCommand(listing, help);
    expect(await answer(command)).toBeUndefined();
    mockCommand(() => CUDA_LISTING);
    now.mockReturnValue(1_059_999);
    expect(await answer(command)).toBeUndefined();
    expect(probes(command)).toHaveLength(1);

    // The minute is elapsed time: the wall clock set back five minutes does not postpone the retry.
    wallClock.mockReturnValue(1_800_000_000_000 - 300_000);
    now.mockReturnValue(1_060_000);
    expect(lookupLlamaServerCuda(command)).toBeUndefined();
    expect(probes(command)).toHaveLength(2);
    await setImmediate();
    now.mockReturnValue(9_000_000);
    expect(lookupLlamaServerCuda(command)).toBe(true);
    expect(probes(command)).toHaveLength(2);
  },
);

it("schedules the next retry from the latest failure", async () => {
  const command = await createCommand();
  const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
  mockCommand(fail);
  expect(await answer(command)).toBeUndefined();
  now.mockReturnValue(1_070_000);
  expect(await answer(command)).toBeUndefined();
  expect(probes(command)).toHaveLength(2);
  now.mockReturnValue(1_129_999);
  expect(await answer(command)).toBeUndefined();
  expect(probes(command)).toHaveLength(2);
  now.mockReturnValue(1_130_000);
  expect(await answer(command)).toBeUndefined();
  expect(probes(command)).toHaveLength(3);
});

it("leaves no unhandled rejection when a command cannot be started", async () => {
  const command = await createCommand();
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    for (const failing of ["--list-devices", "--help"]) {
      execFile.mockImplementation(
        (
          _command: string,
          args: string[],
          _options: ProbeOptions,
          callback: (error: unknown, stdout: string, stderr: string) => void,
        ) => {
          if (args[0] === failing) {
            throw new Error("spawn EACCES");
          }
          callback(null, CUDA_LISTING, "");
        },
      );
      const now = vi.spyOn(performance, "now").mockReturnValue(failing === "--help" ? 2e6 : 1e6);
      expect(() => lookupLlamaServerCuda(command)).not.toThrow();
      await setImmediate();
      await setImmediate();
      expect(lookupLlamaServerCuda(command)).toBeUndefined();
      now.mockRestore();
    }
  } finally {
    process.off("unhandledRejection", unhandled);
  }
  expect(unhandled).not.toHaveBeenCalled();
  expect(probes(command)).toHaveLength(2);
});

it("runs one probe however many lookups arrive while it runs", async () => {
  const command = await createCommand();
  const listing = createDeferred<string>();
  mockCommand(() => listing.promise);
  for (let lookup = 0; lookup < 3; lookup++) {
    expect(lookupLlamaServerCuda(command)).toBeUndefined();
    await setImmediate();
  }
  expect(probes(command)).toHaveLength(1);
  listing.resolve(CUDA_LISTING);
  await setImmediate();
  expect(lookupLlamaServerCuda(command)).toBe(true);
  expect(probes(command)).toHaveLength(1);
});

it("probes in the service's working directory and environment", async () => {
  vi.stubEnv("CUDA_VISIBLE_DEVICES", "0");
  vi.stubEnv("OPENCLAW_PROBE_GATEWAY_ONLY", "kept");
  const command = await createCommand();
  const cwd = await fs.realpath(tempDirs.make("llama-server-probe-cwd-"));
  const gatewayCwd = await fs.realpath(process.cwd());
  mockCommand((options) => (options.env?.CUDA_VISIBLE_DEVICES === "-1" ? NO_DEVICE : CUDA_LISTING));
  expect(await answer(command, { cwd, env: { CUDA_VISIBLE_DEVICES: "-1" } })).toBe(false);
  expect(execFile.mock.calls[0]?.[2]).toMatchObject({
    cwd,
    env: { CUDA_VISIBLE_DEVICES: "-1", OPENCLAW_PROBE_GATEWAY_ONLY: "kept" },
  });

  // The same binary in another launch context is a separate answer, not the cached one.
  expect(await answer(command, { cwd })).toBe(true);
  expect(await answer(command)).toBe(true);
  expect(execFile.mock.calls.map(([, args, launch]) => [args[0], launch.cwd])).toEqual([
    ["--list-devices", cwd],
    ["--list-devices", cwd],
    ["--help", cwd],
    ["--list-devices", gatewayCwd],
    ["--help", gatewayCwd],
  ]);
  expect(await answer(command, { cwd })).toBe(true);
  expect(probes(command)).toHaveLength(3);
});

it("probes in the directory the launcher's working directory resolves to", async () => {
  const command = await createCommand();
  const root = await fs.realpath(tempDirs.make("llama-server-probe-link-"));
  await fs.mkdir(path.join(root, "deployment", "bin"), { recursive: true });
  await fs.symlink(path.join(root, "deployment", "bin"), path.join(root, "current"), "dir");
  mockCommand((options) =>
    options.cwd === path.join(root, "deployment") ? NO_DEVICE : CUDA_LISTING,
  );
  // The kernel follows the link before `..`, so the service starts in `deployment`, not `root`.
  expect(await answer(command, { cwd: `${path.join(root, "current")}${path.sep}..` })).toBe(false);
});

it("never combines the device listing of one build with the help of its replacement", async () => {
  const command = await createCommand();
  const built = new Date("2026-12-01T00:00:00Z");
  await fs.utimes(command, built, built);
  let replaced = false;
  mockCommand(() => {
    if (!replaced) {
      replaced = true;
      writeFileSync(command, "a newer build that accepts load modes");
    }
    return CUDA_LISTING;
  });
  expect(await answer(command)).toBeUndefined();
  await vi.waitFor(() => expect(execFile.mock.calls.at(-1)?.[1][0]).toBe("--help"));
  // The older build, which has no --load-mode, is put back.
  await fs.writeFile(command, "custom build");
  await fs.utimes(command, built, built);
  expect(lookupLlamaServerCuda(command)).toBeUndefined();
  // Help ran once, for the replacement's own probe.
  expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual([
    "--list-devices",
    "--list-devices",
    "--help",
    "--list-devices",
  ]);
});

it.each([
  ["modification time", (command: string) => utimesSync(command, new Date(), new Date())],
  [
    "size",
    (command: string, built: Date) => {
      writeFileSync(command, "custom build, longer");
      utimesSync(command, built, built);
    },
  ],
  ["removal", (command: string) => unlinkSync(command)],
] as const)(
  "does not ask for help after the binary's %s alone changed during the listing",
  async (_label, change) => {
    const command = await createCommand();
    const built = new Date("2026-12-01T00:00:00Z");
    await fs.utimes(command, built, built);
    mockCommand(() => {
      change(command, built);
      return CUDA_LISTING;
    });
    expect(lookupLlamaServerCuda(command)).toBeUndefined();
    await setImmediate();
    await setImmediate();
    expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual(["--list-devices"]);
  },
);

it("keeps a replaced build's late answer away from the new build", async () => {
  const command = await createCommand();
  const oldListing = createDeferred<string>();
  mockCommand(() => oldListing.promise);
  expect(lookupLlamaServerCuda(command)).toBeUndefined();
  await fs.writeFile(command, "custom build, now without CUDA");
  mockCommand(() => NO_DEVICE);
  expect(await answer(command)).toBe(false);
  oldListing.resolve(CUDA_LISTING);
  await setImmediate();
  expect(lookupLlamaServerCuda(command)).toBe(false);
  expect(probes(command)).toHaveLength(2);
});

it("separates equally sized builds at the same time and rejects a non-CUDA GPU", async () => {
  const cuda = await createCommand();
  const vulkan = await createCommand();
  for (const command of [cuda, vulkan]) {
    await fs.utimes(command, 1800, 1800);
  }
  mockCommand(() => CUDA_LISTING);
  expect(await answer(cuda)).toBe(true);
  mockCommand(() => "Available devices:\n  Vulkan0: Test GPU (8192 MiB, 4096 MiB free)");
  expect(await answer(vulkan)).toBe(false);
  expect(probes(vulkan)).toHaveLength(1);
});

it("reuses an answer until the binary's modification time or size changes", async () => {
  const command = await createCommand();
  const built = new Date("2026-12-01T00:00:00Z");
  await fs.utimes(command, built, built);
  let listing = NO_DEVICE;
  mockCommand(() => listing);
  expect(await answer(command)).toBe(false);
  expect(await answer(command)).toBe(false);
  expect(probes(command)).toHaveLength(1);

  listing = CUDA_LISTING;
  await fs.writeFile(command, "custom BUILD");
  await fs.utimes(command, built, new Date("2026-12-02T00:00:00Z"));
  expect(await answer(command)).toBe(true);
  expect(probes(command)).toHaveLength(2);

  listing = NO_DEVICE;
  await fs.writeFile(command, "custom build, CPU only");
  await fs.utimes(command, built, new Date("2026-12-02T00:00:00Z"));
  expect(await answer(command)).toBe(false);
  expect(await answer(command)).toBe(false);
  expect(probes(command)).toHaveLength(3);
});

it("reuses one probe for environments that differ only in key order", async () => {
  const command = await createCommand();
  mockCommand(() => NO_DEVICE);
  for (const env of [
    { OPENCLAW_PROBE_A: "1", OPENCLAW_PROBE_B: "2" },
    { OPENCLAW_PROBE_B: "2", OPENCLAW_PROBE_A: "1" },
  ]) {
    expect(await answer(command, { env })).toBe(false);
  }
  expect(await answer(command, { env: { OPENCLAW_PROBE_A: "1", OPENCLAW_PROBE_B: "3" } })).toBe(
    false,
  );
  expect(probes(command)).toHaveLength(2);
});

// llama.cpp b12774 applies /etc/llama.cpp/config.ini and then
// ${XDG_CONFIG_HOME:-$HOME/.config}/llama.cpp/config.ini before the environment and the command
// line (common/arg.cpp:738-788, common/common.cpp:1001-1015): the keys above the first section,
// [default] and [*] (common/preset.cpp:231, 339). A preset line would override them.
async function writeNativeConfig(configHome: string, contents: string) {
  await fs.mkdir(path.join(configHome, "llama.cpp"), { recursive: true });
  await fs.writeFile(path.join(configHome, "llama.cpp", "config.ini"), contents);
}

// A probe that reads a config.ini takes longer than one turn of the event loop.
async function nativeAnswer(command: string, env: NodeJS.ProcessEnv) {
  const reads = vi.spyOn(syncFs.promises, "readFile");
  const before = reads.mock.calls.length;
  lookupLlamaServerCuda(command, { env });
  await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
  await Promise.allSettled(reads.mock.results.map(({ value }) => value));
  await setImmediate();
  return lookupLlamaServerCuda(command, { env });
}

it.each([
  ["load-mode = mmap\n", false],
  ["[*]\nlm = mlock\n", false],
  ["; mine\n[default]\nLLAMA_ARG_LOAD_MODE = mmap+mlock # keep\n", false],
  ["no-mmap = true\n", false],
  ["ctx-size = 4096\n\n[other]\nload-mode = mmap\n", true],
])(
  "reads a load mode from the service's config.ini %j (answer: %s)",
  async (contents, expected) => {
    const command = await createCommand();
    mockCommand(() => CUDA_LISTING);
    const env = { XDG_CONFIG_HOME: path.join(path.dirname(command), "config") };
    await writeNativeConfig(env.XDG_CONFIG_HOME, contents);
    expect(await nativeAnswer(command, env)).toBe(expected);
  },
);

it("finds the user's config.ini under the service's HOME without XDG_CONFIG_HOME", async () => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING);
  const env = { XDG_CONFIG_HOME: "", HOME: path.dirname(command) };
  await writeNativeConfig(path.join(env.HOME, ".config"), "load-mode = mmap\n");
  expect(await nativeAnswer(command, env)).toBe(false);
});

it("reads the system config.ini", async () => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING);
  const system = "/etc/llama.cpp/config.ini";
  const exists = syncFs.existsSync;
  vi.spyOn(syncFs, "existsSync").mockImplementation((file) => file === system || exists(file));
  vi.spyOn(syncFs.promises, "readFile").mockImplementation(async (file) => {
    expect(file).toBe(system);
    return "load-mode = mmap\n";
  });
  const env = { XDG_CONFIG_HOME: path.join(path.dirname(command), "config") };
  expect(await nativeAnswer(command, env)).toBe(false);
});

it("has no answer for a config.ini that cannot be read", async () => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING);
  const env = { XDG_CONFIG_HOME: path.join(path.dirname(command), "config") };
  // A directory in the file's place: it exists, and reading it fails.
  await fs.mkdir(path.join(env.XDG_CONFIG_HOME, "llama.cpp", "config.ini"), { recursive: true });
  expect(await nativeAnswer(command, env)).toBeUndefined();
  // A failed probe, retried a minute later: not a yes that would add the line.
  expect(probes(command)).toHaveLength(1);
});

it("reads a config.ini that was added or edited since the answer", async () => {
  const command = await createCommand();
  mockCommand(() => CUDA_LISTING);
  const env = { XDG_CONFIG_HOME: path.join(path.dirname(command), "config") };
  expect(await answer(command, { env })).toBe(true);
  await writeNativeConfig(env.XDG_CONFIG_HOME, "load-mode = mmap\n");
  expect(await nativeAnswer(command, env)).toBe(false);
  await writeNativeConfig(env.XDG_CONFIG_HOME, "ctx-size = 4096\n");
  expect(await nativeAnswer(command, env)).toBe(true);
  expect(probes(command)).toHaveLength(3);
});
