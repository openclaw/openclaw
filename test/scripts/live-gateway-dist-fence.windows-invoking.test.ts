import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import * as inventory from "../../src/daemon/inspect.js";
import { readManagedGatewayBindingState } from "../../src/daemon/managed-gateway-bindings.js";
import * as definitionSession from "../../src/daemon/schtasks-definition-session.js";
import { resolveStartupEntryPath } from "../../src/daemon/schtasks-layout.js";
import * as taskProcess from "../../src/daemon/schtasks-process.js";
import type { ScheduledTaskSnapshot } from "../../src/daemon/schtasks-state-probe.js";
import * as service from "../../src/daemon/service.js";
import * as lock from "../../src/infra/gateway-lock.js";
import * as roots from "../../src/infra/windows-install-roots.js";
import { withTestDir } from "../../src/test-helpers/temp-dir.js";
import { withMockedPlatform } from "../../src/test-utils/vitest-spies.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

const nativeResult = (status: number, stdout: string) => ({
  pid: 1,
  status,
  stdout,
  stderr: "",
  output: [null, stdout, ""],
  signal: null,
});

function namedSession(opening: ScheduledTaskSnapshot[], closing = opening) {
  const readClosing = vi.fn(async () => closing);
  const connection = { tasks: opening, readClosing, [Symbol.asyncDispose]: vi.fn(async () => {}) };
  const open = vi
    .spyOn(definitionSession, "openScheduledTaskDefinitionSession")
    .mockResolvedValue(connection);
  return { open, readClosing, connection };
}

it.each([
  "absent",
  "absent percent directory",
  "absent backslash UNC",
  "absent forward UNC",
  "absent mixed UNC",
  "orphan forward UNC",
  "incomplete forward UNC",
  "slash-root relative",
  "drive-relative",
  "orphan percent Startup file",
  "task denied",
  "launcher denied",
  "drive-root relative",
  "incomplete UNC",
  "quoted script",
  "orphan script",
  "orphan cmd",
  "orphan vbs",
  "task appeared",
  "detached owner",
  "unreadable owner",
  "queued sibling",
] as const)("strict Windows build checks the invoking Gateway: %s", async (scenario) => {
  await withTestDir({ prefix: "gateway-invoking-" }, async (directory) => {
    const selected = "Synthetic\\Review";
    const percent =
      scenario === "absent percent directory" || scenario === "orphan percent Startup file";
    const startupDirectory = percent ? path.join(directory, "QA%Team") : directory;
    if (percent) {
      await fs.mkdir(startupDirectory);
    }
    const selectors = new Map<string, string>([
      ["absent backslash UNC", "\\\\server\\qa\\selected.cmd"],
      ["absent forward UNC", "//server/qa/selected.cmd"],
      ["absent mixed UNC", "\\\\server/qa\\selected.cmd"],
      ["orphan forward UNC", "//server/qa/selected.cmd"],
      ["incomplete UNC", "\\\\server"],
      ["incomplete forward UNC", "//server"],
      ["drive-root relative", "\\selected.cmd"],
      ["slash-root relative", "/selected.cmd"],
      ["drive-relative", "C:selected.cmd"],
      ["quoted script", 'C:\\Synthetic\\"selected".cmd'],
    ]);
    const env = {
      HOME: directory,
      USERPROFILE: directory,
      APPDATA: percent ? "C:\\Users\\QA%Team\\AppData\\Roaming" : "C:\\Synthetic\\Roaming",
      OPENCLAW_WINDOWS_TASK_NAME: selected,
      OPENCLAW_STATE_DIR: path.join(directory, "state"),
      OPENCLAW_TASK_SCRIPT: selectors.get(scenario) ?? "C:\\Synthetic\\selected.cmd",
    };
    const startupCmd = resolveStartupEntryPath(env, "cmd");
    const startupVbs = resolveStartupEntryPath(env, "vbs");
    const files = new Map([
      [env.OPENCLAW_TASK_SCRIPT, path.join(directory, "selected.cmd")],
      [startupCmd, path.join(startupDirectory, "login.cmd")],
      [startupVbs, path.join(startupDirectory, "login.vbs")],
    ]);
    const lookup = namedSession(
      [],
      scenario === "task appeared" ? [{ taskPath: selected, state: 2 }] : [],
    );
    if (scenario === "task denied") {
      lookup.open.mockRejectedValue(new Error("Task definition access denied."));
    }
    vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
    const lstat = fs.lstat.bind(fs);
    const paths = vi.spyOn(fs, "lstat").mockImplementation((...args) => {
      if (scenario === "launcher denied" && args[0] === env.OPENCLAW_TASK_SCRIPT) {
        return Promise.reject(Object.assign(new Error("unreadable"), { code: "EACCES" }));
      }
      const [file, options] = args;
      return lstat(typeof file === "string" ? (files.get(file) ?? file) : file, options);
    });
    const owner = vi.spyOn(lock, "readActiveGatewayLockIdentity");
    if (scenario === "detached owner") {
      owner.mockResolvedValue({ pid: 123, port: 18789, createdAt: "2026-01-01T00:00:00Z" });
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    const orphan =
      scenario === "orphan script" || scenario === "orphan forward UNC"
        ? env.OPENCLAW_TASK_SCRIPT
        : scenario === "orphan cmd"
          ? startupCmd
          : scenario === "orphan vbs" || scenario === "orphan percent Startup file"
            ? startupVbs
            : undefined;
    if (orphan) {
      await fs.writeFile(files.get(orphan)!, "unknown launcher");
    }
    const sibling = "SyntheticSibling";
    vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
      services:
        scenario === "queued sibling"
          ? [
              {
                platform: "win32",
                scope: "system",
                label: sibling,
                detail: "",
                windowsProfile: "sibling",
              },
            ]
          : [],
      errors: [],
    });
    const entry = path.join(directory, "dist", "index.js");
    await fs.mkdir(path.dirname(entry));
    await fs.writeFile(entry, "");
    await fs.writeFile(path.join(directory, "package.json"), '{"name":"openclaw"}');
    const full = vi
      .spyOn(service, "readGatewayServiceState")
      .mockImplementation(async (_adapter, args = {}) => {
        const installed =
          args.env?.OPENCLAW_WINDOWS_TASK_NAME === sibling || scenario === "task appeared";
        return {
          installed,
          running: false,
          env: args.env ?? {},
          command: installed ? { programArguments: [process.execPath, entry, "gateway"] } : null,
          loadState: { status: installed ? "loaded" : "not-loaded" },
          runtime: installed ? { status: "unknown", state: "Queued" } : { status: "stopped" },
        };
      });
    const result = await withMockedPlatform("win32", async () => {
      if (scenario === "unreadable owner") {
        const ownerPath = lock.resolveGatewayLockPaths(env).ownerLockPath;
        await fs.mkdir(path.dirname(ownerPath), { recursive: true });
        await fs.writeFile(ownerPath, "invalid");
      }
      return resolveLiveManagedGatewayDistFence(directory, { env, requireVerified: true });
    });
    const absent = scenario.startsWith("absent");
    expect(result.refuse).toBe(!absent);
    expect(lookup.open).toHaveBeenCalledExactlyOnceWith(expect.any(Number), selected);
    const firstReadOnly =
      scenario === "task denied" ||
      scenario === "launcher denied" ||
      scenario === "drive-root relative" ||
      scenario === "incomplete UNC" ||
      scenario === "incomplete forward UNC" ||
      scenario === "slash-root relative" ||
      scenario === "drive-relative" ||
      scenario === "quoted script";
    expect(lookup.readClosing).toHaveBeenCalledTimes(firstReadOnly ? 0 : 1);
    if (firstReadOnly && scenario !== "launcher denied" && scenario !== "task denied") {
      expect(paths.mock.calls.map(([pathname]) => pathname)).not.toContain(
        env.OPENCLAW_TASK_SCRIPT,
      );
    }
    if (absent) {
      expect(paths.mock.calls.map(([pathname]) => pathname)).toEqual(
        expect.arrayContaining([env.OPENCLAW_TASK_SCRIPT, startupCmd, startupVbs]),
      );
      expect(owner).toHaveBeenCalledWith(
        expect.objectContaining({ env, includeEmbedded: true, requireInspection: true }),
      );
    }
    expect(full).toHaveBeenCalledTimes(
      orphan || scenario === "queued sibling" || scenario === "task appeared" ? 1 : 0,
    );
    if (scenario === "queued sibling" || scenario === "task appeared") {
      expect(result).toMatchObject({
        message: expect.stringContaining("still using overlapping build outputs"),
      });
    }
  });
});

it.each(["selected", "different", "percent executable", "forward UNC executable"] as const)(
  "uses the fresh named Scheduler observation for a %s installed command",
  async (registration) => {
    await withMockedPlatform("win32", async () => {
      const name = "Primary Gateway";
      const exe =
        registration === "percent executable"
          ? "C:\\%GATEWAY%\\openclaw.exe"
          : registration === "forward UNC executable"
            ? "//server/qa/openclaw.exe"
            : "C:\\Other\\openclaw.exe";
      const env = { OPENCLAW_WINDOWS_TASK_NAME: name };
      const lookup = namedSession([
        {
          taskPath: registration === "different" ? "Another Task" : name,
          state: 3,
          actions: [{ type: 0, path: exe, arguments: "gateway run", workingDirectory: "" }],
        },
      ]);
      vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
      const installed = vi.fn(async () => true);
      const loaded = vi.fn(async () => true);
      const runtime = vi.fn(async () => ({ status: "stopped" as const }));
      vi.spyOn(service, "resolveGatewayService").mockReturnValue({
        ...service.resolveGatewayService(),
        hasInstalledDefinition: installed,
        isLoaded: loaded,
        readRuntime: runtime,
      });
      const state = readManagedGatewayBindingState({ env }, { verifyWindowsInvokingAbsence: true });
      if (registration === "selected") {
        await expect(state).resolves.toMatchObject({
          command: { programArguments: [exe, "gateway", "run"] },
          installed: true,
          loadState: { status: "loaded" },
          runtime: { status: "stopped" },
        });
        expect(installed).not.toHaveBeenCalled();
        for (const operation of [loaded, runtime]) {
          expect(operation).toHaveBeenCalledOnce();
        }
      } else {
        await expect(state).rejects.toThrow();
        for (const operation of [installed, loaded, runtime]) {
          expect(operation).not.toHaveBeenCalled();
        }
      }
      expect(lookup.open).toHaveBeenCalledExactlyOnceWith(expect.any(Number), name);
      expect(lookup.readClosing).toHaveBeenCalledOnce();
    });
  },
);

it.each([
  { latency: 1, budget: undefined, start: 0, clock: "whole" },
  { latency: 31_000, budget: undefined, start: 0, clock: "whole" },
  { latency: 31_000, budget: 60_000, start: 0, clock: "whole" },
  { latency: 31_000, budget: 60_000, start: 0.00008, clock: "fractional" },
  { latency: 31_000, budget: 120_000, start: 0, clock: "whole" },
])(
  "reads installed invoking load and runtime with $latency ms native connections, budget $budget and $clock clock origin $start",
  async ({ latency, budget, start }) => {
    await withMockedPlatform("win32", async () => {
      const name = "Primary Gateway";
      const exe = "C:\\Other\\openclaw.exe";
      const env = { OPENCLAW_WINDOWS_TASK_NAME: name };
      const query = vi.mocked(spawnSync);
      query.mockReset();
      const row = {
        taskPath: name,
        state: 3,
        actions: [{ type: 0, path: exe, arguments: "gateway run", workingDirectory: "" }],
      };
      const registration = nativeResult(0, JSON.stringify(row));
      const lookup = namedSession([row]);
      const reads: string[] = [];
      let elapsed = start;
      const nativeTimeouts: number[] = [];
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      lookup.open.mockImplementation(async () => {
        elapsed += latency;
        return lookup.connection;
      });
      query.mockImplementation((_exe, argv, opts) => {
        const script = Buffer.from(String(argv?.at(-1)), "base64").toString("utf16le");
        if (
          !script.includes("$service.Connect()") ||
          !script.includes(Buffer.from(name).toString("base64"))
        ) {
          throw new Error("Unexpected native query");
        }
        reads.push(name);
        const nativeTimeout = opts?.timeout ?? 60_000;
        nativeTimeouts.push(nativeTimeout);
        elapsed += Math.min(nativeTimeout, latency);
        if (nativeTimeout < latency) {
          throw Object.assign(new Error("connection timed out"), { code: "ETIMEDOUT" });
        }
        return registration;
      });
      vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
      const processRead = vi
        .spyOn(taskProcess, "readBoundedScheduledTaskProcess")
        .mockResolvedValue({
          command: { programArguments: [exe, "gateway", "run"] },
          port: 18789,
          pid: null,
        });
      const owner = vi.spyOn(lock, "readActiveGatewayLockIdentity").mockResolvedValue(undefined);
      const state = readManagedGatewayBindingState(
        { env },
        { verifyWindowsInvokingAbsence: true, timeoutMs: budget },
      );
      if (budget === 60_000) {
        await expect(state).rejects.toThrow();
        expect(lookup.open).toHaveBeenCalledOnce();
        // Native timeouts round down to whole milliseconds. This fractional
        // origin leaves exactly one millisecond for a final bounded probe.
        expect(nativeTimeouts).toEqual(start === 0 ? [29_000] : [28_999, 1]);
        expect(reads).toEqual(nativeTimeouts.map(() => name));
        expect(processRead).not.toHaveBeenCalled();
        return;
      }
      await expect(state).resolves.toMatchObject({
        installed: true,
        loadState: { status: "loaded" },
        command: { programArguments: [exe, "gateway", "run"] },
        runtime: { status: "stopped", state: "Ready" },
      });
      expect(lookup.open).toHaveBeenCalledOnce();
      expect(lookup.readClosing).toHaveBeenCalledOnce();
      expect(reads).toEqual([name, name]);
      expect(processRead).toHaveBeenCalledOnce();
      expect(owner).toHaveBeenCalledOnce();
    });
  },
);

it.each(["separate", "overlapping"] as const)(
  "allows only the physically separate checkout when the selected task is queued: %s",
  async (layout) => {
    await withTestDir({ prefix: "gateway-selected-layout-" }, async (root) => {
      const serving = path.join(root, "installed");
      const candidate = layout === "separate" ? path.join(root, "checkout") : serving;
      for (const dir of new Set([serving, candidate])) {
        await fs.mkdir(path.join(dir, "dist"), { recursive: true });
        await fs.writeFile(path.join(dir, "package.json"), '{"name":"openclaw"}');
      }
      const entry = path.join(serving, "dist", "index.js");
      await fs.writeFile(entry, "");
      const name = "Selected Gateway";
      const exe = "C:\\Synthetic\\node.exe";
      const row = {
        taskPath: name,
        state: 2,
        actions: [
          { type: 0, path: exe, arguments: `"${entry}" gateway run`, workingDirectory: "" },
        ],
      };
      const env = { OPENCLAW_WINDOWS_TASK_NAME: name };
      await withMockedPlatform("win32", async () => {
        vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
          services: [],
          errors: [],
        });
        namedSession([row]);
        vi.mocked(spawnSync)
          .mockReset()
          .mockReturnValue(nativeResult(0, JSON.stringify(row)));
        vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
        vi.spyOn(taskProcess, "readBoundedScheduledTaskProcess").mockResolvedValue({
          command: { programArguments: [exe, entry, "gateway", "run"] },
          port: 18789,
          pid: null,
        });
        vi.spyOn(lock, "readActiveGatewayLockIdentity").mockResolvedValue(undefined);
        const result = await resolveLiveManagedGatewayDistFence(candidate, {
          env,
          requireVerified: true,
        });
        expect(result.refuse).toBe(layout === "overlapping");
        if (layout === "overlapping") {
          expect(result).toMatchObject({
            message: expect.stringContaining("still using overlapping build outputs"),
          });
        }
      });
    });
  },
);

it("keeps an expired invoking proof closed before starting Task Scheduler", async () => {
  const lookup = namedSession([]);
  vi.mocked(spawnSync).mockClear();
  await withMockedPlatform("win32", async () => {
    await expect(
      readManagedGatewayBindingState(
        { env: {} },
        {
          verifyWindowsInvokingAbsence: true,
          timeoutMs: 0,
        },
      ),
    ).rejects.toThrow("timed out");
  });
  expect(spawnSync).not.toHaveBeenCalled();
  expect(lookup.open).not.toHaveBeenCalled();
});
