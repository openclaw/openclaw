import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import {
  createHostEscapeFixture,
  createSandbox,
  expectOnlyCanonicalPathCommands,
  createSandboxFsBridge,
  expectMkdirpAllowsExistingDirectory,
  getScriptsFromCalls,
  installFsBridgeTestHarness,
  mockedExecDockerRaw,
  mockedOpenRootFile,
  withTempDir,
} from "./fs-bridge.test-helpers.js";

const bridgeFor = (workspaceDir: string) =>
  createSandboxFsBridge({
    sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
  });

installFsBridgeTestHarness();

it("allows mkdirp when boundary open reports io for an existing directory", async () => {
  await expectMkdirpAllowsExistingDirectory({ forceBoundaryIoFallback: true });
});

it.each(["file", "directory", "hardlink"] as const)(
  "rejects pre-existing host %s escapes before content access",
  async (kind) => {
    await withTempDir("openclaw-fs-bridge-", async (stateDir) => {
      const { workspaceDir, outsideFile } = await createHostEscapeFixture(stateDir);
      if (process.platform === "win32") {
        return;
      }
      try {
        await (kind === "hardlink" ? fs.link : fs.symlink)(
          kind === "directory" ? path.dirname(outsideFile) : outsideFile,
          path.join(workspaceDir, "link.txt"),
        );
      } catch (err) {
        if (kind === "hardlink" && (err as NodeJS.ErrnoException).code === "EXDEV") {
          return;
        }
        throw err;
      }

      const bridge = bridgeFor(workspaceDir);
      await expect(
        kind === "directory"
          ? bridge.mkdirp({ filePath: "link.txt" })
          : bridge.readFile({ filePath: "link.txt" }),
      ).rejects.toThrow(kind === "hardlink" ? /hardlink|sandbox/i : /Symlink escapes/);
      if (kind === "directory") {
        expect(mockedExecDockerRaw).not.toHaveBeenCalled();
      } else {
        expectOnlyCanonicalPathCommands();
      }
    });
  },
);

it.runIf(process.platform !== "win32")("rejects FIFO swaps at descriptor open", async () => {
  await withTempDir("openclaw-fs-bridge-fifo-swap-", async (stateDir) => {
    const workspaceDir = path.join(stateDir, "workspace");
    const filePath = path.join(workspaceDir, "live.pipe");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(filePath, "regular");
    const bridge = bridgeFor(workspaceDir);
    let swapped = false;
    const swapToFifo = () => {
      fsSync.unlinkSync(filePath);
      expect(spawnSync("mkfifo", [filePath]).status).toBe(0);
      swapped = true;
    };
    const realLstat = fs.lstat.bind(fs);
    using lstat = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stat = await realLstat(...args);
      if (!swapped && String(args[0]) === filePath && args[1]?.bigint === true) {
        swapToFifo();
      }
      return stat;
    });
    const realOpenSync = fsSync.openSync.bind(fsSync);
    using openSync = vi.spyOn(fsSync, "openSync").mockImplementation((target, flags, mode) => {
      if (path.resolve(String(target)) === filePath) {
        if (typeof flags !== "number" || (flags & fsSync.constants.O_NONBLOCK) === 0) {
          throw new Error("sandbox read descriptor open is blocking");
        }
        if (!swapped) {
          swapToFifo();
        }
      }
      return realOpenSync(target, flags, mode);
    });

    void openSync;
    void lstat;
    await expect(bridge.readFile({ filePath: "live.pipe" })).rejects.toThrow(
      /boundary checks|cannot read/i,
    );
    expect(swapped).toBe(true);
    expectOnlyCanonicalPathCommands();
  });
});

it("re-validates target before the pinned write helper runs", async () => {
  mockedOpenRootFile
    .mockImplementationOnce(async () => ({ ok: false, reason: "path" }))
    .mockImplementationOnce(async () => ({
      ok: false,
      reason: "validation",
      error: new Error("Hardlinked path is not allowed"),
    }));

  const bridge = createSandboxFsBridge({ sandbox: createSandbox() });
  await expect(bridge.writeFile({ filePath: "b.txt", data: "hello" })).rejects.toThrow(
    /hardlinked path/i,
  );

  expect(getScriptsFromCalls().join("\n")).not.toContain("os.replace(");
});

it("stops a bounded read between chunks when the caller aborts", async () => {
  await withTempDir("openclaw-fs-bridge-abort-", async (stateDir) => {
    const workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const size = 1024 * 1024;
    await fs.writeFile(path.join(workspaceDir, "clip.bin"), Buffer.alloc(size));
    const bridge = createSandboxFsBridge({
      sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
    });
    const stop = new AbortController();
    const read = fsSync.read;
    let received = 0;
    const spy = vi.spyOn(fsSync, "read").mockImplementation(((...args: unknown[]) => {
      const done = args[5] as (error: unknown, bytesRead: number, buffer: unknown) => void;
      return (read as (...input: unknown[]) => void)(
        ...args.slice(0, 5),
        (error: unknown, bytesRead: number, buffer: unknown) => {
          received += bytesRead;
          stop.abort(new Error("Stopped by user"));
          done(error, bytesRead, buffer);
        },
      );
    }) as typeof fsSync.read);
    try {
      await expect(
        bridge.readFile({ filePath: "clip.bin", maxBytes: 2 * size, signal: stop.signal }),
      ).rejects.toThrow("Stopped by user");
    } finally {
      spy.mockRestore();
    }
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(size);
  });
});

it("keeps the byte limit and contents for a cancellable bounded read", async () => {
  await withTempDir("openclaw-fs-bridge-bounded-", async (stateDir) => {
    const workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const bytes = Buffer.alloc(200_000, 7);
    await fs.writeFile(path.join(workspaceDir, "clip.bin"), bytes);
    const bridge = createSandboxFsBridge({
      sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
    });
    const signal = new AbortController().signal;
    const data = await bridge.readFile({ filePath: "clip.bin", maxBytes: bytes.length, signal });
    expect(data.equals(bytes)).toBe(true);
    await expect(
      bridge.readFile({ filePath: "clip.bin", maxBytes: bytes.length - 1, signal }),
    ).rejects.toThrow(`File exceeds ${bytes.length - 1} bytes`);
  });
});
