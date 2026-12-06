import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  checkRetainedUpdateRuntimesPending,
  prepareRetainedUpdateRuntimeCleanup,
} from "../commands/doctor-retained-runtime.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import * as containerEnvironment from "../infra/container-environment.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import * as processArgv from "../infra/gateway-process-argv.js";
import type { inspectOtherOpenClawProcesses } from "../infra/openclaw-process-census.js";
import {
  resolvePackageActivationAnchor,
  resolvePackageActivationJournalPath,
} from "../infra/package-update-activation-paths.js";
import * as processGroups from "../process/supervisor/service-child-group-ownership.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import {
  createDoctorRuntimeProjection,
  doctorRuntimeProjectedPath as projectedPath,
} from "./doctor-health-contributions.test-support.js";

const mocks = vi.hoisted(() => ({
  note: vi.fn(),
  packageRoots: vi.fn<() => string[]>(),
  census: vi.fn<typeof inspectOtherOpenClawProcesses>(),
  serviceCommand: vi.fn<() => Promise<GatewayServiceCommandConfig | null>>(),
}));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: mocks.note }));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: mocks.serviceCommand }),
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRootsSync: mocks.packageRoots,
}));
vi.mock("../infra/openclaw-process-census.js", () => ({
  inspectOtherOpenClawProcesses: mocks.census,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
let parent: string;
let packageRoot: string;

beforeEach(() => {
  parent = fs.realpathSync(dirs.make("doctor-retained-runtime-"));
  packageRoot = path.join(parent, "checkout");
  fs.mkdirSync(packageRoot);
  fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
  mocks.packageRoots.mockReturnValue([packageRoot]);
  mocks.census.mockReturnValue({ pids: [] });
  mocks.serviceCommand.mockResolvedValue(null);
  vi.spyOn(os, "tmpdir").mockReturnValue(parent);
});

afterEach(() => {
  vi.restoreAllMocks();
  mocks.note.mockClear();
  mocks.packageRoots.mockReset();
  mocks.census.mockReset();
  mocks.serviceCommand.mockReset();
});

function projection(suffix: string, root = parent): string {
  return createDoctorRuntimeProjection(root, packageRoot, suffix);
}

const shippedRetainedRoot = () => path.join(parent, "pnpm/global/5/previous/node_modules/openclaw");

/** A runtime as updaters through 2026.11.10 leave it: no owner.json, its file list and native gate. */
function shippedRuntime(suffix: string): string {
  const directory = path.join(parent, `openclaw-update-runtime-${suffix}`);
  // The installation that retained it is gone: pnpm installs each update into a new directory.
  const retainedRoot = shippedRetainedRoot();
  const projected = projectedPath(directory, retainedRoot);
  fs.mkdirSync(path.join(projected, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(projected, "package.json"),
    '{"name":"openclaw","version":"2026.11.9"}',
  );
  fs.writeFileSync(path.join(projected, "dist/index.js"), "export {};");
  fs.writeFileSync(
    path.join(directory, "retained-files.json"),
    JSON.stringify(["package.json", "dist/index.js"].map((file) => path.join(retainedRoot, file))),
  );
  fs.writeFileSync(path.join(directory, "update-native-gate.mjs"), "await main();");
  return directory;
}

const doctorEnv = () => ({
  HOME: parent,
  OPENCLAW_HOME: parent,
  OPENCLAW_STATE_DIR: path.join(parent, "state"),
  OPENCLAW_UPDATE_IN_PROGRESS: "1",
  TMPDIR: path.join(parent, "shell-tmp"),
});

/** Doctor's pending decision; it must not remove or report anything itself. */
async function decidePending() {
  const pending = await checkRetainedUpdateRuntimesPending(doctorEnv());
  expect(mocks.census).not.toHaveBeenCalled();
  return pending;
}

async function runDoctor(repair: boolean, maintenance = true): Promise<string> {
  const env = doctorEnv();
  const run = async () => (await prepareRetainedUpdateRuntimeCleanup(env))(repair);
  if (maintenance) {
    const lock = await acquireGatewayLock({
      env,
      role: "sqlite-maintenance",
      allowInTests: true,
    });
    if (!lock) {
      throw new Error("Expected Gateway maintenance ownership");
    }
    try {
      await lock.run(run);
    } finally {
      await lock.release();
    }
  } else {
    await run();
  }
  return mocks.note.mock.calls.map(([message]) => String(message)).join("\n");
}

it.each(["checkout", "command TMPDIR", "managed TEMP", "service unavailable", "missing manifest"])(
  "Doctor reports and reclaims an abandoned projection and its hardlinks (%s)",
  async (source) => {
    const serviceTmp = path.join(parent, "service-tmp");
    const abandoned = projection(
      "Old001",
      source === "command TMPDIR" || source === "managed TEMP" ? serviceTmp : parent,
    );
    if (source === "command TMPDIR") {
      mocks.serviceCommand.mockResolvedValue({
        programArguments: [],
        environment: { TMPDIR: serviceTmp },
      });
    } else if (source === "managed TEMP") {
      mocks.serviceCommand.mockResolvedValue({
        programArguments: [],
        managedDefinition: {
          programArguments: [],
          workingDirectory: parent,
          environment: { TEMP: "service-tmp" },
        },
      });
    } else if (source === "service unavailable") {
      mocks.serviceCommand.mockRejectedValue(new Error("fixture service inspection unavailable"));
    } else if (source === "missing manifest") {
      fs.unlinkSync(path.join(packageRoot, "package.json"));
    }
    const manifest = path.join(packageRoot, "extensions/discord/openclaw.plugin.json");
    const retainedManifest = projectedPath(abandoned, manifest);
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.mkdirSync(path.dirname(retainedManifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ id: "discord" }));
    fs.linkSync(manifest, retainedManifest);
    await expect(decidePending()).resolves.toBe("work");
    const preview = await runDoctor(false);
    expect(fs.existsSync(abandoned)).toBe(true);
    expect(fs.statSync(manifest).nlink).toBe(2);
    mocks.note.mockClear();
    const output = await runDoctor(true);
    expect(fs.existsSync(abandoned)).toBe(false);
    await expect(checkRetainedUpdateRuntimesPending(doctorEnv())).resolves.toBe("none");
    expect(fs.statSync(manifest).nlink).toBe(1);
    expect(fs.readFileSync(manifest, "utf8")).toBe('{"id":"discord"}');
    expect(preview).toContain("openclaw doctor --fix");
    expect(preview).toContain(`Runtime retained at ${abandoned}:`);
    expect(output).toContain(`Removed abandoned updater runtime: ${abandoned}`);
    if (source === "service unavailable") {
      expect(output).toContain("Could not inspect the managed service temporary directory");
      expect(output).toContain("fixture service inspection unavailable");
    }
  },
);

it("Doctor does not search unrelated checkout ancestors", async () => {
  const original = packageRoot;
  packageRoot = path.join(parent, "group/inner/checkout");
  fs.mkdirSync(path.dirname(packageRoot), { recursive: true });
  fs.renameSync(original, packageRoot);
  mocks.packageRoots.mockReturnValue([packageRoot]);
  const directory = projection("Else01", path.join(parent, "group"));
  const output = await runDoctor(true);
  expect(fs.existsSync(directory)).toBe(true);
  expect(output).not.toContain(directory);
});

it("Doctor scopes holders to each runtime and reports unknown custody once", async () => {
  const held = projection("Held01");
  const free = projection("Free01");
  const warning = "Could not verify runtime custody for PID 4242: working directory is unavailable";
  mocks.census.mockReturnValue({ pids: [4242], warnings: [warning] });
  expect((await runDoctor(true)).split(warning)).toHaveLength(2);
  expect(fs.existsSync(held)).toBe(true);
  expect(fs.existsSync(free)).toBe(true);
  mocks.note.mockClear();
  mocks.census.mockImplementation((directory) => ({ pids: directory === held ? [4243] : [] }));
  const output = await runDoctor(true);
  expect(fs.existsSync(held)).toBe(true);
  expect(fs.existsSync(free)).toBe(false);
  expect(output).toContain(`Removed abandoned updater runtime: ${free}`);
});

it.each(["system helper", "foreign Node runtime"])(
  "Doctor reclaims an abandoned runtime despite an unrelated %s with unreadable cwd",
  async (helper) => {
    const held = projection("Held01");
    const free = projection("Free01");
    const foreignPid = process.pid + 1;
    const portalPid = process.pid + 2;
    const holderPid = process.pid + 3;
    const actual = await vi.importActual<typeof import("../infra/openclaw-process-census.js")>(
      "../infra/openclaw-process-census.js",
    );
    mocks.census.mockImplementation(actual.inspectOtherOpenClawProcesses);
    mockProcessPlatform("linux");
    vi.spyOn(containerEnvironment, "isContainerEnvironment").mockReturnValue(false);
    vi.spyOn(processGroups, "readProcessGroupMembers").mockImplementation(function* () {
      for (const [pid, argv] of [
        [process.pid, ["openclaw-doctor"]],
        [
          foreignPid,
          helper === "foreign Node runtime"
            ? ["node", "/app/server/index.mjs"]
            : ["/usr/bin/gpg-agent", "--supervised"],
        ],
        [portalPid, ["/usr/bin/fusermount3", "-o", "subtype=portal"]],
        [holderPid, ["/bin/sleep", "600"]],
      ] as const) {
        yield {
          pid,
          pgid: process.pid,
          state: "S",
          command: {
            ppid: 0,
            argv: [...argv],
            uid: pid === foreignPid ? (process.getuid?.() === 0 ? 2000 : 0) : process.getuid?.(),
          },
        };
      }
    });
    vi.spyOn(processArgv, "readProcessWorkingDirectories").mockReturnValue(
      new Map([
        [process.pid, parent],
        [holderPid, held],
      ]),
    );
    const readFile = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (args[0] === `/proc/${foreignPid}/environ`) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return readFile(...args);
    });
    const output = await runDoctor(true);
    expect(fs.existsSync(free)).toBe(false);
    expect(fs.existsSync(held)).toBe(true);
    expect(output).toContain(`Removed abandoned updater runtime: ${free}`);
    expect(output).toContain(`PIDs: ${holderPid}`);
    expect(output).not.toContain(String(foreignPid));
    expect(output).not.toContain(String(portalPid));
  },
);

it.each([
  ["Gateway", "current", ["openclaw-gateway"], true],
  ["title-erased CLI that may be its updater", "current", ["openclaw"], false],
  ["Gateway", "shipped", ["openclaw-gateway"], true],
  ["title-erased CLI that may be its updater", "shipped", ["openclaw"], false],
] as const)("Doctor with a live %s (%s runtime)", async (_name, kind, argv, reclaimed) => {
  const runtime = kind === "current" ? projection("Gate01") : shippedRuntime("Gate02");
  const holderPid = process.pid + 1;
  const actual = await vi.importActual<typeof import("../infra/openclaw-process-census.js")>(
    "../infra/openclaw-process-census.js",
  );
  mocks.census.mockImplementation(actual.inspectOtherOpenClawProcesses);
  mockProcessPlatform("linux");
  vi.spyOn(containerEnvironment, "isContainerEnvironment").mockReturnValue(false);
  vi.spyOn(processGroups, "readProcessGroupMembers").mockImplementation(function* () {
    for (const [pid, command] of [
      [process.pid, ["openclaw-doctor"]],
      [holderPid, argv],
    ] as const) {
      yield { pid, pgid: process.pid, state: "S", command: { ppid: 0, argv: [...command] } };
    }
  });
  vi.spyOn(processArgv, "readProcessWorkingDirectories").mockReturnValue(
    new Map([
      [process.pid, parent],
      [holderPid, "/"],
    ]),
  );
  const output = await runDoctor(true);
  expect(fs.existsSync(runtime)).toBe(!reclaimed);
  expect(output).toContain(
    reclaimed ? `Removed abandoned updater runtime: ${runtime}` : `PIDs: ${holderPid}`,
  );
});

it("Doctor reclaims an npm-prefix runtime and releases its activation journal hardlink", async () => {
  const installed = path.join(parent, "prefix/lib/node_modules/openclaw");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.renameSync(packageRoot, installed);
  packageRoot = installed;
  mocks.packageRoots.mockReturnValue([packageRoot]);
  const abandoned = projection("Npm001", path.join(parent, "prefix/lib"));
  const journal = resolvePackageActivationJournalPath(resolvePackageActivationAnchor(packageRoot));
  fs.mkdirSync(path.dirname(journal), { mode: 0o700 });
  fs.writeFileSync(journal, "activation recovery evidence", { mode: 0o600 });
  const retainedJournal = projectedPath(abandoned, journal);
  fs.mkdirSync(path.dirname(retainedJournal), { recursive: true });
  fs.linkSync(journal, retainedJournal);
  expect(fs.statSync(journal).nlink).toBe(2);
  expect(await runDoctor(false)).toContain(`Runtime retained at ${abandoned}:`);
  expect(fs.statSync(journal).nlink).toBe(2);
  expect(await runDoctor(true)).toContain(`Removed abandoned updater runtime: ${abandoned}`);
  expect(fs.existsSync(abandoned)).toBe(false);
  expect(fs.statSync(journal).nlink).toBe(1);
  expect(fs.readFileSync(journal, "utf8")).toBe("activation recovery evidence");
});

it.each([
  ["Doctor does not hold Gateway maintenance", false, { pids: [] }, false],
  ["PIDs: 4242", true, { pids: [4242] }, false],
  ["fixture census unavailable", true, { error: "fixture census unavailable" }, false],
  ["the creating update still owns this runtime", true, { pids: [] }, true],
] as const)(
  "Doctor preserves a projection when %s",
  async (reason, maintenance, census, creator) => {
    const directory = projection("Old002");
    mocks.census.mockReturnValue("error" in census ? census : { pids: [...census.pids] });
    const { registerRetainedUpdateRuntime } = await import("../infra/temp-artifact-cleanup.js");
    const release = creator ? registerRetainedUpdateRuntime(directory) : undefined;
    try {
      const output = await runDoctor(true, maintenance);
      expect(fs.existsSync(directory)).toBe(true);
      expect(output).toContain(`Runtime retained at ${directory}:`);
      expect(output).toContain(reason);
      if (creator) {
        expect(output).toContain(`Runtime retained at ${directory}: ${reason}`);
      }
      expect(output).not.toContain("Removed abandoned updater runtime");
    } finally {
      release?.();
    }
  },
);

it("Doctor preserves unmarked directories and symbolic-link targets", async () => {
  const foreign = path.join(parent, "openclaw-update-runtime-Odd001");
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, "operator-data"), "preserve");
  const link = path.join(parent, "openclaw-update-runtime-Link01");
  fs.symlinkSync(packageRoot, link, process.platform === "win32" ? "junction" : "dir");
  await expect(decidePending()).resolves.toBe("none");
  const output = await runDoctor(true);
  expect(fs.readFileSync(path.join(foreign, "operator-data"), "utf8")).toBe("preserve");
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(output).toContain(`Runtime retained at ${foreign}: ${notAnUpdaterRuntime}`);
  expect(output).toContain("directory ownership is unknown");
});

const notAnUpdaterRuntime =
  "it does not match a runtime an OpenClaw updater created, so it is kept";

it.each([
  ["the installation moved", () => {}],
  [
    "an operator file sits beside it",
    (directory: string) => fs.writeFileSync(path.join(directory, "notes.txt"), "preserve"),
  ],
  [
    "its file list names another package",
    (directory: string) =>
      fs.writeFileSync(
        path.join(directory, "retained-files.json"),
        JSON.stringify([
          path.join(parent, "pnpm/global/5/previous/node_modules/other/package.json"),
        ]),
      ),
  ],
  [
    "its file list leaves the tree",
    (directory: string) =>
      fs.writeFileSync(
        path.join(directory, "retained-files.json"),
        JSON.stringify([`${parent}/pnpm/../../package.json`]),
      ),
  ],
  [
    "its tree is a symbolic link",
    (directory: string) => {
      const outside = path.join(parent, "outside-tree");
      fs.renameSync(path.join(directory, "tree"), outside);
      fs.symlinkSync(
        outside,
        path.join(directory, "tree"),
        process.platform === "win32" ? "junction" : "dir",
      );
    },
  ],
])("Doctor and a shipped updater's runtime when %s", async (condition, alter) => {
  const directory = shippedRuntime("Ship01");
  alter(directory);
  // Read through tree/, so a symbolic link's target counts too.
  const retained = () =>
    fs.readFileSync(
      projectedPath(directory, path.join(shippedRetainedRoot(), "package.json")),
      "utf8",
    );
  await expect(decidePending()).resolves.toBe(
    condition === "the installation moved" ? "work" : "none",
  );
  const preview = await runDoctor(false);
  expect(retained()).toContain("openclaw");
  mocks.note.mockClear();
  const output = await runDoctor(true);
  if (condition === "the installation moved") {
    expect(preview).toContain(`Runtime retained at ${directory}: run \`openclaw doctor --fix\``);
    expect(output).toContain(`Removed abandoned updater runtime: ${directory}`);
    expect(fs.existsSync(directory)).toBe(false);
    return;
  }
  expect(output).toContain(`Runtime retained at ${directory}: ${notAnUpdaterRuntime}`);
  expect(output).not.toContain("Removed abandoned updater runtime");
  expect(fs.readdirSync(directory).toSorted()).toEqual(
    [
      "retained-files.json",
      "tree",
      "update-native-gate.mjs",
      ...(condition === "an operator file sits beside it" ? ["notes.txt"] : []),
    ].toSorted(),
  );
  expect(retained()).toContain("openclaw");
});

it("Doctor warns instead of resolving service TMP against the shell cwd", async () => {
  mocks.serviceCommand.mockResolvedValue({
    programArguments: [],
    workingDirectory: "relative-service-cwd",
    environment: { TMP: "relative-scratch" },
  });
  expect(await runDoctor(true)).toContain("relative TMP without an absolute working directory");
});

it.each(["abandoned", "symlink", "bounded"])(
  "Doctor recognizes a legacy pnpm projection after the installed version changes (%s)",
  async (condition) => {
    const store = path.join(parent, "node_modules/.pnpm");
    const oldRoot = path.join(store, "openclaw@2026.9.5/node_modules/openclaw");
    fs.mkdirSync(path.dirname(oldRoot), { recursive: true });
    fs.renameSync(packageRoot, oldRoot);
    packageRoot = oldRoot;
    const directory = projection("Pnpm01");
    fs.rmSync(oldRoot, { recursive: true });
    packageRoot = path.join(store, "openclaw@2026.9.7/node_modules/openclaw");
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
    mocks.packageRoots.mockReturnValue([packageRoot]);
    if (condition === "symlink") {
      const projectedStore = projectedPath(directory, store);
      const external = path.join(parent, "foreign-projection");
      fs.renameSync(projectedStore, external);
      fs.symlinkSync(external, projectedStore, process.platform === "win32" ? "junction" : "dir");
    }
    if (condition === "bounded") {
      const projectedStore = projectedPath(directory, store);
      fs.rmSync(path.join(projectedStore, "openclaw@2026.9.5"), { recursive: true });
      fs.mkdirSync(path.join(projectedStore, "unrelated-dependency"));
      const [entry] = fs.readdirSync(projectedStore, { withFileTypes: true });
      if (!entry) {
        throw new Error("expected a projected store entry");
      }
      const opendir = fsPromises.opendir.bind(fsPromises);
      vi.spyOn(fsPromises, "opendir").mockImplementation(async (...args) => {
        const handle = await opendir(...args);
        if (String(args[0]) === projectedStore) {
          vi.spyOn(handle, Symbol.asyncIterator).mockImplementation(
            async function* (): AsyncGenerator<fs.Dirent, undefined> {
              try {
                for (let index = 0; index < 4097; index++) {
                  yield entry;
                }
              } finally {
                await handle.close();
              }
            },
          );
        }
        return handle;
      });
    }
    const preview = await runDoctor(false);
    expect(fs.existsSync(directory)).toBe(true);
    if (condition === "abandoned") {
      expect(preview).toContain("openclaw doctor --fix");
    }
    mocks.note.mockClear();
    const output = await runDoctor(true);
    expect(fs.existsSync(directory)).toBe(condition !== "abandoned");
    expect(output).toContain(
      condition === "abandoned"
        ? `Removed abandoned updater runtime: ${directory}`
        : condition === "bounded"
          ? "exceeds the bounded lookup"
          : notAnUpdaterRuntime,
    );
  },
);

it.each([
  { scratch: "\\scratch", workingDirectory: "C:\\service", expected: "C:\\scratch" },
  { scratch: "C:scratch", workingDirectory: "C:\\service", expected: "C:\\service\\scratch" },
  { scratch: "D:scratch", workingDirectory: "C:\\service", expected: undefined },
])(
  "Doctor resolves the service's mixed-case Windows Temp without shell drive fallback ($scratch)",
  async ({ scratch, workingDirectory, expected }) => {
    const { inspectDoctorTemporaryDirectories } =
      await import("../commands/doctor/shared/temporary-directories.js");
    mocks.serviceCommand.mockResolvedValue({
      programArguments: [],
      workingDirectory,
      environment: { Temp: scratch },
    });
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const result = await inspectDoctorTemporaryDirectories({ HOME: parent, TMPDIR: "Z:\\shell" });
    if (expected) {
      expect(result.directories).toContain(expected);
      expect(result.warnings).toEqual([]);
    } else {
      expect(result.directories.some((directory) => /^[dD]:/u.test(directory))).toBe(false);
      expect(result.warnings.join("\n")).toContain(
        "relative TEMP without an absolute working directory",
      );
    }
  },
);
