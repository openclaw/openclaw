import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

import { lookupDirectIoDefault, startDirectIoProbe } from "./direct-io-default.js";
import {
  resolveManagedLlamaServerPaths,
  selectLlamaServerAsset,
  type LlamaServerAsset,
} from "./llama-server-assets.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const CUDA_LISTING = "Available devices:\n  CUDA0: NVIDIA GB10 (124608 MiB, 114741 MiB free)";
// The --help option lines of a b10809 build. The pinned b12774 prints the same --load-mode line.
const PROSE_ONLY_HELP =
  "--mlock                                 DEPRECATED in favor of `--load-mode`: force system to keep model in RAM";
const PINNED_HELP = `${PROSE_ONLY_HELP}\n-lm,   --load-mode MODE                 model loading mode (default: auto)`;
function fail(): string {
  throw new Error("exit 1");
}

let gateway = new AbortController();
afterEach(() => {
  gateway.abort();
  execFile.mockReset();
});

type ProbeOptions = { cwd?: string; signal?: AbortSignal };
type Callback = (error: unknown, stdout: string, stderr: string) => void;

// Same callback contract as node:child_process execFile, including its abort.
function mockCommand(listing: () => string | Promise<string>, help = () => PINNED_HELP) {
  execFile.mockImplementation(
    (_file: string, args: string[], options: ProbeOptions, callback: Callback) => {
      void Promise.resolve()
        .then(() => (args[0] === "--help" ? help() : listing()))
        .then(
          (output) => callback(options.signal?.aborted ? new Error("aborted") : null, output, ""),
          (error: unknown) => callback(error, "", ""),
        );
    },
  );
}

// A custom router whose service reads llama.cpp's own config.ini from the test's folder.
type Service = { command: string; cwd?: string; env: { XDG_CONFIG_HOME: string } };
async function createService(): Promise<Service> {
  const root = tempDirs.make("llama-server-probe-");
  const command = path.join(root, "llama-server");
  await fs.writeFile(command, "custom build");
  return { command, env: { XDG_CONFIG_HOME: path.join(root, "config") } };
}

const lookup = (service: Service, asset?: LlamaServerAsset, platform: NodeJS.Platform = "linux") =>
  withMockedPlatform(platform, () =>
    lookupDirectIoDefault({ command: service.command, asset, localService: service }),
  );

// The Gateway service starts the probe for its router's preset; without a preset it starts none.
function startGateway(service: Service, preset = true) {
  gateway = new AbortController();
  const localService = { ...service, args: preset ? ["--models-preset", "models.ini"] : [] };
  withMockedPlatform("linux", () =>
    startDirectIoProbe({ baseUrl: "", models: [], localService }, gateway.signal),
  );
}

// No lookup waits: this lets the probe the service started finish, then asks.
async function answer(service: Service) {
  startGateway(service);
  await setImmediate();
  return lookup(service);
}

const probes = (command: string) =>
  execFile.mock.calls.filter(([file, args]) => file === command && args[0] === "--list-devices");

const MANAGED_COMMAND = resolveManagedLlamaServerPaths(
  selectLlamaServerAsset("linux", process.arch),
).command;
it.each([
  { name: "on macOS", platform: "darwin" as const, expected: false },
  { name: "for a managed build", asset: selectLlamaServerAsset("linux", "x64"), expected: false },
  { name: "for the managed installation", command: () => MANAGED_COMMAND, expected: false },
  { name: "for a relative command", command: () => "llama-server", expected: false },
  { name: "for a directory", command: path.dirname, expected: false },
  { name: "for a missing command (mid-upgrade?)", command: (file: string) => `${file}.x` },
])(
  "answers $expected $name, without a probe",
  async ({ platform, asset, command = (file: string) => file, expected }) => {
    const created = await createService();
    const service = { ...created, command: command(created.command) };
    mockCommand(() => CUDA_LISTING);
    startGateway(service, false);
    expect(lookup(service, asset, platform)).toBe(expected);
    await setImmediate();
    expect(execFile).not.toHaveBeenCalled();
  },
);

it.each([
  ["yes for a CUDA build that lists --load-mode", () => CUDA_LISTING, () => PINNED_HELP, true],
  ["no without a CUDA device", () => "Available devices:\n  (none)", fail, false],
  ["no for --load-mode only in prose", () => CUDA_LISTING, () => PROSE_ONLY_HELP, false],
  ["nothing for a failed device listing", fail, fail, undefined],
  ["nothing for a failed help", () => CUDA_LISTING, fail, undefined],
])("answers %s, once its background probe finished", async (_label, listing, help, expected) => {
  const service = await createService();
  mockCommand(listing, help);
  startGateway(service);
  expect(lookup(service)).toBeUndefined();
  await setImmediate();
  // One probe for the service and the lookup, in the service's launch context, owned by the
  // Gateway service. The router's arguments are not part of that context.
  const launch = { timeout: 15_000, env: service.env, signal: gateway.signal };
  const call = [service.command, ["--list-devices"], launch, expect.any(Function)];
  expect(probes(service.command)).toMatchObject([call]);
  expect(lookup(service)).toBe(expected);
  // A failed probe runs again on the next lookup.
  expect(probes(service.command)).toHaveLength(expected === undefined ? 2 : 1);
});

// The real-child test below shows a running probe ending with its Gateway service.
it("starts no probe once its Gateway service has ended", async () => {
  const service = await createService();
  mockCommand(() => CUDA_LISTING);
  startGateway(service, false);
  gateway.abort();
  expect(lookup(service)).toBeUndefined();
  await setImmediate();
  expect(execFile).not.toHaveBeenCalled();
  // The next Gateway service starts over.
  expect(await answer(service)).toBe(true);
});

it("probes again when the binary's modification time or size or its launch context changes", async () => {
  const service = await createService();
  const replace = async (contents: string, modified: string) => {
    await fs.writeFile(service.command, contents);
    await fs.utimes(service.command, new Date(modified), new Date(modified));
  };
  // The first lookup after a change starts a probe; a reused answer would come back at once.
  const changed = async (next: Service) => {
    const first = lookup(next);
    await setImmediate();
    return first;
  };
  mockCommand(() => CUDA_LISTING);
  expect(await answer(service)).toBe(true);
  await replace("custom BUILD", "2026-12-02T00:00:00Z");
  expect(await changed(service)).toBeUndefined();
  await replace("custom build, CPU only", "2026-12-02T00:00:00Z");
  expect(await changed(service)).toBeUndefined();
  const root = path.dirname(service.command);
  expect(await changed({ ...service, cwd: root })).toBeUndefined();
  expect(await changed({ ...service, env: { XDG_CONFIG_HOME: root } })).toBeUndefined();
  expect(lookup(service)).toBe(true);
  expect(probes(service.command)).toHaveLength(5);
});

// llama.cpp b12774 applies /etc/llama.cpp/config.ini and then
// ${XDG_CONFIG_HOME:-$HOME/.config}/llama.cpp/config.ini, a relative path from its working
// directory, before the environment and the command line (common/arg.cpp:738-788,
// common/common.cpp:1001-1015): the keys above the first section, [default] and [*]
// (common/preset.cpp:231, 339). A preset line would override them.
it.each([
  { name: "[default]", contents: "; mine\n[default]\nlm = mmap # keep\n", expected: false },
  { name: "a relative XDG_CONFIG_HOME", contents: "mmap = 1\n", relative: true, expected: false },
  // A directory in the file's place: it exists, and reading it fails.
  { name: "an unreadable file", contents: undefined, expected: undefined },
])("reads the service's config.ini: $name", async ({ contents, relative, expected }) => {
  const created = await createService();
  const root = path.dirname(created.command);
  const service = relative
    ? { ...created, cwd: root, env: { XDG_CONFIG_HOME: "config" } }
    : created;
  const file = path.join(root, "config", "llama.cpp", "config.ini");
  await fs.mkdir(contents === undefined ? file : path.dirname(file), { recursive: true });
  if (contents !== undefined) {
    await fs.writeFile(file, contents);
  }
  mockCommand(() => CUDA_LISTING);
  expect(await answer(service)).toBe(expected);
  expect(execFile).not.toHaveBeenCalled();
});

// A real child that ignores the abort's SIGTERM. Node cancels execFile's timeout on an abort.
it.skipIf(process.platform === "win32")(
  "stops a running probe command with SIGKILL when its Gateway service stops",
  async () => {
    const service = await createService();
    const root = path.dirname(service.command);
    const command = path.join(root, "llama-server.mjs");
    const child = [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      'process.on("SIGTERM", () => {});',
      'fs.writeFileSync("started", "");',
      "setTimeout(() => process.exit(1), 8000);",
    ];
    await fs.writeFile(command, `${child.join("\n")}\n`, { mode: 0o755 });
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const closed = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
    execFile.mockImplementation(
      (file: string, args: string[], options: ProbeOptions, callback: Callback) =>
        actual
          .execFile(file, args, options as never, (error, stdout, stderr) =>
            callback(error, String(stdout), String(stderr)),
          )
          .once("close", (code, signal) => closed.resolve({ code, signal })),
    );
    startGateway({ ...service, command, cwd: root });
    await vi.waitFor(() => fs.access(path.join(root, "started")), { timeout: 10_000 });
    gateway.abort();
    expect(await closed.promise).toEqual({ code: null, signal: "SIGKILL" });
  },
  20_000,
);
