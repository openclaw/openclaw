import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import * as inventory from "../../src/daemon/inspect.js";
import { readManagedGatewayBindingState } from "../../src/daemon/managed-gateway-bindings.js";
import { resolveStartupEntryPath } from "../../src/daemon/schtasks-layout.js";
import * as taskProcess from "../../src/daemon/schtasks-process.js";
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

it.each([
  "absent",
  "task denied",
  "launcher denied",
  "drive-root relative",
  "incomplete UNC",
  "nonliteral script",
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
    const env = {
      HOME: directory,
      USERPROFILE: directory,
      APPDATA: "C:\\Synthetic\\Roaming",
      OPENCLAW_WINDOWS_TASK_NAME: selected,
      OPENCLAW_STATE_DIR: path.join(directory, "state"),
      OPENCLAW_TASK_SCRIPT:
        scenario === "drive-root relative"
          ? "\\selected.cmd"
          : scenario === "incomplete UNC"
            ? "\\\\server"
            : scenario === "nonliteral script"
              ? "C:\\Synthetic\\%GATEWAY%.cmd"
              : "C:\\Synthetic\\selected.cmd",
    };
    const startupCmd = resolveStartupEntryPath(env, "cmd");
    const startupVbs = resolveStartupEntryPath(env, "vbs");
    const files = new Map([
      [env.OPENCLAW_TASK_SCRIPT, path.join(directory, "selected.cmd")],
      [startupCmd, path.join(directory, "login.cmd")],
      [startupVbs, path.join(directory, "login.vbs")],
    ]);
    const native = vi.mocked(spawnSync);
    native.mockReset();
    native.mockReturnValue(nativeResult(1, "-2147024894"));
    if (scenario === "task denied") {
      native.mockReturnValueOnce(nativeResult(1, "-2147024891"));
    } else if (scenario === "task appeared") {
      native
        .mockReturnValueOnce(nativeResult(1, "-2147024894"))
        .mockReturnValueOnce(nativeResult(0, JSON.stringify({ taskPath: selected, state: 2 })));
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
      scenario === "orphan script"
        ? env.OPENCLAW_TASK_SCRIPT
        : scenario === "orphan cmd"
          ? startupCmd
          : scenario === "orphan vbs"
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
    expect(result.refuse).toBe(scenario !== "absent");
    expect(
      native.mock.calls.every(([, argv]) =>
        Buffer.from(String(argv?.at(-1)), "base64")
          .toString("utf16le")
          .includes(Buffer.from(selected).toString("base64")),
      ),
    ).toBe(true);
    const firstReadOnly =
      scenario === "task denied" ||
      scenario === "launcher denied" ||
      scenario === "drive-root relative" ||
      scenario === "incomplete UNC" ||
      scenario === "nonliteral script" ||
      Boolean(orphan);
    expect(native).toHaveBeenCalledTimes(firstReadOnly ? 1 : 2);
    if (scenario === "absent") {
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

it.each(["selected", "different"] as const)(
  "uses the first named Scheduler observation for a %s installed command",
  async (registration) => {
    await withMockedPlatform("win32", async () => {
      const name = "Primary Gateway";
      const exe = "C:\\Other\\openclaw.exe";
      const env = { OPENCLAW_WINDOWS_TASK_NAME: name };
      const query = vi.mocked(spawnSync);
      query.mockReset();
      query.mockReturnValueOnce(
        nativeResult(
          0,
          JSON.stringify({
            taskPath: registration === "selected" ? name : "Another Task",
            state: 3,
            actions: [{ type: 0, path: exe, arguments: "gateway run", workingDirectory: "" }],
          }),
        ),
      );
      query.mockImplementation(() => {
        throw new Error("Duplicate selected task lookup");
      });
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
      expect(query).toHaveBeenCalledOnce();
    });
  },
);

it.each([1, 31_000])(
  "reads installed invoking load and runtime with %i ms native connections",
  async (latency) => {
    await withMockedPlatform("win32", async () => {
      const name = "Primary Gateway";
      const exe = "C:\\Other\\openclaw.exe";
      const env = { OPENCLAW_WINDOWS_TASK_NAME: name };
      const query = vi.mocked(spawnSync);
      query.mockReset();
      const registration = nativeResult(
        0,
        JSON.stringify({
          taskPath: name,
          state: 3,
          actions: [{ type: 0, path: exe, arguments: "gateway run", workingDirectory: "" }],
        }),
      );
      const reads: string[] = [];
      let elapsed = performance.now();
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      query.mockImplementation((_exe, argv, opts) => {
        const script = Buffer.from(String(argv?.at(-1)), "base64").toString("utf16le");
        if (
          !script.includes("$service.Connect()") ||
          !script.includes(Buffer.from(name).toString("base64"))
        ) {
          throw new Error("Unexpected native query");
        }
        reads.push(name);
        const budget = opts?.timeout ?? 60_000;
        elapsed += Math.min(budget, latency);
        if (budget < latency) {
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
      const state = readManagedGatewayBindingState({ env }, { verifyWindowsInvokingAbsence: true });
      if (latency === 31_000) {
        await expect(state).rejects.toThrow();
        expect(reads).toEqual([name, name]);
        expect(processRead).not.toHaveBeenCalled();
        return;
      }
      await expect(state).resolves.toMatchObject({
        installed: true,
        loadState: { status: "loaded" },
        command: { programArguments: [exe, "gateway", "run"] },
        runtime: { status: "stopped", state: "Ready" },
      });
      expect(reads).toEqual([name, name, name]);
      expect(processRead).toHaveBeenCalledOnce();
      expect(owner).toHaveBeenCalledOnce();
    });
  },
);

it("keeps an expired invoking proof closed before starting Task Scheduler", async () => {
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
});
