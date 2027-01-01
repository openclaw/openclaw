import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as outputFiles from "./output-files.js";
import { observeOutputWriteSettlement } from "./output-files.test-support.js";
import {
  createDownloadCaptureForPage,
  type BrowserDownloadCaptureOptions,
  saveBrowserDownload,
} from "./pw-download-capture.js";
import { isSandboxBrowser } from "./pw-session-cdp-transport.js";
import { ensurePageState } from "./pw-session-state.js";
import * as pwSession from "./pw-session.js";
import { downloadViaPlaywright, waitForDownloadViaPlaywright } from "./pw-tools-core.downloads.js";
import { runActionExecution } from "./pw-tools-core.interactions.execution.js";
import { navigateViaPlaywright } from "./pw-tools-core.snapshot.js";

vi.mock("./pw-session.js", { spy: true });
vi.mock("./pw-session-cdp-transport.js", { spy: true });

const pendingOr = <T>(outcome: Promise<T>) => Promise.race([outcome, Promise.resolve("pending")]);

function makeCapture({
  timeout = 1_000,
  download = {},
  ...options
}: BrowserDownloadCaptureOptions & {
  timeout?: number;
  download?: {
    filename?: string;
    url?: string;
    saveAs?: (tempPath: string) => Promise<void>;
    cancel?: () => Promise<void>;
  };
} = {}) {
  const page = new EventEmitter();
  const state = { downloadWaiterDepth: 0 };
  const saveAs = vi.fn(download.saveAs ?? (async () => {}));
  const cancel = vi.fn(download.cancel ?? (async () => {}));
  const capture = createDownloadCaptureForPage(page, state, timeout, options);
  onTestFinished(capture.cancel);
  const outcome = capture.promise.catch((error: unknown) => error);
  return {
    capture,
    outcome,
    saveAs,
    cancel,
    emit: () =>
      page.emit("download", {
        url: () => download.url ?? "https://example.com/export.csv",
        suggestedFilename: () => download.filename ?? "export.csv",
        saveAs,
        cancel,
      }),
    close: () => page.emit("close"),
    expectReleased: () => {
      expect(state.downloadWaiterDepth).toBe(0);
      expect(page.listenerCount("download")).toBe(0);
      expect(page.listenerCount("close")).toBe(0);
    },
  };
}

describe("Playwright download capture cancellation", () => {
  it.each([false, true])("joins policy rejection or pending page close=%s", async (closed) => {
    const rejection = new Error("download destination blocked by policy");
    const cancelGate = Promise.withResolvers<void>();
    const f = makeCapture({
      beforeSave: () => Promise.reject(rejection),
      cancelOnBeforeSaveError: () => true,
      download: {
        cancel: async () => await cancelGate.promise,
      },
    });
    if (closed) {
      f.close();
      await Promise.resolve();
      await expect(pendingOr(f.outcome)).resolves.toMatchObject({
        message: "Page closed before download started.",
      });
      expect(f.cancel).not.toHaveBeenCalled();
    } else {
      f.emit();
      await vi.waitFor(() => expect(f.cancel).toHaveBeenCalledOnce());
      await expect(pendingOr(f.outcome)).resolves.toBe("pending");
      cancelGate.resolve();
      await expect(f.outcome).resolves.toBe(rejection);
    }
    expect(f.saveAs).not.toHaveBeenCalled();
    f.expectReleased();
  });

  it.for([
    { stage: "validation", mode: "explicit", deadline: true },
    { stage: "validation", mode: "passive", deadline: true },
    { stage: "validation", mode: undefined, deadline: false },
    { stage: "saving", mode: "explicit", deadline: false },
    { stage: "saving", mode: "explicit", deadline: true },
    { stage: "publishing", mode: "explicit", deadline: false },
    { stage: "publishing", mode: "explicit", deadline: true },
  ] as const)(
    "settles interruption during $stage (mode=$mode, deadline=$deadline)",
    async ({ stage, mode, deadline }, { signal }) => {
      const controller = new AbortController();
      const reason = new Error("download request aborted");
      const validating = stage === "validation";
      const publishing = stage === "publishing";
      const fakeClock = deadline || publishing;
      const timeoutMessage = mode === "passive" ? "passive download timeout" : "download timeout";
      const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-download-"));
      const outputPath = path.join(outputRoot, "download.bin");
      const { write, writeSettled } = observeOutputWriteSettlement(outputFiles);
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<string>();
      const beforeSave = vi.fn(async () => {
        started.resolve("");
        await release.promise;
      });
      const originalRename = fs.rename.bind(fs);
      const rename = publishing
        ? vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
            started.resolve("");
            await release.promise;
            await originalRename(source, destination);
          })
        : undefined;
      if (fakeClock) {
        vi.useFakeTimers();
      }
      const f = makeCapture({
        mode,
        outputPath,
        outputRoot,
        timeoutMessage,
        beforeSave: validating ? beforeSave : undefined,
        signal: controller.signal,
        timeout: deadline ? 25 : 1_000,
        download: {
          saveAs: async (tempPath) => {
            await fs.writeFile(tempPath, "download contents", "utf8");
            if (!publishing) {
              started.resolve(tempPath);
              await release.promise;
            }
          },
          cancel: async () => {
            if (!validating) {
              release.resolve();
            }
          },
        },
      });
      try {
        f.emit();
        if (validating) {
          expect(beforeSave).toHaveBeenCalledOnce();
        }
        const partialPath = await withinTest(started.promise, signal);
        f.close();
        if (stage === "saving") {
          await expect(fs.readFile(partialPath, "utf8")).resolves.toBe("download contents");
        }
        if (deadline) {
          await vi.advanceTimersByTimeAsync(25);
        } else {
          controller.abort(reason);
          await (fakeClock ? vi.advanceTimersByTimeAsync(0) : nextTurn());
        }
        if (publishing) {
          expect(await pendingOr(f.outcome)).toBe("pending");
          expect(f.cancel).not.toHaveBeenCalled();
          release.resolve();
          await expect(f.capture.promise).resolves.toMatchObject({ path: outputPath });
          await expect(fs.readFile(outputPath, "utf8")).resolves.toBe("download contents");
        } else {
          if (deadline) {
            await expect(pendingOr(f.outcome)).resolves.toMatchObject({ message: timeoutMessage });
          } else {
            await expect(pendingOr(f.outcome)).resolves.toBe(reason);
          }
          expect(f.cancel).toHaveBeenCalledOnce();
          if (validating) {
            release.resolve();
            await (deadline ? vi.advanceTimersByTimeAsync(0) : nextTurn());
            expect(f.saveAs).not.toHaveBeenCalled();
          } else {
            await withinTest(writeSettled.promise, signal);
            await expect(fs.access(partialPath)).rejects.toMatchObject({ code: "ENOENT" });
            await expect(fs.access(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
          }
        }
        f.expectReleased();
      } finally {
        if (validating) {
          controller.abort(new Error("download test cleanup"));
        }
        release.resolve();
        await f.outcome;
        if (write.mock.calls.length > 0) {
          await writeSettled.promise;
        }
        write.mockRestore();
        rename?.mockRestore();
        vi.useRealTimers();
        await fs.rm(outputRoot, { recursive: true, force: true });
      }
    },
  );
});

describe("downloads that finish on the browser's own filesystem", () => {
  const target = { cdpUrl: "http://127.0.0.1:1", cdpPolicy: {} };
  const browserPath = "/browser-only/report";
  const contents = Buffer.from([0, 255, 10, 13, 200, 0, 7]);

  async function openRemotePage(
    beforeRead: () => Promise<void> = async () => {},
    beforeOpen: () => Promise<void> = async () => {},
    { sandbox = true, beforeProbe = async () => {} } = {},
  ) {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-remote-download-"));
    onTestFinished(async () => await fs.rm(rootDir, { recursive: true, force: true }));
    const browser = { files: [browserPath], streamOpen: false, openPages: [] as object[] };
    const newCDPSession = async (reader: { isClosed: () => boolean }) => {
      if (reader.isClosed()) {
        throw new Error("Target page, context or browser has been closed");
      }
      let selected = "";
      let attached = true;
      let offset = 0;
      const send = async (method: string, params: { files?: string[] }) => {
        selected = params?.files?.[0] ?? selected;
        if (!attached || (method === "IO.read" && !browser.files.includes(selected))) {
          throw new Error(attached ? "Protocol error (IO.read): Read failed" : "Session closed");
        }
        if (method === "Runtime.callFunctionOn" && params && "returnByValue" in params) {
          await beforeProbe();
          return { result: { value: !browser.files.includes(selected) } };
        }
        if (method === "Page.getFrameTree") {
          await beforeOpen();
        }
        browser.streamOpen = method === "IO.read" || (browser.streamOpen && method !== "IO.close");
        if (method === "IO.read") {
          await beforeRead();
          const data = contents.subarray(offset, (offset += 4)).toString("base64");
          return { data, base64Encoded: true, eof: offset >= contents.length };
        }
        const frameTree = { frame: { id: "main" } };
        return { frameTree, executionContextId: 1, result: { objectId: "object" }, uuid: "blob" };
      };
      return { send, detach: async () => void (attached = false) };
    };
    const context = { newCDPSession, browser: () => null, pages: () => browser.openPages };
    const newPage = () =>
      Object.assign(new EventEmitter(), { context: () => context, isClosed: () => false });
    const page = newPage();
    browser.openPages = [page];
    vi.mocked(pwSession.getPageForTargetId).mockResolvedValue(page as never);
    vi.mocked(isSandboxBrowser).mockReturnValue(sandbox);
    const cancel = vi.fn(async () => {});
    const emit = ({
      url = "https://93.184.216.34/report.bin",
      failure = null as string | null,
    } = {}) =>
      page.emit("download", {
        url: () => url,
        suggestedFilename: () => "report.bin",
        page: () => page,
        path: async () => browserPath,
        saveAs: async (output: string) => await fs.copyFile(browserPath, output),
        failure: async () => failure,
        cancel,
      });
    const state = ensurePageState(page as never);
    return { page, newPage, state, browser, emit, cancel, rootDir };
  }

  it("recovers a late download from either copy, until both are gone", async () => {
    const { state, browser, emit, rootDir } = await openRemotePage();
    const recovered = path.join(rootDir, "recovered.bin");
    for (const [managedKept, files] of [
      [false, [browserPath]],
      [true, []],
      [false, []],
    ] as const) {
      browser.files = [browserPath];
      emit();
      const managed = await state.unreportedDownloads![0]!.saved;
      await (managedKept || fs.rm(managed.path));
      browser.files = [...files];
      await fs.rm(recovered, { force: true });
      const result = waitForDownloadViaPlaywright({ ...target, rootDir, path: recovered });
      if (managedKept || files.length) {
        await result;
        await expect(fs.readFile(recovered)).resolves.toEqual(contents);
      } else {
        await expect(result).rejects.toThrow("Download it again");
      }
      expect(state.unreportedDownloads).toEqual([]);
    }
  });

  it("keeps a late download for the next wait after a read that fails in passing", async () => {
    let failing = false;
    const { state, emit, rootDir } = await openRemotePage(async () => {
      if (failing) {
        failing = false;
        throw new Error("Protocol error (IO.read): Read failed");
      }
    });
    emit();
    await fs.rm((await state.unreportedDownloads![0]!.saved).path);
    failing = true;
    const output = path.join(rootDir, "a.bin");
    const wait = () => waitForDownloadViaPlaywright({ ...target, rootDir, path: output });
    await expect(wait()).rejects.toThrow("Read failed");
    await wait();
    await expect(fs.readFile(output)).resolves.toEqual(contents);
  });

  it.each([{ destination: "named" }, { destination: "default" }])(
    "keeps a late download whose first copy fails, for a $destination wait",
    async ({ destination }) => {
      let failing = true;
      const { state, emit, rootDir } = await openRemotePage(async () => {
        if (failing) {
          failing = false;
          throw new Error("Protocol error (IO.read): Read failed");
        }
      });
      emit();
      await expect(state.unreportedDownloads![0]!.saved).rejects.toThrow("Read failed");
      const named = destination === "named" ? { rootDir, path: path.join(rootDir, "a.bin") } : {};
      const result = await waitForDownloadViaPlaywright({ ...target, ...named });
      onTestFinished(async () => await fs.rm(result.path, { force: true }));
      await expect(fs.readFile(result.path)).resolves.toEqual(contents);
      expect(state.unreportedDownloads).toEqual([]);
    },
  );

  it.each([
    { browserCopy: "complete", sandbox: true, kept: true },
    { browserCopy: "refused by policy", sandbox: true, kept: false },
    { browserCopy: "failed", sandbox: true, kept: false },
    { browserCopy: "complete", sandbox: false, kept: false },
  ])(
    "claims a late download whose first save fails before the read: %o",
    async ({ browserCopy, sandbox, kept }) => {
      const { state, emit, cancel, rootDir } = await openRemotePage(undefined, undefined, {
        sandbox,
      });
      const write = vi
        .spyOn(outputFiles, "writeExternalFileWithinOutputRoot")
        .mockRejectedValueOnce(new Error("download directory unavailable"));
      onTestFinished(() => write.mockRestore());
      const refused = browserCopy === "refused by policy";
      if (refused) {
        vi.mocked(pwSession.withPageNavigationRequestGuard).mockImplementationOnce(
          async ({ action }) => await action("http://127.0.0.1/"),
        );
      }
      emit({
        ...(refused ? { url: "http://127.0.0.1/report.bin" } : {}),
        failure: browserCopy === "failed" ? "canceled" : null,
      });
      const first = state.unreportedDownloads![0]!.saved;
      await expect(first).rejects.toThrow("download directory unavailable");
      expect(cancel).toHaveBeenCalledTimes(kept || refused ? 0 : 1);
      expect(state.unreportedDownloads).toHaveLength(kept || refused ? 1 : 0);
      const output = path.join(rootDir, "claimed.bin");
      const ssrfPolicy = { dangerouslyAllowPrivateNetwork: false };
      const wait = waitForDownloadViaPlaywright({
        ...target,
        ...(refused ? { ssrfPolicy } : {}),
        rootDir,
        path: output,
        timeoutMs: 50,
      });
      if (kept) {
        await wait;
        await expect(fs.readFile(output)).resolves.toEqual(contents);
      } else {
        await expect(wait).rejects.toThrow(refused ? /private|internal/i : "Timeout");
      }
      expect(state.unreportedDownloads).toEqual([]);
    },
  );

  it.each([
    [undefined, undefined, false],
    [60_000, undefined, true],
    [120_000, undefined, true],
    [10_000, 60_000, true],
    [60_000, 10_000, false],
    [60_000, undefined, true, "admission"],
    [undefined, undefined, false, "admission"],
  ] as const)(
    "uses one sandbox budget (configured %s, caller %s, succeeds %s, reload %s)",
    async (configured, timeoutMs, succeeds, reload?: "admission") => {
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { state, emit, rootDir, cancel } = await openRemotePage(async () => {
        reading.resolve();
        await release.promise;
      });
      const configure = (ms?: number) =>
        setRuntimeConfigSnapshot({
          timeouts: ms === undefined ? {} : { "plugin.browser.download": ms },
        });
      configure(configured);
      onTestFinished(() => clearRuntimeConfigSnapshot());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      const changeConfig = () => configure(configured === undefined ? 60_000 : undefined);
      const outcome = waitForDownloadViaPlaywright({
        ...target,
        rootDir,
        timeoutMs,
        assertCurrent:
          reload === "admission"
            ? async () => {
                changeConfig();
              }
            : undefined,
      }).then(
        async (saved) => await fs.readFile(saved.path),
        (error: unknown) => String(error),
      );
      await vi.waitFor(() => expect(state.downloadWaiterDepth).toBe(1));
      if (!reload) {
        changeConfig();
      }
      emit();
      await reading.promise;
      try {
        await vi.advanceTimersByTimeAsync(32_000);
      } finally {
        release.resolve();
      }
      if (succeeds) {
        await expect(outcome).resolves.toEqual(contents);
        expect(cancel).not.toHaveBeenCalled();
      } else {
        await expect(outcome).resolves.toMatch(
          timeoutMs ? /Timeout waiting for download/ : /timeout/i,
        );
        expect(cancel).toHaveBeenCalled();
      }
      expect(state.downloadWaiterDepth).toBe(0);
    },
  );

  it.each([undefined, 20_000])(
    "caps a sandbox read during navigation with timeout %s",
    async (timeoutMs) => {
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { emit, cancel } = await openRemotePage(async () => {
        reading.resolve();
        await release.promise;
      });
      setRuntimeConfigSnapshot({ timeouts: { "plugin.browser.download": 3_000 } });
      onTestFinished(() => clearRuntimeConfigSnapshot());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      using deadline = vi.spyOn(AbortSignal, "timeout");
      deadline.mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("read timed out", "TimeoutError")), ms);
        return controller.signal;
      });
      vi.mocked(pwSession.gotoPageWithNavigationGuard).mockImplementationOnce(async () => {
        emit();
        throw new Error("Download is starting");
      });
      const navigation = navigateViaPlaywright({
        ...target,
        url: "https://93.184.216.34/report.bin",
        timeoutMs,
      });
      const outcome = navigation.then(
        async (row) => {
          const saved = row.download;
          if (saved) {
            await fs.rm(saved.path, { force: true });
          }
          return "unexpected success";
        },
        (error: unknown) => (error instanceof Error ? error.name : "unexpected error"),
      );
      try {
        await reading.promise;
        await vi.advanceTimersByTimeAsync(2_999);
        expect(await pendingOr(outcome)).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
      } finally {
        release.resolve();
      }
      await expect(outcome).resolves.toBe("TimeoutError");
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(["abort", "deadline"] as const)(
    "skips file copy if the session attaches after %s",
    async (reason) => {
      const { page, emit, rootDir, state, cancel } = await openRemotePage();
      const attaching = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const detached = Promise.withResolvers<void>();
      const send = vi.fn(async () => {
        throw new Error("Unexpected late read");
      });
      const attach = page.context().newCDPSession;
      page.context().newCDPSession = async (reader) => {
        attaching.resolve();
        await release.promise;
        const session = await attach(reader);
        return {
          send,
          detach: async () => {
            const result = await session.detach();
            detached.resolve();
            return result;
          },
        };
      };
      const write = vi.spyOn(fs, "writeFile");
      onTestFinished(() => write.mockRestore());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      const controller = new AbortController();
      const pending = waitForDownloadViaPlaywright({
        ...target,
        rootDir,
        timeoutMs: 1_000,
        signal: controller.signal,
      });
      const outcome = expect(pending).rejects.toThrow(
        reason === "abort" ? "caller withdrew" : "Timeout waiting for download",
      );
      await vi.waitFor(() => expect(state.downloadWaiterDepth).toBe(1));
      emit();
      await attaching.promise;
      write.mockClear();
      try {
        if (reason === "abort") {
          controller.abort(new Error("caller withdrew"));
        } else {
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await outcome;
      } finally {
        release.resolve();
      }
      await detached.promise;
      expect(cancel).toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([{ callerTimeoutMs: undefined }, { callerTimeoutMs: 60_000 }])(
    "waits for a chunk as long as the caller asked: %o",
    async ({ callerTimeoutMs }) => {
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { page, state, emit, rootDir } = await openRemotePage(async () => {
        reading.resolve();
        await release.promise;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      const options = { outputRoot: rootDir, callerTimeoutMs };
      const saving = createDownloadCaptureForPage(page, state, 60_000, options).promise;
      const outcome = saving.then(
        async (saved) => await fs.readFile(saved.path),
        (error: unknown) => String(error),
      );
      emit();
      await reading.promise;
      await vi.advanceTimersByTimeAsync(32_000);
      release.resolve();
      await expect(outcome).resolves.toEqual(callerTimeoutMs ? contents : expect.any(String));
    },
  );

  it("reads nothing when a cancel arrives while the download is being opened", async () => {
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const beforeRead = vi.fn(async () => {});
    const { page, state, emit, rootDir } = await openRemotePage(beforeRead, async () => {
      opening.resolve();
      await release.promise;
    });
    const { write, writeSettled } = observeOutputWriteSettlement(outputFiles);
    onTestFinished(() => write.mockRestore());
    const controller = new AbortController();
    const options = { outputRoot: rootDir, signal: controller.signal };
    const saving = createDownloadCaptureForPage(page, state, 5_000, options).promise;
    const outcome = expect(saving).rejects.toThrow("request cancelled");
    emit();
    await opening.promise;
    controller.abort(new Error("request cancelled"));
    await outcome;
    await writeSettled.promise;
    release.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(beforeRead).not.toHaveBeenCalled();
  });

  it("reads the browser again for a default wait that lost its managed copy", async () => {
    const { state, emit } = await openRemotePage();
    emit();
    const first = await state.unreportedDownloads![0]!.saved;
    await fs.rm(first.path);
    const result = await waitForDownloadViaPlaywright(target);
    onTestFinished(async () => await fs.rm(result.path, { force: true }));
    await expect(fs.readFile(result.path)).resolves.toEqual(contents);
  });

  it.each([true, false])(
    "streams a missing clicked download only for an attached browser (local filesystem: %s)",
    async (browserFilesystemLocal) => {
      const read = vi.fn(async () => {});
      const { page, state, emit, rootDir } = await openRemotePage(read, undefined, {
        sandbox: false,
      });
      state.roleRefsMode = "aria";
      Object.assign(page, {
        url: () => "https://example.com/",
        locator: () => ({ click: async () => void emit() }),
      });
      const output = path.join(rootDir, "report.bin");
      const saved = downloadViaPlaywright({
        ...target,
        browserFilesystemLocal,
        ref: "f0e2",
        rootDir,
        path: output,
      });
      if (browserFilesystemLocal) {
        await expect(saved).rejects.toThrow("output directory changed");
        expect(read).not.toHaveBeenCalled();
      } else {
        await saved;
        await expect(fs.readFile(output)).resolves.toEqual(contents);
      }
    },
  );

  it("closes the stream at once when a cancel arrives during the missing-file check", async () => {
    const probing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { page, state, browser, emit, rootDir } = await openRemotePage(
      async () => {
        throw new Error("Protocol error (IO.read): Read failed");
      },
      undefined,
      {
        beforeProbe: async () => {
          probing.resolve();
          await release.promise;
        },
      },
    );
    const controller = new AbortController();
    const options = { outputRoot: rootDir, signal: controller.signal };
    const saving = createDownloadCaptureForPage(page, state, 5_000, options).promise;
    const outcome = expect(saving).rejects.toThrow("request cancelled");
    emit();
    await probing.promise;
    controller.abort(new Error("request cancelled"));
    await outcome;
    await vi.waitFor(() => expect(browser.streamOpen).toBe(false));
    release.resolve();
  });

  it("returns the same default copy to a claim that repeats after a retry", async () => {
    let failing = true;
    const { state, emit } = await openRemotePage(async () => {
      if (failing) {
        failing = false;
        throw new Error("Protocol error (IO.read): Read failed");
      }
    });
    emit();
    const pendingDownload = state.unreportedDownloads![0]!;
    await expect(pendingDownload.saved).rejects.toThrow("Read failed");
    const claim = () => saveBrowserDownload(pendingDownload.download, { pendingDownload });
    const first = await claim();
    onTestFinished(async () => await fs.rm(first.path, { force: true }));
    await expect(claim()).resolves.toEqual(first);
  });

  it.each([{ closes: "before" }, { closes: "during" }])(
    "saves a download whose tab closes $closes the copy",
    async ({ closes }) => {
      let closed = closes === "before";
      const { page, newPage, state, browser, emit, rootDir } = await openRemotePage(async () => {
        if (!closed) {
          closed = true;
          throw new Error("Target page, context or browser has been closed");
        }
      });
      browser.openPages = [page, newPage()];
      Object.assign(page, { isClosed: () => closed });
      const capture = createDownloadCaptureForPage(page, state, 5_000, { outputRoot: rootDir });
      emit();
      await expect(fs.readFile((await capture.promise).path)).resolves.toEqual(contents);
    },
  );

  it.each([
    { kind: "explicit", stalled: false },
    { kind: "click", stalled: false },
    { kind: "explicit", stalled: true },
  ])("closes the files of a cancelled download: %o", async ({ kind, stalled }) => {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { page, state, browser, emit, rootDir } = await openRemotePage(async () => {
      reading.resolve();
      await release.promise;
    });
    const { write, writeSettled } = observeOutputWriteSettlement(outputFiles);
    onTestFinished(() => write.mockRestore());
    const controller = new AbortController();
    const { signal } = controller;
    const saving =
      kind === "click"
        ? runActionExecution({ ...target, signal }, true, async () => ({ clicked: emit() }))
        : createDownloadCaptureForPage(page, state, 5_000, { outputRoot: rootDir, signal }).promise;
    const outcome = expect(saving).rejects.toThrow("request cancelled");
    if (kind === "explicit") {
      emit();
    }
    await reading.promise;
    controller.abort(new Error("request cancelled"));
    if (!stalled) {
      release.resolve();
    }
    await outcome;
    await writeSettled.promise;
    await vi.waitFor(() => expect(browser.streamOpen).toBe(false));
    await expect(write.mock.results[0]!.value).rejects.toThrow();
  });
});
