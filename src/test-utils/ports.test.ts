import type { ChildProcess, ExecFileOptionsWithStringEncoding } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withEnvAsync } from "./env.js";

const host = vi.hoisted(() => ({
  platform: vi.fn(() => "linux"),
  range: "32768\t60999\n",
  reads: vi.fn((): string => host.range),
  windowsRange: "Start Port : 49152\r\nNumber of Ports : 16384\r\n",
  windowsReads: vi.fn((): string => host.windowsRange),
  windowsScript: undefined as string | undefined,
  windowsChild: undefined as ChildProcess | undefined,
  windowsSpawned: () => {},
  rejectPort: vi.fn<(...args: [number]) => string | undefined>(() => undefined),
  probes: new Map<number, { closed: boolean }>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (
      file: string,
      args: string[],
      options: ExecFileOptionsWithStringEncoding,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (file !== "netsh.exe") {
        return actual.execFile(file, args, options, callback);
      }
      if (host.windowsScript !== undefined) {
        const child = actual.execFile(
          process.execPath,
          ["-e", host.windowsScript],
          options,
          callback,
        );
        host.windowsChild = child;
        child.once("spawn", () => host.windowsSpawned());
        return child;
      }
      const child = new actual.ChildProcess();
      queueMicrotask(() => {
        try {
          callback(null, host.windowsReads(), "");
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)), "", "");
        }
        child.emit("close", 0, null);
      });
      return child;
    },
  };
});

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args);
      const listen = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation((...listenArgs) => {
        const port = listenArgs[0];
        const code = typeof port === "number" ? host.rejectPort(port) : undefined;
        if (code) {
          queueMicrotask(() => server.emit("error", Object.assign(new Error(code), { code })));
          return server;
        }
        if (typeof port === "number") {
          server.once("listening", () => {
            const probe = { closed: false };
            host.probes.set(port, probe);
            server.once("close", () => {
              probe.closed = true;
            });
          });
        }
        return listen(...listenArgs);
      });
      return server;
    },
  };
});

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: host.platform,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
      args[0] === "/proc/sys/net/ipv4/ip_local_port_range"
        ? host.reads()
        : actual.readFileSync(...args),
  };
});
const poolKey = Symbol.for("openclaw.testPortPool");
let savedPool: PropertyDescriptor | undefined;

let ports: typeof import("./ports.js");
const defaultOffsets = [0, 1, 2, 3, 4];
const fallbackOffsets = [0, 1, 2, 4];
const allocate = (offsets?: number[], fallback = false) =>
  fallback
    ? ports.getFreePortBlockWithPermissionFallback({
        offsets: offsets ?? defaultOffsets,
        fallbackBase: 44000,
      })
    : ports.getDeterministicFreePortBlock(offsets && { offsets });

type Bounds = [number, number];
function expectBlock(port: number, offsets: number[], outside?: Bounds, inside?: Bounds) {
  const [low, high] = inside ?? [1024, 65535];
  for (const offset of offsets) {
    const candidate = port + offset;
    expect(candidate).toBeGreaterThanOrEqual(low);
    expect(candidate).toBeLessThanOrEqual(high);
    if (outside) {
      expect(candidate < outside[0] || candidate > outside[1]).toBe(true);
    }
  }
}

beforeEach(async () => {
  vi.resetModules();
  host.platform.mockReturnValue("linux");
  host.range = "32768\t60999\n";
  host.windowsRange = "Start Port : 49152\r\nNumber of Ports : 16384\r\n";
  host.windowsReads.mockReset().mockImplementation(() => host.windowsRange);
  host.windowsScript = undefined;
  host.windowsChild = undefined;
  host.windowsSpawned = () => {};
  host.rejectPort.mockReset();
  host.probes.clear();
  savedPool = Object.getOwnPropertyDescriptor(globalThis, poolKey);
  Reflect.deleteProperty(globalThis, poolKey);
  ports = await import("./ports.js");
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, poolKey);
  if (savedPool) {
    Object.defineProperty(globalThis, poolKey, savedPool);
  }
});

it.each([
  ["linux", -1, false],
  ["darwin", -1, false],
  ["win32", 0, false],
  ["win32", 1, true],
] as const)("binds %s (deny=%s, fallback=%s)", async (os, denial, fallback) => {
  host.platform.mockReturnValue(os);
  host.range = "20000 65000";
  let first: number | undefined;
  host.rejectPort.mockImplementation((port) => {
    first ??= port;
    return denial >= 0 && port === first + denial ? "EACCES" : undefined;
  });
  for (let worker = 0; worker < (os === "darwin" ? 2 : 64); worker++) {
    host.probes.clear();
    const port = await withEnvAsync({ VITEST_WORKER_ID: String(worker) }, () =>
      allocate(defaultOffsets, fallback),
    );
    expectBlock(
      port,
      defaultOffsets,
      os === "linux" ? [20000, 65000] : os === "win32" ? [49152, 65535] : undefined,
      os === "darwin" ? [30000, 64999] : [1024, 65535],
    );
    for (const offset of defaultOffsets) {
      expect(host.probes.get(port + offset), `probe for port ${port + offset}`).toEqual({
        closed: true,
      });
    }
  }
});

it("uses the configured Windows range for primary and fallback blocks", async () => {
  host.platform.mockReturnValue("win32");
  host.windowsRange = "Start : 45000\r\nCount : 5000\r\n";
  let occupiedStart: number | undefined;
  host.rejectPort.mockImplementation((port) => {
    occupiedStart ??= port;
    return port === 0 || (port >= occupiedStart && port < occupiedStart + 1000)
      ? "EADDRINUSE"
      : undefined;
  });
  const port = await allocate();
  expectBlock(port, defaultOffsets, [45000, 49999]);
  expectBlock(port, defaultOffsets, [occupiedStart!, occupiedStart! + 999]);
  expect(host.windowsReads).toHaveBeenCalledOnce();
  expect(host.rejectPort).not.toHaveBeenCalledWith(0);
});

it.each([
  [20000, 45536],
  [30001, 35535],
])("uses nonprivileged ports below Windows dynamic range %s + %s", async (start, count) => {
  host.platform.mockReturnValue("win32");
  host.windowsRange = `Start : ${start}\r\nCount : ${count}\r\n`;
  expectBlock(await allocate(), defaultOffsets, [start, 65535], [1024, start - 1]);
});

it.each(["Start : 49152\r\nCount : 0", "Start : 65000\r\nCount : 1000", "invalid"])(
  "rejects invalid Windows range %s before probing",
  async (range) => {
    host.platform.mockReturnValue("win32");
    host.windowsRange = range;
    await expect(allocate()).rejects.toThrow("invalid Windows ephemeral TCP port range");
    expect(host.rejectPort).not.toHaveBeenCalled();
  },
);

it("reports unavailable Windows range inspection before probing", async () => {
  host.platform.mockReturnValue("win32");
  host.windowsReads.mockImplementationOnce(() => {
    throw new Error("range inspection unavailable");
  });
  await expect(allocate()).rejects.toThrow("failed to read Windows ephemeral TCP port range");
  expect(host.rejectPort).not.toHaveBeenCalled();
});

it("lets the fixture lifetime bound slow Windows port inspection", async (context) => {
  host.platform.mockReturnValue("win32");
  host.windowsScript = `setTimeout(() => process.stdout.write(${JSON.stringify(host.windowsRange)}), 5100)`;
  const spawned = vi.fn();
  host.windowsSpawned = spawned;
  const { acquireTestPortBlock } = await import("./port-claims.js");
  const durable = acquireTestPortBlock({ offsets: [0, 1], signal: context.signal });
  const bounded = acquireTestPortBlock({ offsets: [0, 1] }).then(
    async (claim) => {
      await claim.release();
      return claim;
    },
    (error: unknown) => error,
  );
  const claim = await durable;
  try {
    expect(await bounded).toMatchObject({ name: "TimeoutError" });
    expect(spawned).toHaveBeenCalledOnce();
    expectBlock(claim.port, [0, 1], [49152, 65535]);
    expect(host.windowsChild?.exitCode).toBe(0);
  } finally {
    await claim.release();
  }
});

it("joins cancelled Windows port inspection before probing", async (context) => {
  host.platform.mockReturnValue("win32");
  host.windowsScript = "setInterval(() => {}, 1000)";
  const controller = new AbortController();
  const stopped = new Error("fixture stopped");
  host.windowsSpawned = () => controller.abort(stopped);
  const { acquireTestPortBlock } = await import("./port-claims.js");
  await expect(
    acquireTestPortBlock({
      offsets: [0, 1],
      signal: AbortSignal.any([context.signal, controller.signal]),
    }),
  ).rejects.toBe(stopped);
  expect(host.windowsChild?.signalCode).not.toBeNull();
  expect(host.probes.size).toBe(0);
});

it("excludes HTTP-blocked base and derived ports", async () => {
  const offsets = [0, 7];
  host.range = "2024 65535";
  host.rejectPort.mockImplementation((port) =>
    (port >= 1712 && port <= 1719) || (port >= 1800 && port <= 1807) ? undefined : "EADDRINUSE",
  );
  expectBlock(await allocate(offsets), offsets, undefined, [1800, 1807]);
});

it("falls back outside occupied worker and kernel ranges", async () => {
  let occupiedStart: number | undefined;
  host.rejectPort.mockImplementation((port) => {
    occupiedStart ??= port;
    return port === 0 || (port >= occupiedStart && port < occupiedStart + 1000)
      ? "EADDRINUSE"
      : undefined;
  });
  const port = await allocate();
  expect(occupiedStart).toBeDefined();
  expectBlock(port, defaultOffsets, [occupiedStart!, occupiedStart! + 999]);
  expectBlock(port, defaultOffsets, [32768, 60999]);
});

it.each([
  ["linux", "EACCES", false, false],
  ["win32", "EPERM", false, false],
  ["win32", "EACCES", false, false],
  ["win32", "EACCES", false, true],
  ["linux", "EPERM", true, false],
  ["linux", "EACCES", true, false],
  ["darwin", "EACCES", true, false],
  ["win32", "EACCES", true, false],
] as const)("%s %s: fallback=%s, ephemeral=%s", async (os, code, fallback, ephemeral) => {
  host.platform.mockReturnValue(os);
  host.rejectPort.mockImplementation((port) => (ephemeral && port === 0 ? undefined : code));
  const result = allocate(fallback ? fallbackOffsets : [0, 1], fallback);
  if (fallback) {
    const port = await result;
    if (os === "linux") {
      expectBlock(port, fallbackOffsets, [32768, 60999]);
    } else {
      expect(port).toBe(44000 + (process.pid % 10000));
    }
  } else if (ephemeral) {
    await expect(result).rejects.toThrow("failed to acquire a free port block");
    expect(host.rejectPort).toHaveBeenCalledWith(0);
  } else {
    await expect(result).rejects.toMatchObject({ code });
  }
});

it("skips HTTP-blocked ports before Linux permission fallback", async () => {
  host.range = "1 1711";
  host.rejectPort.mockReturnValue("EPERM");
  await withEnvAsync({ VITEST_WORKER_ID: String(64 - (process.pid % 64)) }, async () => {
    const port = await allocate([0, 7], true);
    expect(port).toBe(1728);
  });
});

it.each([
  ["1024 65535", false, /ephemeral TCP (port )?range/],
  ["invalid", false, /ephemeral TCP (port )?range/],
  ["denied", true, "failed to read Linux ephemeral TCP port range"],
] as const)("rejects Linux range %s before probing", async (range, denied, error) => {
  host.range = range;
  if (denied) {
    host.reads.mockImplementationOnce(() => {
      throw Object.assign(new Error("proc access denied"), { code: "EACCES" });
    });
  }
  await expect(allocate(denied ? fallbackOffsets : undefined, denied)).rejects.toThrow(error);
  expect(host.rejectPort).not.toHaveBeenCalled();
});
