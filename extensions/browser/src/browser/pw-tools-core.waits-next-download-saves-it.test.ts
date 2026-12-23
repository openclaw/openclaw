import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { SsrFBlockedError } from "openclaw/plugin-sdk/security-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import type { BrowserDownloadResult } from "./download-types.js";
import { awaitStarted } from "./pw-tools-core.guard-test-support.js";
import {
  getPwToolsCoreSessionMocks,
  getPwToolsCoreNavigationGuardMocks,
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
  setPwToolsCoreCurrentRefLocator,
} from "./pw-tools-core.test-harness.js";

const tmpDirMocks = vi.hoisted(() => ({
  resolvePreferredOpenClawTmpDir: vi.fn(() => "/tmp/openclaw"),
}));
const chromeMocks = vi.hoisted(() => ({
  getChromeWebSocketEndpoint: vi.fn(async () => ({
    url: "ws://127.0.0.1/devtools/browser/mock",
  })),
}));
const clientFetchMocks = vi.hoisted(() => ({
  resolveBrowserRateLimitMessage: vi.fn(() => undefined),
}));
vi.mock("./chrome.js", () => chromeMocks);
vi.mock("./client-fetch.js", () => clientFetchMocks);

const sessionMocks = getPwToolsCoreSessionMocks();
const navigationGuardMocks = getPwToolsCoreNavigationGuardMocks();

const tmpDirModule = await import("openclaw/plugin-sdk/temp-path");
vi.spyOn(tmpDirModule, "resolvePreferredOpenClawTmpDir").mockImplementation(
  tmpDirMocks.resolvePreferredOpenClawTmpDir,
);
const mod = await import("./pw-tools-core.downloads.js");

const target = { cdpPolicy: {}, cdpUrl: "http://127.0.0.1:18792", targetId: "T1" };
const strictPolicy = { dangerouslyAllowPrivateNetwork: false };
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function waitForDownload(
  options: Omit<
    Parameters<typeof mod.waitForDownloadViaPlaywright>[0],
    "cdpUrl" | "targetId" | "cdpPolicy"
  > = {},
) {
  return mod.waitForDownloadViaPlaywright({ ...target, timeoutMs: 1000, ...options });
}
function writer(content: string) {
  return vi.fn(async (outPath: string) => {
    await fs.writeFile(outPath, content, "utf8");
  });
}
function downloadEvent(
  saveAs: ReturnType<typeof vi.fn>,
  filename = "file.bin",
  url = `https://example.com/${filename}`,
  cancel = vi.fn(async () => {}),
) {
  return { url: () => url, suggestedFilename: () => filename, saveAs, cancel };
}

async function savedDownload(
  download: ReturnType<typeof downloadEvent>,
  contents = "saved download",
) {
  const savedPath = path.join(tempDirs.make("openclaw-recovered-download-"), "saved.bin");
  await fs.writeFile(savedPath, contents);
  return {
    download,
    saved: Promise.resolve({
      url: download.url(),
      suggestedFilename: download.suggestedFilename(),
      path: savedPath,
    }),
  };
}

describe("pw-tools-core", () => {
  installPwToolsCoreTestHooks();

  beforeEach(() => {
    for (const fn of Object.values({ ...tmpDirMocks, ...chromeMocks, ...clientFetchMocks })) {
      fn.mockClear();
    }
    tmpDirMocks.resolvePreferredOpenClawTmpDir.mockReturnValue("/tmp/openclaw");
  });

  function withTempDir<T>(run: (tempDir: string) => Promise<T>) {
    return () => run(tempDirs.make("openclaw-browser-download-test-"));
  }

  function requireSaveAsPath(saveAs: ReturnType<typeof vi.fn>): string {
    const savedPath = saveAs.mock.calls[0]?.[0];
    if (typeof savedPath !== "string") {
      throw new Error("expected download saveAs path");
    }
    return savedPath;
  }

  async function expectPathMissing(targetPath: string): Promise<void> {
    await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
  }

  function createDownloadEventHarness() {
    const events = new EventEmitter();
    setPwToolsCoreCurrentPage({ on: events.on.bind(events), off: events.off.bind(events) });
    return {
      deliver: async (download: ReturnType<typeof downloadEvent>) => {
        await Promise.resolve();
        expect(events.listenerCount("download")).toBeGreaterThan(0);
        events.emit("download", download);
      },
      activeHandlerCount: () => events.listenerCount("download"),
    };
  }

  async function expectAtomicDownloadSave(params: {
    saveAs: ReturnType<typeof vi.fn>;
    targetPath: string;
    content: string;
  }) {
    const savedPath = requireSaveAsPath(params.saveAs);
    expect(savedPath).not.toBe(params.targetPath);
    await expectPathMissing(path.dirname(savedPath));
    expect(path.basename(savedPath)).toMatch(/\.part$/);
    expect(await fs.readFile(params.targetPath, "utf8")).toBe(params.content);
    await expectPathMissing(savedPath);
  }

  it.runIf(process.platform !== "win32")(
    "does not write outside the output root when a download parent is swapped after save",
    withTempDir(async (tempDir) => {
      const rootDir = path.join(tempDir, "downloads");
      const targetParent = path.join(rootDir, "race");
      const outsideDir = path.join(tempDir, "outside");
      const targetPath = path.join(targetParent, "file.bin");
      await fs.mkdir(targetParent, { recursive: true });
      await fs.mkdir(outsideDir);

      const harness = createDownloadEventHarness();
      let parentSwappedBeforeFinalize = false;
      const saveAs = vi.fn(async (outPath: string) => {
        await fs.writeFile(outPath, "race-content", "utf8");
        const beforeSwap = await fs.lstat(targetParent);
        expect(beforeSwap.isDirectory()).toBe(true);
        expect(beforeSwap.isSymbolicLink()).toBe(false);
        await fs.rm(targetParent, { recursive: true, force: true });
        await fs.symlink(outsideDir, targetParent);
        const afterSwap = await fs.lstat(targetParent);
        expect(afterSwap.isSymbolicLink()).toBe(true);
        parentSwappedBeforeFinalize = true;
      });

      const p = waitForDownload({ path: targetPath, rootDir });

      await harness.deliver(downloadEvent(saveAs));

      await expect(p).rejects.toMatchObject({ code: "not-file" });
      expect(parentSwappedBeforeFinalize).toBe(true);
      await expect(fs.readdir(outsideDir)).resolves.toStrictEqual([]);
    }),
  );

  it("lets only the latest overlapping explicit waiter save the download", async () => {
    const harness = createDownloadEventHarness();
    const state = sessionMocks.ensurePageState();
    const cancel = vi.fn(async () => {});
    const saveAs = writer("latest-content");
    const first = waitForDownload();
    void first.catch(() => {});
    const latest = waitForDownload();

    await Promise.resolve();
    expect(state.downloadWaiterDepth).toBe(2);
    await harness.deliver(downloadEvent(saveAs, "latest.bin", undefined, cancel));

    await expect(first).rejects.toThrow("superseded by another waiter");
    await expect(latest).resolves.toMatchObject({ suggestedFilename: "latest.bin" });
    expect(cancel).not.toHaveBeenCalled();
    expect(saveAs).toHaveBeenCalledOnce();
    expect(state.downloadWaiterDepth).toBe(0);
    expect(harness.activeHandlerCount()).toBe(0);
  });

  it("keeps a claimed saved file separate from a concurrent future-download waiter", async () => {
    const harness = createDownloadEventHarness();
    const saved = downloadEvent(writer("saved download"), "saved.pdf");
    Object.assign(sessionMocks.ensurePageState(), {
      unreportedDownloads: [await savedDownload(saved)],
    });
    const recovered = waitForDownload();
    const future = waitForDownload();
    void future.catch(() => {});

    await expect(recovered).resolves.toMatchObject({ suggestedFilename: "saved.pdf" });
    await harness.deliver(downloadEvent(writer("next download"), "next.pdf"));
    const next = await future;
    expect(next.suggestedFilename).toBe("next.pdf");
    await expect(fs.readFile(next.path, "utf8")).resolves.toBe("next download");
  });

  it("rejects a missing saved file without losing the next download", async () => {
    createDownloadEventHarness();
    const missing = await savedDownload(downloadEvent(writer("missing"), "missing.bin"));
    const next = await savedDownload(downloadEvent(writer("next"), "next.bin"), "next");
    await fs.rm((await missing.saved).path);
    Object.assign(sessionMocks.ensurePageState(), {
      unreportedDownloads: [missing, next],
    });

    await expect(waitForDownload()).rejects.toThrow("Saved download is no longer available");
    const recovered = await waitForDownload();
    expect(recovered).toEqual(await next.saved);
    await expect(fs.readFile(recovered.path, "utf8")).resolves.toBe("next");
  });

  it.each([
    "policy denial",
    "temporary DNS failure",
    "guard cleanup failure",
    "guard cleanup cancellation",
  ])("continues recovery after a %s", async (mode) => {
    createDownloadEventHarness();
    const first = downloadEvent(writer("first"), "first.bin");
    const next = downloadEvent(writer("next"), "next.bin");
    Object.assign(sessionMocks.ensurePageState(), {
      unreportedDownloads: [await savedDownload(first, "first"), await savedDownload(next, "next")],
    });
    const controller = new AbortController();
    const failure =
      mode === "policy denial"
        ? new SsrFBlockedError("download URL blocked by policy")
        : mode === "temporary DNS failure"
          ? Object.assign(new Error("DNS lookup failed"), { code: "EAI_AGAIN" })
          : new Error("Browser navigation did not settle before authority cleanup");
    if (mode === "guard cleanup failure" || mode === "guard cleanup cancellation") {
      sessionMocks.withPageNavigationRequestGuard.mockImplementationOnce(async ({ action }) => {
        const result = await action("https://example.test/");
        if (mode === "guard cleanup cancellation") {
          controller.abort(failure);
          return result;
        }
        throw failure;
      });
    } else {
      navigationGuardMocks.assertBrowserNavigationResultAllowed.mockRejectedValueOnce(failure);
    }

    await expect(
      waitForDownload({ ssrfPolicy: strictPolicy, signal: controller.signal }),
    ).rejects.toBe(failure);
    const recovered = await waitForDownload({ ssrfPolicy: strictPolicy });
    const expected = mode === "policy denial" ? "next" : "first";
    expect(recovered.suggestedFilename).toBe(`${expected}.bin`);
    await expect(fs.readFile(recovered.path, "utf8")).resolves.toBe(expected);
    expect(first.saveAs).not.toHaveBeenCalled();
    expect(next.saveAs).not.toHaveBeenCalled();
  });

  it("keeps the original export recoverable after a validation timeout", async () => {
    createDownloadEventHarness();
    const saving = createDeferred<BrowserDownloadResult>();
    void saving.promise.catch(() => {});
    const validating = createDeferred<void>();
    const releaseValidation = createDeferred<void>();
    navigationGuardMocks.assertBrowserNavigationResultAllowed.mockImplementationOnce(async () => {
      validating.resolve();
      await releaseValidation.promise;
    });
    const download = downloadEvent(
      writer("saved download"),
      "export.pdf",
      undefined,
      vi.fn(async () => {
        saving.reject(new Error("Original export was cancelled"));
      }),
    );
    Object.assign(sessionMocks.ensurePageState(), {
      unreportedDownloads: [{ download, saved: saving.promise }],
    });
    const pending = waitForDownload({
      ssrfPolicy: strictPolicy,
      timeoutMs: 20,
    });
    const outcome = pending.catch((error: unknown) => error);
    await validating.promise;
    await expect(outcome).resolves.toMatchObject({
      message: "Timeout waiting for download",
    });
    releaseValidation.resolve();
    const original = await savedDownload(download);
    saving.resolve(await original.saved);

    const recovered = await waitForDownload({ ssrfPolicy: strictPolicy });
    expect(recovered.suggestedFilename).toBe("export.pdf");
    await expect(fs.readFile(recovered.path, "utf8")).resolves.toBe("saved download");
  });

  it("retries a failed recovered-file write under the requested output root", async () => {
    createDownloadEventHarness();
    const saveAs = writer("saved download").mockRejectedValueOnce(
      new Error("Destination write failed"),
    );
    const download = downloadEvent(saveAs, "export.pdf");
    Object.assign(sessionMocks.ensurePageState(), {
      unreportedDownloads: [await savedDownload(download)],
    });
    const rootDir = tempDirs.make("openclaw-recovered-output-");
    await expect(
      waitForDownload({ path: path.join(rootDir, "copy.pdf"), rootDir }),
    ).rejects.toThrow("Destination write failed");

    const recovered = await waitForDownload({ rootDir });
    expect(path.dirname(recovered.path)).toBe(await fs.realpath(rootDir));
    await expect(fs.readFile(recovered.path, "utf8")).resolves.toBe("saved download");
  });

  it(
    "finishes an admitted clicked download after its caller retires",
    withTempDir(async (tempDir) => {
      const harness = createDownloadEventHarness();

      const clicked = createDeferred<void>();
      let current = true;
      const click = vi.fn(async () => {
        current = false;
        clicked.resolve();
      });
      setPwToolsCoreCurrentRefLocator({ click });

      const saveAs = writer("report-content");
      const download = downloadEvent(saveAs, "report.pdf");

      const targetPath = path.join(tempDir, " report.pdf ");
      const neighborPath = path.join(tempDir, "report.pdf");
      await fs.writeFile(neighborPath, "existing neighbor");
      const p = mod.downloadViaPlaywright({
        ...target,
        ref: "e12",
        path: targetPath,
        timeoutMs: 1000,
        assertCurrent: async () => {
          if (!current) {
            throw new Error("Dashboard revoked after click");
          }
        },
      });

      await awaitStarted(clicked.promise, p);
      await harness.deliver(download);

      const res = await p;
      await expectAtomicDownloadSave({ saveAs, targetPath, content: "report-content" });
      await expect(fs.realpath(res.path)).resolves.toBe(await fs.realpath(targetPath));
      await expect(fs.readFile(neighborPath, "utf8")).resolves.toBe("existing neighbor");
    }),
  );

  it.each(["waited", "clicked"])(
    "stops a %s download when the attachment's own frame request is denied",
    async (mode) => {
      await withTempDir(async (tempDir) => {
        createDownloadEventHarness();
        setPwToolsCoreCurrentRefLocator({ click: vi.fn(async () => {}) });
        const denied = new Error("browser navigation blocked by policy");
        // The guard cancels a denied subframe document without failing the
        // action; the capture must still stop instead of running to its timeout.
        sessionMocks.withPageNavigationRequestGuard.mockImplementationOnce(
          async ({ action, onPolicyDenied, page }) => {
            const pending = action(page.url());
            onPolicyDenied?.({ state: "subframe", error: denied });
            return await pending;
          },
        );
        const targetPath = path.join(tempDir, "report.pdf");

        await expect(
          mode === "waited"
            ? waitForDownload({ path: targetPath, ssrfPolicy: strictPolicy })
            : mod.downloadViaPlaywright({
                ...target,
                ref: "e12",
                path: targetPath,
                timeoutMs: 1000,
                ssrfPolicy: strictPolicy,
              }),
        ).rejects.toThrow("browser navigation blocked by policy");
      })();
    },
  );

  it.each(["waited", "clicked"])(
    "rejects a policy-denied %s download before saving it",
    async (mode) => {
      await withTempDir(async (tempDir) => {
        const harness = createDownloadEventHarness();
        const targetPath = path.join(tempDir, "metadata.bin");
        const saveAs = vi.fn(async () => {});
        const cancel = vi.fn(async () => {});
        const click = vi.fn(async () => {});
        setPwToolsCoreCurrentRefLocator({ click });
        navigationGuardMocks.assertBrowserNavigationResultAllowed.mockRejectedValueOnce(
          new Error("browser navigation blocked by policy"),
        );

        const pending =
          mode === "waited"
            ? waitForDownload({ path: targetPath, ssrfPolicy: strictPolicy })
            : mod.downloadViaPlaywright({
                ...target,
                ref: "e12",
                path: targetPath,
                timeoutMs: 1000,
                ssrfPolicy: strictPolicy,
              });

        await harness.deliver(
          downloadEvent(saveAs, "metadata.bin", "http://169.254.169.254/latest/meta-data/", cancel),
        );

        await expect(pending).rejects.toThrow("browser navigation blocked by policy");
        expect(saveAs).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledOnce();
        expect(click).toHaveBeenCalledTimes(mode === "clicked" ? 1 : 0);
        expect(navigationGuardMocks.assertBrowserNavigationResultAllowed).toHaveBeenCalledWith({
          url: "http://169.254.169.254/latest/meta-data/",
          ssrfPolicy: strictPolicy,
          browserProxyMode: undefined,
          // Both paths carry the policy-denial signal the capture stops on.
          signal: expect.any(AbortSignal),
        });
      })();
    },
  );

  it.runIf(process.platform !== "win32")(
    "replaces a hardlink path without overwriting the outside inode",
    withTempDir(async (tempDir) => {
      const outsidePath = path.join(tempDir, "outside.txt");
      await fs.writeFile(outsidePath, "outside-before", "utf8");
      const linkedPath = path.join(tempDir, "linked.txt");
      await fs.link(outsidePath, linkedPath);
      const outsideBefore = await fs.stat(outsidePath);

      const harness = createDownloadEventHarness();
      const saveAs = writer("download-content");
      const p = waitForDownload({ path: linkedPath });

      await harness.deliver(downloadEvent(saveAs));

      await expect(p).resolves.toMatchObject({ path: linkedPath });
      await expectAtomicDownloadSave({
        saveAs,
        targetPath: linkedPath,
        content: "download-content",
      });
      const outsideAfter = await fs.stat(outsidePath);
      const linkedAfter = await fs.stat(linkedPath);
      expect(await fs.readFile(outsidePath, "utf8")).toBe("outside-before");
      expect(outsideAfter).toMatchObject({
        dev: outsideBefore.dev,
        ino: outsideBefore.ino,
      });
      expect([linkedAfter.dev, linkedAfter.ino]).not.toEqual([outsideAfter.dev, outsideAfter.ino]);
    }),
  );

  it("sanitizes suggested download filenames to prevent traversal escapes", async () => {
    tmpDirMocks.resolvePreferredOpenClawTmpDir.mockReturnValue("/tmp/openclaw-preferred");
    const harness = createDownloadEventHarness();
    const saveAs = writer("download-content");
    const pending = waitForDownload();
    await harness.deliver(
      downloadEvent(saveAs, "../../../../etc/passwd", "https://example.com/evil"),
    );
    const res = await pending;
    const outPath = requireSaveAsPath(saveAs);
    expect(typeof outPath).toBe("string");
    const expectedRootedDownloadsDir = await fs.realpath(
      path.resolve(path.join(path.sep, "tmp", "openclaw-preferred", "downloads")),
    );
    const relativeStagedPath = path.relative(expectedRootedDownloadsDir, outPath);
    expect(relativeStagedPath.startsWith(`..${path.sep}`)).toBe(false);
    expect(path.isAbsolute(relativeStagedPath)).toBe(false);
    await expectPathMissing(path.dirname(outPath));
    await expect(fs.realpath(path.dirname(res.path))).resolves.toBe(expectedRootedDownloadsDir);
    expect(path.basename(outPath)).toContain(path.basename(res.path));
    expect(path.basename(outPath)).toMatch(/\.part$/);
    expect(path.basename(res.path)).toMatch(/-passwd$/);
    await expectPathMissing(outPath);
    await expect(fs.readFile(res.path, "utf8")).resolves.toBe("download-content");
    expect(path.normalize(res.path)).toContain(
      path.normalize(`${path.join("tmp", "openclaw-preferred", "downloads")}${path.sep}`),
    );
  });
});
