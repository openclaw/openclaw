import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallGatewayOptions } from "../gateway/call.js";
import type { GatewayMigrationQuiescenceScope } from "./database-migration-quiescence.js";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  discover: vi.fn(),
  paths: vi.fn(),
  readLock: vi.fn(),
  config: vi.fn(),
  auth: vi.fn(),
  alive: vi.fn(),
  start: vi.fn(),
  workerUrl: undefined as URL | undefined,
}));
// mock-isolation: drive suspension replies and failures without contacting a real Gateway.
vi.mock("../gateway/call.js", () => ({ callGateway: mocks.rpc }));
// mock-isolation: select synthetic shared auth without resolving operator credentials.
vi.mock("../gateway/auth-resolve.js", () => ({ resolveGatewayAuthForConfig: mocks.auth }));
// mock-isolation: supply local/remote config observations without loading operator state.
vi.mock("../config/io.js", () => ({
  createConfigIO: () => ({ readConfigFileSnapshot: mocks.config }),
}));
// mock-isolation: discover only the fixture owner and locks, never the host Gateway.
vi.mock("../infra/gateway-lock.js", () => ({
  readActiveGatewayLockIdentity: mocks.discover,
  readLockPayloadSync: mocks.readLock,
  resolveGatewayLockPaths: mocks.paths,
}));
// mock-isolation: model recycled PID identity independently of the host process table.
vi.mock("../infra/gateway-lock-process.js", () => ({
  readGatewayLockProcessStartTime: mocks.start,
}));
// mock-isolation: the synthetic owner PID must not probe or depend on a host process.
vi.mock("../shared/pid-alive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/pid-alive.js")>();
  return {
    ...actual,
    isPidAlive: (pid: number) => (pid === 1234 ? mocks.alive(pid) : actual.isPidAlive(pid)),
  };
});
// mock-isolation: substitute only the child executable; process settlement and lease renewal stay real.
vi.mock("../infra/runtime-worker-url.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/runtime-worker-url.js")>();
  return {
    ...actual,
    resolveRuntimeWorkerUrl: (...args: Parameters<typeof actual.resolveRuntimeWorkerUrl>) =>
      mocks.workerUrl ?? actual.resolveRuntimeWorkerUrl(...args),
    resolveRuntimeWorkerArgv: (...args: Parameters<typeof actual.resolveRuntimeWorkerArgv>) =>
      mocks.workerUrl ? [fileURLToPath(mocks.workerUrl)] : actual.resolveRuntimeWorkerArgv(...args),
  };
});

import { waitForPidFile } from "../../test/helpers/process-wait.js";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { createDatabaseMigrationFilesystemBackup } from "./database-migration-filesystem-backup.js";
import { withGatewayMigrationQuiescence } from "./database-migration-quiescence.js";

let directory: string;
let ownerPath: string;
const owner = {
  ownerId: "source-owner",
  pid: 1234,
  startTime: 123,
  createdAt: "2026-10-29T00:00:00.000Z",
  port: 18789,
};
let outer: AbortController;
const requestId = "original-controller-request";
const suspensionId = "original-controller-suspension";

function status(extra = {}) {
  return {
    status: "ready",
    ownerId: requestId,
    expiresAtMs: Date.now() + 120_000,
    writeCustody: [{ phase: "writes", count: 0 }],
    ...extra,
  };
}
function prepared(extra = {}) {
  return { ...status(), suspensionId, activeCount: 0, blockers: [], ...extra };
}
function run<T>(callback: (scope: GatewayMigrationQuiescenceScope) => Promise<T>) {
  return withGatewayMigrationQuiescence({
    env: { OPENCLAW_STATE_DIR: directory, OPENCLAW_GATEWAY_URL: "ws://unselected.invalid" },
    signal: outer.signal,
    assertCurrent() {},
    requestId,
    suspensionId,
    run: callback,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-29T00:00:00Z"));
  vi.resetAllMocks();
  mocks.workerUrl = undefined;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "migration-quiescence-"));
  ownerPath = path.join(directory, "owner.lock");
  const configPath = path.join(directory, "openclaw.json");
  fs.writeFileSync(configPath, "{}");
  fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, configPath, stateDir: directory }));
  mocks.paths.mockReturnValue({
    stateDir: directory,
    configPath,
    ownerLockPath: ownerPath,
    configLockPath: path.join(directory, "config.lock"),
    stateLockPath: path.join(directory, "state.lock"),
  });
  mocks.readLock.mockImplementation((file: string) =>
    fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null,
  );
  mocks.discover.mockResolvedValue(owner);
  mocks.config.mockResolvedValue({ valid: true, config: { gateway: { mode: "local" } } });
  mocks.auth.mockReturnValue({ mode: "password", password: "synthetic-private-shared-password" });
  mocks.alive.mockReturnValue(true);
  mocks.start.mockReturnValue(owner.startTime);
  mocks.rpc.mockImplementation(async (options: CallGatewayOptions) => {
    options.assertDispatchCurrent?.();
    return options.method === "gateway.suspend.status" ? status() : prepared();
  });
  outer = new AbortController();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("borrowed Gateway migration quiescence", () => {
  it.each(["complete", "renewal-failure"] as const)(
    "keeps renewal responsive and joins a blocked archive child: %s",
    async (outcome) => {
      const readyPath = path.join(directory, "archive-child.ready");
      const releasePath = path.join(directory, "archive-child.release");
      const output = path.join(directory, "filesystem.tar.gz");
      const script = path.join(directory, "blocked-archive.mjs");
      fs.writeFileSync(
        script,
        `import fs from 'node:fs';
let input='';
for await (const chunk of process.stdin) input+=chunk;
const request=JSON.parse(input);
fs.writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
const deadline=Date.now()+10000;
// Block this child's event loop like synchronous SQLite/NFS work.
while (!fs.existsSync(${JSON.stringify(releasePath)})) {
  if (Date.now()>=deadline) process.exit(2);
}
fs.writeFileSync(request.output, 'private archive fixture');
process.stdout.write(JSON.stringify({archivePath:request.output,verified:true}));
`,
      );
      mocks.workerUrl = pathToFileURL(script);
      const operation = run(async (scope) => {
        const capture = createDatabaseMigrationFilesystemBackup({
          output,
          stateDir: directory,
          config: {},
          env: process.env,
          signal: scope.signal,
        });
        const settled = capture.then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        try {
          const childPid = await awaitGateBeforeSettlement(
            waitForPidFile(readyPath, scope.signal, realDelay),
            capture,
            "Archive child exited before readiness",
          );
          await vi.advanceTimersByTimeAsync(130_000);
          scope.assertCurrent();
          expect(scope.expiresAtMs).toBeGreaterThan(Date.now());
          expect(
            mocks.rpc.mock.calls.filter(([call]) => call.method === "gateway.suspend.prepare"),
          ).toHaveLength(5);
          if (outcome === "renewal-failure") {
            vi.useRealTimers();
            mocks.rpc.mockRejectedValue(new Error("renewal transport unavailable"));
            await expect(scope.revalidate()).rejects.toThrow("renewal transport unavailable");
            expect(scope.signal.aborted).toBe(true);
            expect((await settled).ok).toBe(false);
            expect(isPidAlive(childPid)).toBe(false);
            expect(fs.existsSync(output)).toBe(false);
            scope.assertCurrent();
          } else {
            fs.writeFileSync(releasePath, "release");
            expect(await settled).toEqual({ ok: true });
            expect(isPidAlive(childPid)).toBe(false);
            expect(fs.readFileSync(output, "utf8")).toBe("private archive fixture");
          }
        } finally {
          fs.writeFileSync(releasePath, "release");
          await settled;
        }
      });
      if (outcome === "renewal-failure") {
        await expect(operation).rejects.toThrow("renewal transport unavailable");
      } else {
        await operation;
      }
    },
  );

  it("renews only the existing suspension, keeps source inputs unchanged and exposes latest expiry", async () => {
    const bytes = fs.readFileSync(ownerPath);
    const before = fs.statSync(ownerPath, { bigint: true });
    await run(async (scope) => {
      const initialExpiry = scope.expiresAtMs;
      expect(scope.owner).toEqual(owner);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(scope.expiresAtMs).toBe(initialExpiry + 30_000);
      await scope.revalidate();
      scope.assertCurrent();
    });
    expect(fs.readFileSync(ownerPath)).toEqual(bytes);
    const after = fs.statSync(ownerPath, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([
      before.ino,
      before.size,
      before.mtimeNs,
      before.ctimeNs,
    ]);
    expect(mocks.rpc.mock.calls.map(([call]) => call.method)).toEqual([
      "gateway.suspend.status",
      "gateway.suspend.prepare",
      "gateway.suspend.status",
      "gateway.suspend.prepare",
      "gateway.suspend.status",
      "gateway.suspend.prepare",
    ]);
    for (const [call] of mocks.rpc.mock.calls) {
      expect(call).toMatchObject({
        localPortOverride: owner.port,
        ignoreEnvUrlOverride: true,
        deviceIdentity: null,
        skipImplicitAuth: true,
        sharedStateMode: "read-only",
        requireLocalBackendSharedAuth: true,
      });
      expect(call.params).toEqual(
        call.method === "gateway.suspend.status"
          ? { suspensionId, includeLifecycle: true }
          : { requestId, drain: false, terminalPolicy: "preserve" },
      );
    }
  });

  it.each([
    { configured: undefined, expected: 10_000 },
    { configured: 800, expected: 800 },
    { configured: 25_000, expected: 25_000 },
  ])("uses the configured renewal RPC budget ($configured)", async ({ configured, expected }) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "commands.database-migration-quiescence.rpc": configured }),
    );
    await run(async () => {});
    expect(mocks.rpc.mock.calls.map(([call]) => call.timeoutMs)).toEqual([expected, expected]);
  });

  it.each([false, true])(
    "bounds renewal to the observed lease and rechecks at dispatch (late=%s)",
    async (late) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "commands.database-migration-quiescence.rpc": 120_000 }),
      );
      mocks.rpc.mockImplementation(async (options: CallGatewayOptions) => {
        if (options.method === "gateway.suspend.status") {
          options.assertDispatchCurrent?.();
          vi.advanceTimersByTime(35_000);
          return status({ expiresAtMs: Date.now() + 60_000 });
        }
        expect(options.timeoutMs).toBeGreaterThan(10_000);
        expect(options.timeoutMs).toBeLessThanOrEqual(23_000);
        vi.advanceTimersByTime(late ? 23_000 : 10);
        options.assertDispatchCurrent?.();
        return prepared();
      });
      const callback = vi.fn(async () => "captured");
      if (late) {
        await expect(run(callback)).rejects.toThrow("lacks safe dispatch runway");
        expect(callback).not.toHaveBeenCalled();
      } else {
        await expect(run(callback)).resolves.toBe("captured");
      }
    },
  );

  it.each([
    { status: "running" },
    { status: "draining" },
    { ownerId: "another-controller" },
    { writeCustody: undefined },
    { writeCustody: [{ phase: "writes", count: 1 }] },
    { expiresAtMs: 1 },
    { expiresAtMs: Date.parse("2026-10-29T00:00:02Z") },
    { expiresAtMs: Date.parse("2026-10-29T00:02:01Z") },
  ])("rejects existing suspension uncertainty before prepare: %j", async (extra) => {
    mocks.rpc.mockResolvedValue(status(extra));
    const callback = vi.fn();
    await expect(run(callback)).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    { suspensionId: "new-suspension" },
    { activeCount: 1 },
    { blockers: ["pending-write"] },
    { status: "draining" },
    { writeCustody: [{ phase: "writes", count: 1 }] },
  ])("refuses an unsafe renewal without running capture: %j", async (extra) => {
    mocks.rpc.mockResolvedValueOnce(status()).mockResolvedValueOnce(prepared(extra));
    const callback = vi.fn();
    await expect(run(callback)).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
  });

  it.each(["none", "remote"])("rejects %s access before any control request", async (mode) => {
    if (mode === "none") {
      mocks.auth.mockReturnValue({ mode: "none" });
    } else {
      mocks.config.mockResolvedValue({ valid: true, config: { gateway: { mode: "remote" } } });
    }
    await expect(run(vi.fn())).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("aborts capture on physical owner replacement even with identical payload", async () => {
    await expect(
      run(async (scope) => {
        const replacement = `${ownerPath}.replacement`;
        fs.copyFileSync(ownerPath, replacement);
        fs.renameSync(replacement, ownerPath);
        expect(() => scope.assertCurrent()).toThrow("owner identity changed");
        expect(scope.signal.aborted).toBe(true);
      }),
    ).rejects.toThrow("owner identity changed");
  });

  it("rejects recycled process identity", async () => {
    await expect(
      run(async (scope) => {
        mocks.start.mockReturnValue(owner.startTime + 1);
        scope.assertCurrent();
      }),
    ).rejects.toThrow("owner identity changed");
  });

  it("does not extend authority when the wall clock rolls back", async () => {
    await expect(
      run(async (scope) => {
        const current = performance.now();
        vi.setSystemTime(new Date("2026-10-28T23:59:00Z"));
        vi.spyOn(performance, "now").mockReturnValue(current + 120_001);
        scope.assertCurrent();
      }),
    ).rejects.toThrow("suspension expired");
  });

  it("aborts the linked run and prevents completion after renewal failure", async () => {
    await expect(
      run(async (scope) => {
        mocks.rpc.mockRejectedValue(new Error("renewal transport unavailable"));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(scope.signal.aborted).toBe(true);
        scope.assertCurrent();
      }),
    ).rejects.toThrow("renewal transport unavailable");
  });

  it("joins an accepted in-flight renewal before returning", async () => {
    let release!: (value: unknown) => void;
    let finished = false;
    const operation = run(async () => {
      mocks.rpc.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(release).toBeTypeOf("function");
      return "captured";
    }).then((value) => {
      finished = true;
      return value;
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(finished).toBe(false);
    release(status());
    await expect(operation).resolves.toBe("captured");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates parent cancellation without resume or stop", async () => {
    await expect(
      run(async (scope) => {
        outer.abort(new Error("capture cancelled"));
        expect(scope.signal.aborted).toBe(true);
        scope.assertCurrent();
      }),
    ).rejects.toThrow("capture cancelled");
    expect(mocks.rpc.mock.calls.map(([call]) => call.method)).toEqual([
      "gateway.suspend.status",
      "gateway.suspend.prepare",
    ]);
  });
});
