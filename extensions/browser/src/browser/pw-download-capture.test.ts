import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as outputFiles from "./output-files.js";
import { observeOutputWriteSettlement } from "./output-files.test-support.js";
import {
  createDownloadCaptureForPage,
  type BrowserDownloadCaptureOptions,
} from "./pw-download-capture.js";
import { ensurePageState } from "./pw-session-state.js";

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
  const browserPath = "/browser-only/playwright-artifacts/finished-download";
  const contents = Buffer.from([0, 255, 10, 13, 200, 0, 7]);

  async function openRemotePage(beforeRead: () => Promise<void> = async () => {}) {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-remote-download-"));
    onTestFinished(async () => await fs.rm(outputRoot, { recursive: true, force: true }));
    const detach = vi.fn(async () => {});
    const page = Object.assign(new EventEmitter(), {
      context: () => ({
        newCDPSession: async () => {
          let selected: unknown;
          let offset = 0;
          return {
            send: async (method: string, params: Record<string, unknown>) => {
              if (method === "DOM.setFileInputFiles") {
                selected = params.files;
              }
              if (method === "IO.read") {
                await beforeRead();
                expect(selected).toEqual([browserPath]);
                const data = contents.subarray(offset, (offset += 4)).toString("base64");
                return { data, base64Encoded: true, eof: offset >= contents.length };
              }
              return {
                frameTree: { frame: { id: "main" } },
                executionContextId: 1,
                result: { objectId: "object" },
                uuid: "blob-id",
              };
            },
            detach,
          };
        },
      }),
    });
    const emit = () =>
      page.emit("download", {
        url: () => "https://example.com/report.bin",
        suggestedFilename: () => "report.bin",
        page: () => page,
        path: async () => browserPath,
        saveAs: async (outputPath: string) => await fs.copyFile(browserPath, outputPath),
        cancel: async () => {},
      });
    const outputPath = path.join(outputRoot, "report.bin");
    const capture = (
      options: BrowserDownloadCaptureOptions = {},
      state = { downloadWaiterDepth: 0 },
    ) =>
      createDownloadCaptureForPage(page, state, 5_000, {
        mode: "explicit",
        outputPath,
        outputRoot,
        ...options,
      }).promise;
    return { page, emit, detach, capture, outputRoot, outputPath };
  }

  it("saves the browser's bytes now and for a path requested afterwards", async () => {
    const f = await openRemotePage();
    const saved = f.capture();
    f.emit();
    await saved;
    await expect(fs.readFile(f.outputPath)).resolves.toEqual(contents);

    const state = ensurePageState(f.page as never);
    f.emit();
    const pendingDownload = state.unreportedDownloads![0]!;
    const managed = (await pendingDownload.saved).path;
    onTestFinished(async () => await fs.rm(managed, { force: true }));
    const laterPath = path.join(f.outputRoot, "later.bin");
    await f.capture({ pendingDownload, outputPath: laterPath }, state);
    await expect(fs.readFile(laterPath)).resolves.toEqual(contents);
  });

  it("stops reading and publishes nothing when the request is cancelled", async () => {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await openRemotePage(async () => {
      reading.resolve();
      await release.promise;
    });
    const { write, writeSettled } = observeOutputWriteSettlement(outputFiles);
    onTestFinished(() => write.mockRestore());
    const controller = new AbortController();
    const outcome = expect(f.capture({ signal: controller.signal })).rejects.toThrow("cancelled");
    f.emit();
    await reading.promise;
    controller.abort(new Error("request cancelled"));
    await outcome;
    expect(f.detach).toHaveBeenCalledOnce();
    release.resolve();
    await writeSettled.promise;
    await expect(fs.readdir(f.outputRoot)).resolves.toEqual([]);
  });
});
