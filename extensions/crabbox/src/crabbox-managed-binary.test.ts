import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import JSZip from "jszip";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { buildTimeoutAbortSignal, createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as processRuntime from "openclaw/plugin-sdk/process-runtime";
import type { SpawnResult } from "openclaw/plugin-sdk/process-runtime";
import * as network from "openclaw/plugin-sdk/ssrf-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import * as tar from "tar/raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import { ensureManagedCrabboxBinary } from "../cli-runtime-api.js";
import {
  CRABBOX_MIN_VERSION,
  probeCrabboxVersion,
  resolveManagedCrabboxBinaryPath,
} from "./crabbox-managed-binary.js";
import type { CrabboxCommandRunner } from "./crabbox-worker-command.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function versionResult(version: string): SpawnResult {
  return commandResult({ stdout: `crabbox version ${version}` });
}
const runCommand: CrabboxCommandRunner = async ([binary]) =>
  versionResult(await fs.readFile(binary!, "utf8"));

function download(body: BodyInit, init?: ResponseInit) {
  return {
    response: new Response(body, init),
    finalUrl: "https://github.com",
    release: async () => {},
  };
}

async function fixture(version = "0.66.0") {
  const root = tempDirs.make("crabbox-managed-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const candidate = path.join(root, "operator-crabbox");
  await fs.writeFile(candidate, version);
  const binary = resolveManagedCrabboxBinaryPath(env);
  const directory = path.dirname(binary);
  const parent = path.dirname(directory);
  const executable = path.basename(binary);
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const extension = platform === "windows" ? "zip" : "tar.gz";
  const asset = `crabbox_${CRABBOX_MIN_VERSION}_${platform}_${arch}.${extension}`;
  const files = {
    [executable]: CRABBOX_MIN_VERSION,
    "companion-helper": "keep me",
    "crabbox-runtime/manifest.json": '{"runtime":"fixture"}',
    "crabbox-runtime/linux-amd64": "runtime-pack-fixture",
  };
  let archive: Buffer;
  if (platform === "windows") {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(files)) {
      zip.file(name, content);
    }
    archive = await zip.generateAsync({ type: "nodebuffer" });
  } else {
    const source = path.join(root, "source");
    await fs.mkdir(source);
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
      await fs.writeFile(path.join(source, name), content, { mode: 0o755 });
    }
    const archivePath = path.join(root, asset);
    await tar.c({ cwd: source, file: archivePath, gzip: true }, Object.keys(files));
    archive = await fs.readFile(archivePath);
  }
  const checksums = `${createHash("sha256").update(archive).digest("hex")}  ${asset}\n`;
  const fetch = vi.spyOn(network, "fetchWithSsrFGuard").mockImplementation(async ({ url }) => ({
    ...download(url.endsWith("/checksums.txt") ? checksums : new Uint8Array(archive)),
    finalUrl: url,
  }));
  const options = { binary: candidate, env, runCommand };
  const read = (name = executable, from = directory) => fs.readFile(path.join(from, name), "utf8");
  const expectFiles = async (expected: Record<string, string>, from = directory) => {
    expect(await Promise.all(Object.keys(expected).map((name) => read(name, from)))).toEqual(
      Object.values(expected),
    );
  };
  return {
    root,
    env,
    candidate,
    binary,
    directory,
    parent,
    executable,
    asset,
    archive,
    checksums,
    fetch,
    ensure: (overrides: { runCommand?: CrabboxCommandRunner; signal?: AbortSignal } = {}) =>
      ensureManagedCrabboxBinary({ ...options, ...overrides }),
    read,
    expectFiles,
    expectRecovery: async (content: string | undefined) => {
      const backups = (await fs.readdir(parent)).filter((name) =>
        name.startsWith(`${path.basename(directory)}.recovery-`),
      );
      expect(backups).toHaveLength(1);
      const recovery = path.join(parent, backups[0]!);
      await expectFiles(
        {
          "operator-note": "preserve this",
          ...(content === undefined ? {} : { [executable]: content }),
        },
        recovery,
      );
      return recovery;
    },
    entries: () => fs.readdir(parent),
    damage: async (content?: string) => {
      await fs.mkdir(directory, { recursive: true });
      if (content !== undefined) {
        await fs.writeFile(binary, content);
      }
      await fs.writeFile(path.join(directory, "operator-note"), "preserve this");
    },
    installed: {
      binary,
      version: CRABBOX_MIN_VERSION,
      rejected: expect.stringContaining("outdated"),
    },
  };
}

describe("managed Crabbox", () => {
  it.each(["0.81.0-local.g22111202", "missing"])(
    "keeps the managed fallback when the deployed default is %s",
    async (version) => {
      const test = await fixture();
      const deployed = path.join(test.root, "deployed-crabbox");
      if (version !== "missing") {
        await fs.writeFile(deployed, version);
      }
      const probes = vi.fn(runCommand);
      await expect(
        ensureManagedCrabboxBinary({
          binary: test.candidate,
          fallbackBinary: deployed,
          env: test.env,
          runCommand: probes,
        }),
      ).resolves.toEqual(test.installed);
      expect(probes.mock.calls.some(([argv]) => argv[0] === deployed)).toBe(true);
      if (version === "missing") {
        await expect(fs.access(deployed)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await fs.readFile(deployed, "utf8")).toBe(version);
      }
    },
  );

  it("cancels during the deployed-default probe before managed acquisition", async () => {
    const test = await fixture();
    const deployed = path.join(test.root, "deployed-crabbox");
    const controller = new AbortController();
    await expect(
      ensureManagedCrabboxBinary({
        binary: test.candidate,
        fallbackBinary: deployed,
        env: test.env,
        signal: controller.signal,
        runCommand: async (argv, options) => {
          if (argv[0] === deployed) {
            controller.abort(new Error("deployment probe cancelled"));
            return versionResult("0.82.0+local.g22111202");
          }
          return runCommand(argv, options);
        },
      }),
    ).rejects.toThrow("deployment probe cancelled");
    expect(test.fetch).not.toHaveBeenCalled();
    await expect(fs.access(test.env.OPENCLAW_STATE_DIR)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("probes the executable in the caller's supplied environment and working directory", async () => {
    const root = tempDirs.make("crabbox-probe-env-");
    const binary = path.join(root, "crabbox");
    const env = { PATH: root, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const command = vi.spyOn(processRuntime, "runCommandWithTimeout").mockResolvedValue({
      ...versionResult(CRABBOX_MIN_VERSION),
      stdout: `crabbox ${CRABBOX_MIN_VERSION}`,
    });

    await expect(ensureManagedCrabboxBinary({ binary, env, cwd: root })).resolves.toEqual({
      binary,
      version: CRABBOX_MIN_VERSION,
    });
    expect(command).toHaveBeenCalledExactlyOnceWith(
      [binary, "--version"],
      expect.objectContaining({ baseEnv: env, cwd: root }),
    );
  });

  it("keeps a supported configured binary through startup contention", async () => {
    const test = await fixture("999.0.0");
    const started = createDeferred<void>();
    const delayedRunner: CrabboxCommandRunner = async (argv, options) => {
      const result = await runCommand(argv, options);
      if (argv[0] !== test.candidate) {
        return result;
      }
      const deadline = buildTimeoutAbortSignal({
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
      const completed = createDeferred<typeof result>();
      const timer = setTimeout(() => completed.resolve(result), 7_000);
      const onAbort = () =>
        completed.resolve({ ...result, stdout: "", code: 124, termination: "timeout" });
      deadline.signal?.addEventListener("abort", onAbort, { once: true });
      started.resolve();
      try {
        return await completed.promise;
      } finally {
        clearTimeout(timer);
        deadline.signal?.removeEventListener("abort", onAbort);
        deadline.cleanup();
      }
    };
    vi.useFakeTimers();
    const pending = test.ensure({ runCommand: delayedRunner });
    const result = expect(pending).resolves.toEqual({ binary: test.candidate, version: "999.0.0" });
    await started.promise;
    await vi.advanceTimersByTimeAsync(7_000);
    vi.useRealTimers();
    await result;
    expect(test.fetch).not.toHaveBeenCalled();
    await expect(fs.access(test.env.OPENCLAW_STATE_DIR)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("upgrades an old candidate, preserves its distribution, and reuses it offline", async () => {
    const test = await fixture("0.85.0");
    await expect(test.ensure()).resolves.toEqual(test.installed);
    expect(await fs.readFile(test.candidate, "utf8")).toBe("0.85.0");
    await test.expectFiles({
      "companion-helper": "keep me",
      "crabbox-runtime/manifest.json": '{"runtime":"fixture"}',
      "crabbox-runtime/linux-amd64": "runtime-pack-fixture",
    });
    if (process.platform !== "win32") {
      for (const name of [test.executable, "companion-helper", "crabbox-runtime/linux-amd64"]) {
        expect((await fs.stat(path.join(test.directory, name))).mode & 0o111).toBe(0o111);
      }
    }
    await fs.writeFile(test.binary, "0.85.2");
    test.fetch.mockRejectedValue(new Error("offline"));
    await expect(test.ensure()).resolves.toEqual({
      ...test.installed,
      version: "0.85.2",
    });
    expect(await test.entries()).toEqual([path.basename(test.directory)]);
  });

  it("installs when the selected executable is missing", async () => {
    const test = await fixture();
    await fs.rm(test.candidate);
    await expect(test.ensure()).resolves.toEqual({
      ...test.installed,
      rejected: expect.stringContaining("indeterminate"),
    });
  });

  it("surfaces inspection failures without downloading or replacing the executable", async () => {
    const test = await fixture();
    await test.damage(CRABBOX_MIN_VERSION);
    await expect(test.ensure()).resolves.toEqual(test.installed);
    const failure = Object.assign(new Error("managed executable inspection failed"), {
      code: "EACCES",
    });
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      if (String(args[0]) === test.binary) {
        throw failure;
      }
      return await lstat(...args);
    });

    await expect(test.ensure()).rejects.toBe(failure);
    expect(test.fetch).not.toHaveBeenCalled();
    await test.expectFiles({
      [test.executable]: CRABBOX_MIN_VERSION,
      "operator-note": "preserve this",
    });
    expect(await test.entries()).toEqual([path.basename(test.directory)]);
  });

  it.each([
    {
      finalUrl: "https://release-assets.githubusercontent.com/private?sig=secret",
      requestId: "ABCD:12345:ABC123:DEF456:6789ABCD",
      retry: "45",
      remaining: "0",
      reset: "1797696000",
      detail:
        " host=release-assets.githubusercontent.com requestId=ABCD:12345:ABC123:DEF456:6789ABCD retryAfter=45 remaining=0 reset=1797696000",
    },
    {
      finalUrl: "https://github.com.invalid/private?sig=secret",
      requestId: "abcd:1234:abc:def:12345678, private",
      retry: "45s",
      remaining: "-1",
      reset: "12345678901234567890",
      detail: "",
    },
  ])(
    "bounds checksum HTTP diagnostics for $finalUrl",
    async ({ finalUrl, requestId, retry, remaining, reset, detail }) => {
      const test = await fixture();
      const release = vi.fn(async () => {});
      test.fetch.mockResolvedValueOnce({
        ...download("private body", {
          status: 403,
          headers: {
            "x-github-request-id": requestId,
            "retry-after": retry,
            "x-ratelimit-remaining": remaining,
            "x-ratelimit-reset": reset,
            "x-forwarded-host": "private.invalid",
            "set-cookie": "private",
          },
        }),
        finalUrl,
        release,
      });
      await expect(test.ensure()).rejects.toMatchObject({
        message: `Crabbox release download failed for checksums.txt (HTTP 403${detail})`,
      });
      expect(test.fetch).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(await test.entries()).toEqual([]);
    },
  );

  it("rejects mismatched archive bytes without publication and permits a later retry", async () => {
    const test = await fixture();
    test.fetch.mockResolvedValueOnce(download(`${"0".repeat(64)}  ${test.asset}\n`));
    await expect(test.ensure()).rejects.toThrow("checksum mismatch");
    expect(await test.entries()).toEqual([]);
    expect(await fs.readFile(test.candidate, "utf8")).toBe("0.66.0");
    await expect(test.ensure()).resolves.toEqual(test.installed);
  });

  it("keeps release writes inside the original staging directory after a download await", async () => {
    const test = await fixture();
    const external = path.join(test.root, "external");
    await fs.mkdir(external);
    const fetch = test.fetch.getMockImplementation()!;
    test.fetch.mockImplementation(async (params) => {
      if (!params.url.endsWith("/checksums.txt")) {
        const staging = (await test.entries()).find((entry) => entry.startsWith(".install-"))!;
        const stagingPath = path.join(test.parent, staging);
        await fs.rename(stagingPath, path.join(test.root, "original-staging"));
        await fs.symlink(external, stagingPath, process.platform === "win32" ? "junction" : "dir");
      }
      return fetch(params);
    });

    await expect(test.ensure()).rejects.toThrow();
    expect(await fs.readdir(external)).toEqual([]);
    await expect(fs.access(test.binary)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["advertised", "streamed"])(
    "rejects %s oversized checksums and releases the transport before cleanup",
    async (size) => {
      const test = await fixture();
      const cancelled = createDeferred<void>();
      const release = vi.fn(async () => {
        await cancelled.promise;
      });
      test.fetch.mockResolvedValueOnce({
        response: new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(64 * 1024 + 1));
            },
            cancel() {
              cancelled.resolve();
              throw new Error("cancellation failed");
            },
          }),
          size === "advertised" ? { headers: { "content-length": String(64 * 1024 + 1) } } : {},
        ),
        finalUrl: "https://github.com",
        release,
      });
      await expect(test.ensure()).rejects.toThrow(/bytes|large/i);
      expect(release).toHaveBeenCalledOnce();
      expect(await test.entries()).toEqual([]);
    },
  );

  it("rejects an executable whose version disagrees with the verified release", async () => {
    const test = await fixture();
    const staleRunner: CrabboxCommandRunner = async (argv, options) => ({
      ...(await runCommand(argv, options)),
      stdout: "crabbox version 0.55.0",
    });
    await expect(test.ensure({ runCommand: staleRunner })).rejects.toThrow(
      `does not satisfy ${CRABBOX_MIN_VERSION}`,
    );
    expect(await test.entries()).toEqual([]);
  });

  it("shares an acquisition while cancellation only abandons the cancelling caller", async () => {
    const test = await fixture();
    const started = createDeferred<void>();
    const finish = createDeferred<void>();
    test.fetch.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return download(test.checksums);
    });
    const retained = test.ensure();
    await started.promise;
    const controller = new AbortController();
    const cancellationReady = createDeferred<void>();
    const addEventListener = controller.signal.addEventListener.bind(controller.signal);
    vi.spyOn(controller.signal, "addEventListener").mockImplementation(
      (type, listener, options) => {
        addEventListener(type, listener, options);
        if (type === "abort") {
          cancellationReady.resolve();
        }
      },
    );
    const cancelled = test.ensure({ signal: controller.signal });
    const cancelledResult = expect(cancelled).rejects.toThrow("caller stopped");
    await cancellationReady.promise;
    controller.abort(new Error("caller stopped"));
    try {
      await cancelledResult;
      await expect(fs.access(test.binary)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      finish.resolve();
      await retained;
    }
    await expect(retained).resolves.toEqual(test.installed);
    expect(test.fetch).toHaveBeenCalledTimes(2);
  });

  it("cancels an abandoned download, joins its cleanup, and can retry", async () => {
    const test = await fixture();
    const started = createDeferred<void>();
    test.fetch.mockImplementationOnce(async ({ signal }) => {
      started.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(toErrorObject(signal!.reason, "aborted")), {
          once: true,
        });
      });
      throw new Error("unreachable");
    });
    const controller = new AbortController();
    const pending = test.ensure({ signal: controller.signal });
    const result = expect(pending).rejects.toThrow("caller stopped");
    await started.promise;
    controller.abort(new Error("caller stopped"));
    await result;
    expect(await test.entries()).toEqual([]);
    await expect(test.ensure()).resolves.toEqual(test.installed);
  });

  it.each(["missing", "corrupt"])(
    "repairs a %s managed executable while preserving the previous directory",
    async (damage) => {
      const test = await fixture();
      await test.damage(damage === "missing" ? undefined : damage);
      await expect(test.ensure()).resolves.toEqual(test.installed);
      expect(await test.read()).toBe(CRABBOX_MIN_VERSION);
      expect(await fs.readFile(test.candidate, "utf8")).toBe("0.66.0");
      await test.expectRecovery(damage === "missing" ? undefined : damage);
      expect(await test.entries()).toHaveLength(2);
    },
  );

  it.each(["publication", "cleanup"] as const)(
    "preserves recovery across %s failure",
    async (phase) => {
      const test = await fixture();
      await test.damage("corrupt");
      const failure = Object.assign(new Error(`${phase} blocked`), { code: "EACCES" });
      const rename = fs.rename,
        rm = fs.rm;
      const mutation =
        phase === "publication"
          ? vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
              if (
                target === test.directory &&
                typeof source === "string" &&
                path.basename(source) === "distribution"
              ) {
                throw failure;
              }
              await rename(source, target);
            })
          : vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
              if (typeof target === "string" && path.basename(target).startsWith(".install-")) {
                throw failure;
              }
              await rm(target, options);
            });
      const pending = test.ensure();
      if (phase === "publication") {
        await expect(pending).rejects.toMatchObject({ cause: failure });
      } else {
        await expect(pending).rejects.toBe(failure);
      }
      const recovery = await test.expectRecovery("corrupt");
      if (phase === "publication") {
        await expect(pending).rejects.toThrow(recovery);
        await expect(fs.access(test.directory)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await test.entries()).toEqual([path.basename(recovery)]);
      } else {
        expect(await test.read()).toBe(CRABBOX_MIN_VERSION);
        test.fetch.mockRejectedValue(new Error("offline"));
      }
      if (phase === "publication") {
        mutation.mockRestore();
      }
      await expect(test.ensure()).resolves.toEqual(test.installed);
      expect(await test.expectRecovery("corrupt")).toBe(recovery);
      expect(await test.read()).toBe(CRABBOX_MIN_VERSION);
    },
  );

  it("refuses a symlinked managed directory without changing its target", async () => {
    const test = await fixture();
    const external = path.join(test.root, "external");
    await fs.mkdir(external);
    await fs.writeFile(path.join(external, test.executable), "0.54.0");
    await fs.mkdir(test.parent, { recursive: true });
    await fs.symlink(external, test.directory, process.platform === "win32" ? "junction" : "dir");
    await expect(test.ensure()).rejects.toThrow("must be a regular directory");
    expect(await test.read(test.executable, external)).toBe("0.54.0");
    expect(test.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { transfer: "progress", elapsedMs: 160_000, succeeds: true },
    { transfer: "stall", elapsedMs: 30_000, succeeds: false },
    { transfer: "trickle", elapsedMs: 600_000, succeeds: false },
  ] as const)(
    "bounds a $transfer download by progress and total duration",
    async ({ transfer, elapsedMs, succeeds }) => {
      const test = await fixture();
      const started = createDeferred<void>();
      const chunks = Array.from({ length: elapsedMs / 20_000 }, () => createDeferred<void>());
      test.fetch.mockImplementation(async ({ url, signal, timeoutMs }) => {
        if (url.endsWith("/checksums.txt")) {
          return download(test.checksums);
        }
        const deadline = buildTimeoutAbortSignal({ signal, timeoutMs });
        let timer: ReturnType<typeof setTimeout> | undefined;
        let offset = 0;
        let requested = 0;
        let abort: () => void = () => {};
        let finishPull = () => {};
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              abort = () => {
                clearTimeout(timer);
                controller.error(deadline.signal?.reason);
                finishPull();
              };
              deadline.signal?.addEventListener("abort", abort, { once: true });
            },
            pull(controller) {
              started.resolve();
              chunks[requested]?.resolve();
              requested += 1;
              return new Promise<void>((resolve) => {
                finishPull = resolve;
                if (transfer !== "stall") {
                  timer = setTimeout(() => {
                    const size = transfer === "trickle" ? 1 : Math.ceil(test.archive.length / 8);
                    controller.enqueue(
                      new Uint8Array(test.archive.subarray(offset, offset + size)),
                    );
                    offset += size;
                    if (offset >= test.archive.length) {
                      controller.close();
                    }
                    resolve();
                  }, 20_000);
                }
              });
            },
            cancel() {
              clearTimeout(timer);
              finishPull();
            },
          },
          { highWaterMark: 0 },
        );
        return {
          response: new Response(body),
          finalUrl: url,
          refreshTimeout: deadline.refresh,
          release: async () => {
            clearTimeout(timer);
            deadline.signal?.removeEventListener("abort", abort);
            deadline.cleanup();
          },
        };
      });
      vi.useFakeTimers();
      let settled = false;
      const result = test
        .ensure()
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await started.promise;
      for (let elapsed = 0; elapsed < elapsedMs; elapsed += 20_000) {
        if (transfer !== "stall") {
          await chunks[elapsed / 20_000]!.promise;
        }
        await vi.advanceTimersByTimeAsync(Math.min(20_000, elapsedMs - elapsed) - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      vi.useRealTimers();
      await expect(result).resolves.toEqual(
        succeeds ? test.installed : expect.objectContaining({ name: "TimeoutError" }),
      );
      if (!succeeds) {
        expect(await test.entries()).toEqual([]);
      }
    },
  );
});

describe("Crabbox version admission", () => {
  it("reports a redacted version failure without retaining private error data", async () => {
    const token = "synthetic-version-secret-0123456789";
    const cause = Object.assign(
      new Error(`output capture failed token=${token}`, {
        cause: new Error(`nested token=${token}`),
      }),
      { stdout: token, stderr: token },
    );
    const probe = await probeCrabboxVersion("crabbox", async () => {
      throw cause;
    });
    expect(probe).toMatchObject({
      status: "indeterminate",
      reason: expect.stringContaining(
        "Crabbox version command execution failed: output capture failed",
      ),
    });
    expect(inspect(probe, { depth: null })).not.toContain(token);
    expect(probe).not.toHaveProperty("cause");
  });

  it.each([
    ["0.83.2", "outdated"],
    ["0.84.0", "outdated"],
    ["0.85.0", "outdated"],
    ["0.85.0+build.1", "outdated"],
    ["0.85.1-rc.1", "outdated"],
    ["0.85.1", "supported"],
    ["0.85.1+build.1", "supported"],
    ["0.85.2", "supported"],
    ["unparseable", "indeterminate"],
    ["0.9007199254740993.0", "indeterminate"],
  ])("classifies %s as %s", async (version, status) => {
    await expect(
      probeCrabboxVersion("crabbox", async () => versionResult(version)),
    ).resolves.toMatchObject({ status });
  });
});
