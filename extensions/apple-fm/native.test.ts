import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { runCommandBuffered } from "openclaw/plugin-sdk/process-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { commandResult } from "../test-support/command-result.test-support.js";
import { buildAppleFmProviderConfig } from "./defaults.js";
import plugin from "./index.js";
import { createAppleFmNative, type AppleFmNative } from "./native.js";

vi.mock("openclaw/plugin-sdk/process-runtime", () => ({ runCommandBuffered: vi.fn() }));
vi.mock("openclaw/plugin-sdk/temp-path", () => ({ resolvePreferredOpenClawTmpDir: vi.fn() }));
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
const facts = { available: true, modelName: "AFM 3 Core Advanced", contextWindow: 8192 };
const command = vi.mocked(runCommandBuffered);
let directory: string;
let native: AppleFmNative;
let abortAfterCompile: AbortController | undefined;
const success = (output: string | object = "") => ({
  ...commandResult(),
  stdout: Buffer.from(typeof output === "string" ? output : JSON.stringify(output)),
  stderr: Buffer.alloc(0),
  termination: "exit" as const,
});

beforeEach(async () => {
  abortAfterCompile = undefined;
  native = createAppleFmNative(fileURLToPath(new URL(".", import.meta.url)));
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "apple-fm-native-test-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  vi.mocked(resolvePreferredOpenClawTmpDir).mockReturnValue(directory);
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
  Object.defineProperty(process, "arch", { ...originalArch, value: "arm64" });
  vi.spyOn(os, "release").mockReturnValue("26.0.0");
  command.mockReset().mockImplementation(async (argv) => {
    if (argv[0] === "/usr/bin/xcode-select") {
      return success("/Applications/Xcode.app/Contents/Developer\n");
    }
    if (argv[0] === "/usr/bin/xcrun") {
      await fs.writeFile(argv.at(-1)!, "synthetic executable", { mode: 0o700 });
      abortAfterCompile?.abort();
      return success();
    }
    if (argv[1] === "run") {
      return success({ text: "done", toolCalls: [], inputTokens: 1, outputTokens: 1 });
    }
    return success(facts);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", originalPlatform);
  Object.defineProperty(process, "arch", originalArch);
  await fs.rm(directory, { recursive: true, force: true });
});

it("retries source discovery after a missing asset is repaired", async () => {
  const pluginRoot = path.join(directory, "plugin");
  const source = path.join(pluginRoot, "assets", "AppleFoundationModels.swift");
  const recovering = createAppleFmNative(pluginRoot);
  await expect(recovering.probe()).rejects.toMatchObject({ code: "ENOENT" });
  expect(command).not.toHaveBeenCalled();

  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, "synthetic Swift source");
  await expect(recovering.prepare()).resolves.toEqual(facts);
});

it.each(["probe", "prepare"] as const)("cleans up canceled %s", async (operation) => {
  abortAfterCompile = new AbortController();
  await expect(native[operation]({ signal: abortAfterCompile.signal })).rejects.toThrow();
  await expect(native.run({ messages: [] })).rejects.toThrow("setup again");
  let root = directory;
  if (operation === "prepare") {
    root = path.join(directory, "tools", "apple-fm");
    const [buildRoot] = await fs.readdir(root);
    root = path.join(root, buildRoot!);
  }
  expect(await fs.readdir(root)).toEqual([]);
});

it("applies the probe budget across development tools, compilation, and helper inspection", async () => {
  const outer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(outer.signal);
  const signal = new AbortController().signal;
  await expect(
    native.probe({
      signal,
      config: {
        timeouts: {
          "plugin.apple-fm.setup-probe": 241_000,
          "plugin.apple-fm.developer-tools": 20_000,
          "plugin.apple-fm.compile-helper": 240_000,
          "plugin.apple-fm.helper-info": 1_500,
        },
      },
    }),
  ).resolves.toEqual(facts);
  expect(timeout).toHaveBeenCalledWith(241_000);
  expect(command.mock.calls.map(([, options]) => options?.timeoutMs)).toEqual([
    20_000, 240_000, 1_500,
  ]);
  const signals = command.mock.calls.map(([, options]) => options?.signal);
  outer.abort();
  expect(signals.map((s) => s?.aborted)).toEqual([true, true, true]);
});

it("does not probe or compile on non-Mac hosts", async () => {
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
  expect(await native.probe()).toBeNull();
  expect(runCommandBuffered).not.toHaveBeenCalled();
  expect(await fs.readdir(directory)).toEqual([]);
});

it("keeps discovery disposable until selection installs a reusable helper", async () => {
  const service = new AbortController();
  await native.repairStaleHelper({ signal: service.signal });
  expect(await native.probe()).toEqual(facts);
  expect(await fs.readdir(directory)).toEqual([]);
  await expect(native.run({ messages: [] })).rejects.toThrow("setup again");
  expect(await native.prepare()).toMatchObject(facts);
  await native.repairStaleHelper({ signal: service.signal });
  expect(await native.probe()).toEqual(facts);
  expect(await native.prepare()).toEqual(facts);
  const flags = command.mock.calls.flatMap(([argv]) => argv.filter((arg) => arg.startsWith("-O")));
  expect(flags).toEqual(["-Onone", "-O"]);
  expect(command.mock.calls.every(([, options]) => options?.input === "")).toBe(true);
  expect(command.mock.calls.every(([, options]) => !options?.baseEnv?.OPENAI_API_KEY)).toBe(true);
});

it("keeps stale-helper repair on the Gateway service when a request expires", async () => {
  await native.prepare();
  vi.mocked(os.release).mockReturnValue("27.0.0");
  command.mockClear();

  const request = new AbortController();
  await expect(native.run({ messages: [] }, { signal: request.signal })).rejects.toThrow(
    "out of date",
  );
  expect(command).not.toHaveBeenCalled();

  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const api = createTestPluginApi({
    registerService,
    rootDir: fileURLToPath(new URL(".", import.meta.url)),
  });
  plugin.register(api);
  const service = registerService.mock.calls[0]?.[0];
  assert(service?.apiVersion === 2);
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestPluginServiceScheduler(createTestGatewayScheduler(clock.clock));
  const compiling = Promise.withResolvers<AbortSignal | undefined>();
  const finish = Promise.withResolvers<void>();
  const execute = command.getMockImplementation();
  assert(execute);
  command.mockImplementation(async (argv, options) => {
    if (argv[0] === "/usr/bin/xcrun") {
      compiling.resolve(options?.signal);
      await finish.promise;
    }
    return execute(argv, options);
  });

  await service.start({
    config: { models: { providers: { "apple-fm": buildAppleFmProviderConfig(facts) } } },
    stateDir: directory,
    logger: api.logger,
    scheduler,
  });
  const wake = clock.advanceBy(0);
  try {
    expect(await compiling.promise).toBe(scheduler.signal);
    await expect(native.run({ messages: [] }, { signal: request.signal })).rejects.toThrow(
      "out of date",
    );
    request.abort();
    expect(scheduler.signal.aborted).toBe(false);
  } finally {
    finish.resolve();
    await wake;
    await scheduler.stop();
  }
  await expect(native.run({ messages: [] })).resolves.toMatchObject({ text: "done" });
  expect(command.mock.calls.filter(([argv]) => argv.includes("-O"))).toHaveLength(1);
});

it("reports missing developer tools without starting an installer", async () => {
  command.mockResolvedValue({ ...success(), code: 1 });
  await expect(native.probe()).rejects.toThrow("does not install developer tools automatically");
  expect(runCommandBuffered).toHaveBeenCalledOnce();
  expect(await fs.readdir(directory)).toEqual([]);
});

it.each([
  [1_000, "1 second."],
  [2_000, "2 seconds."],
] as const)("reports the native timeout at %i ms", async (timeoutMs, duration) => {
  await native.prepare();
  command.mockResolvedValue({ ...success(), code: null, termination: "timeout" });
  await expect(native.run({ messages: [] }, { timeoutMs })).rejects.toMatchObject({
    message: `Apple Foundation Models helper timed out and stopped after ${duration}`,
  });
});

for (const hook of ["createStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
  it.each([
    [600, 750, undefined, 600_000],
    [600, 750, 1_234, 1_234],
    [undefined, undefined, undefined, 120_000],
    [undefined, 750, undefined, 750],
    [undefined, 350_000, undefined, 350_000],
  ] as const)(
    `honors provider=%s, root=%s, and call=%s timeout through ${hook}`,
    async (timeoutSeconds, rootMs, callMs, timeoutMs) => {
      await native.prepare({ timeoutMs: 600_000 });
      expect(command).toHaveBeenLastCalledWith(
        expect.arrayContaining(["info"]),
        expect.objectContaining({ timeoutMs: 15_000 }),
      );
      command.mockClear();
      command.mockResolvedValue({ ...success(), code: null, termination: "timeout" });

      const registerProvider = vi.fn<OpenClawPluginApi["registerProvider"]>();
      plugin.register(
        createTestPluginApi({
          registerProvider,
          rootDir: fileURLToPath(new URL(".", import.meta.url)),
        }),
      );
      const provider = registerProvider.mock.calls[0]?.[0];
      const model = makeProviderModel("openai-completions", "apple-fm", "system");
      const streamFn = provider?.[hook]?.({
        config: {
          timeouts: rootMs === undefined ? {} : { "plugin.apple-fm.inference": rootMs },
          models: {
            providers: { "apple-fm": { ...buildAppleFmProviderConfig(facts), timeoutSeconds } },
          },
        },
        provider: "apple-fm",
        modelId: "system",
        model,
      });
      assert(streamFn);
      const signal = new AbortController().signal;
      const stream = await streamFn(model, { messages: [] }, { signal, timeoutMs: callMs });
      const result = await stream.result();

      expect(command).toHaveBeenCalledExactlyOnceWith(
        expect.arrayContaining(["run"]),
        expect.objectContaining({
          signal,
          timeoutMs,
          maxOutputBytes: { stdout: 2 * 1024 * 1024, stderr: 8 * 1024 },
          killProcessTree: true,
        }),
      );
      expect(result).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining(`stopped after ${timeoutMs / 1000} seconds`),
      });
    },
  );
}

it("preserves native context errors and rejects malformed helper output", async () => {
  await native.prepare();
  command.mockResolvedValue(success({ error: "Content exceeds the context size of 8192" }));
  await expect(native.run({ messages: [] })).rejects.toThrow("context size of 8192");
  command.mockResolvedValue(success({ text: "partial", toolCalls: [{ name: "unknown" }] }));
  await expect(native.run({ messages: [] })).rejects.toThrow();
});
