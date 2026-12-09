import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

import plugin from "./index.js";
import { prepareManagedLlamaServer } from "./src/managed-server.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let nextPort = 33_600;

afterEach(() => {
  vi.restoreAllMocks();
  execFile.mockReset();
});

// The registered service with the real lookup and probe; only the commands are stood in for.
it.each([
  { order: "the Gateway start began", requestFirst: false },
  { order: "a request began and the Gateway start joined", requestFirst: true },
])(
  "runs no further command for a retired Gateway service in a probe that $order",
  ({ requestFirst }) =>
    withMockedPlatform("linux", async () => {
      const root = tempDirs.make("llama-server-probe-retire-");
      const command = path.join(root, "custom-server");
      await fs.writeFile(command, "custom build");
      const port = nextPort++;
      const localService = { command, args: ["--models-preset", path.join(root, "models.ini")] };
      const flags: string[] = [];
      const listings: (() => void)[] = [];
      execFile.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: unknown, stdout: string, stderr: string) => void,
        ) => {
          flags.push(args[0]!);
          if (args[0] === "--list-devices") {
            // A child that answers even after its service is gone.
            listings.push(() => callback(null, "CUDA0: NVIDIA GB10 (124608 MiB, 1 MiB free)", ""));
          } else {
            callback(null, "-lm,   --load-mode MODE                 model loading mode", "");
          }
        },
      );
      const services: OpenClawPluginService[] = [];
      plugin.register(
        createTestPluginApi({ registerService: (service) => services.push(service as never) }),
      );
      const start = () => {
        const retired = new AbortController();
        void services[0]!.start({
          config: {
            models: {
              providers: {
                "llama-cpp": {
                  baseUrl: `http://127.0.0.1:${port}/v1`,
                  models: [{ id: "chat" }],
                  localService,
                },
              },
            },
          },
          scheduler: { signal: retired.signal },
        } as never);
        return retired;
      };
      const stats = vi.spyOn(syncFs, "statSync");
      const lookups = () => stats.mock.calls.filter(([file]) => file === command).length;

      if (requestFirst) {
        await prepareManagedLlamaServer({
          localService,
          port,
          chatModel: { mode: "configure", id: "chat", path: "/models/chat.gguf" },
          embeddingModelPath: "/models/embedding.gguf",
        });
        expect(flags).toEqual(["--list-devices"]);
      }
      const before = lookups();
      const service = start();
      // The deferred start has looked the command up: it began the probe, or joined the request's.
      await vi.waitFor(() => expect(lookups()).toBeGreaterThan(before));
      expect(flags).toEqual(["--list-devices"]);

      service.abort();
      listings[0]!();
      await setImmediate();
      await setImmediate();
      expect(flags).toEqual(["--list-devices"]);

      // The service that replaces it starts over at once and gets its answer.
      start();
      await vi.waitFor(() => expect(flags).toEqual(["--list-devices", "--list-devices"]));
      listings[1]!();
      await vi.waitFor(() => expect(flags).toEqual(["--list-devices", "--list-devices", "--help"]));
    }),
);

it.each([
  { spelling: "the service's working directory", suffix: "" },
  { spelling: "another name of the service's working directory", suffix: `${path.sep}.` },
])(
  "ends a retry that a request for $spelling starts after the cooldown when the Gateway service is retired",
  ({ suffix }) =>
    withMockedPlatform("linux", async () => {
      const root = tempDirs.make("llama-server-probe-retire-");
      const command = path.join(root, "custom-server");
      await fs.writeFile(command, "custom build");
      const args = ["--models-preset", path.join(root, "models.ini")];
      const port = nextPort++;
      const signals: AbortSignal[] = [];
      execFile.mockImplementation(
        (
          _file: string,
          _args: string[],
          options: { signal: AbortSignal },
          callback: (error: unknown, stdout: string, stderr: string) => void,
        ) => {
          signals.push(options.signal);
          if (signals.length === 1) {
            callback(new Error("device listing failed"), "", "");
          }
          // Later commands stay pending.
        },
      );
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      const services: OpenClawPluginService[] = [];
      plugin.register(
        createTestPluginApi({ registerService: (service) => services.push(service as never) }),
      );
      const start = () => {
        const retired = new AbortController();
        void services[0]!.start({
          config: {
            models: {
              providers: {
                "llama-cpp": {
                  baseUrl: `http://127.0.0.1:${port}/v1`,
                  models: [{ id: "chat" }],
                  localService: { command, cwd: root, args },
                },
              },
            },
          },
          scheduler: { signal: retired.signal },
        } as never);
        return retired;
      };
      const service = start();
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      await setImmediate();

      now.mockReturnValue(1_060_000);
      await prepareManagedLlamaServer({
        localService: { command, cwd: `${root}${suffix}`, args },
        port,
        chatModel: { mode: "configure", id: "chat", path: "/models/chat.gguf" },
        embeddingModelPath: "/models/embedding.gguf",
      });
      expect(signals.map(({ aborted }) => aborted)).toEqual([false, false]);
      service.abort();
      expect(signals.map(({ aborted }) => aborted)).toEqual([false, true]);

      // The service that replaces it starts over at once.
      start();
      await vi.waitFor(() => expect(signals).toHaveLength(3));
      expect(signals[2]!.aborted).toBe(false);
    }),
);

it.each([
  { name: "finishes a request's probe when no Gateway service is retired", nativeMode: undefined },
  { name: "writes no line over a load mode in the server's own config.ini", nativeMode: "mmap" },
])("$name", ({ nativeMode }) =>
  withMockedPlatform("linux", async () => {
    const root = tempDirs.make("llama-server-probe-retire-");
    const command = path.join(root, "custom-server");
    await fs.writeFile(command, "custom build");
    const preset = path.join(root, "models.ini");
    const env = { XDG_CONFIG_HOME: path.join(root, "config") };
    const reads = vi.spyOn(syncFs.promises, "readFile");
    if (nativeMode) {
      await fs.mkdir(path.join(env.XDG_CONFIG_HOME, "llama.cpp"), { recursive: true });
      await fs.writeFile(
        path.join(env.XDG_CONFIG_HOME, "llama.cpp", "config.ini"),
        `load-mode = ${nativeMode}\n`,
      );
    }
    execFile.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: unknown, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          args[0] === "--help"
            ? "-lm,   --load-mode MODE                 model loading mode"
            : "CUDA0: NVIDIA GB10 (124608 MiB, 1 MiB free)",
          "",
        ),
    );
    const prepare = () =>
      prepareManagedLlamaServer({
        localService: { command, args: ["--models-preset", preset], env },
        port: nextPort++,
        chatModel: { mode: "configure", id: "chat", path: "/models/chat.gguf" },
        embeddingModelPath: "/models/embedding.gguf",
      });
    await prepare();
    expect(await fs.readFile(preset, "utf8")).not.toContain("load-mode");
    await setImmediate();
    if (nativeMode) {
      // The probe has read the file and answered.
      await vi.waitFor(() =>
        expect(reads.mock.calls.map(([file]) => file)).toContain(
          path.join(env.XDG_CONFIG_HOME, "llama.cpp", "config.ini"),
        ),
      );
      await Promise.allSettled(reads.mock.results.map(({ value }) => value));
      await setImmediate();
    }
    await fs.rm(preset);
    await prepare();
    const written = await fs.readFile(preset, "utf8");
    expect(written.includes("load-mode = dio # OpenClaw default\n")).toBe(!nativeMode);
    expect(written.includes("load-mode")).toBe(!nativeMode);
    expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual(["--list-devices", "--help"]);
  }),
);
