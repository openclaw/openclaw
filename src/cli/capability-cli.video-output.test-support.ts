import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi, type Mock } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";

type OutputFixture = { dir: string; outputBase: string; outputPath: string };

export function registerVideoOutputCapabilityCliTests({
  mocks,
  generateVideo,
  primeGeneratedVideoUrl,
  mockVideoFetch,
  outputFixture,
  expectOutputFile,
  expectRuntimeErrorContains,
}: {
  mocks: {
    generateVideo: Mock;
    runtime: { writeJson: Mock; error: Mock; exit: Mock };
  };
  generateVideo: (...args: string[]) => Promise<void>;
  primeGeneratedVideoUrl: (url: string) => void;
  mockVideoFetch: (body: ConstructorParameters<typeof Response>[0]) => Mock;
  outputFixture: (extension: string, original: string) => Promise<OutputFixture>;
  expectOutputFile: (fixture: OutputFixture, contents: string) => Promise<void>;
  expectRuntimeErrorContains: (expected: string) => void;
}): void {
  it("preserves atomic video output on stream failure and accepted interruptions", async () => {
    primeGeneratedVideoUrl("https://example.com/broken-video.mp4");
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial-video"));
        controller.error(new Error("video stream exploded"));
      },
    });
    mockVideoFetch(broken);
    const failed = await outputFixture(".mp4", "keep-existing-video");
    await expect(generateVideo("--output", failed.outputBase)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("video stream exploded");
    await expectOutputFile(failed, "keep-existing-video");

    for (const phase of ["during", "before"] as const) {
      vi.clearAllMocks();
      const scope = new AsyncWorkScope();
      const fixture = await outputFixture(".mp4", "keep-existing-video");
      const stopReason = new DOMException("CLI stopping (SIGINT)", "AbortError");
      if (phase === "before") {
        const fetchMock = mockVideoFetch(Buffer.from("video-bytes"));
        mocks.generateVideo.mockImplementationOnce(async () => {
          scope.beginClose(stopReason);
          return {
            provider: "vydra",
            model: "veo3",
            attempts: [],
            videos: [
              {
                url: "https://example.com/late-video.mp4",
                mimeType: "video/mp4",
                fileName: "late.mp4",
              },
            ],
          };
        });
        await scope.track(() => generateVideo("--output", fixture.outputBase));
        expect(fetchMock).not.toHaveBeenCalled();
      } else {
        primeGeneratedVideoUrl("https://example.com/generated-video.mp4");
        const started = createDeferredCore();
        const release = createDeferredCore();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("partial-video"));
            await release.promise;
            try {
              controller.enqueue(new TextEncoder().encode("-bytes"));
              controller.close();
            } catch {
              // Cancellation has already closed the download body.
            }
          },
        });
        const downloadSignal = createDeferredCore<AbortSignal | undefined>();
        const fetchMock = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
          downloadSignal.resolve(init?.signal);
          started.resolve();
          return new Response(stream, { headers: { "content-type": "video/mp4" } });
        });
        vi.stubGlobal("fetch", fetchMock);
        const running = scope.track(() => generateVideo("--output", fixture.outputBase));
        await started.promise;
        scope.beginClose(stopReason);
        release.resolve();
        await running;
        expect((await downloadSignal.promise)?.reason).toBe(stopReason);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
      await expectOutputFile(fixture, "keep-existing-video");
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
    }
  });

  it("refuses to overwrite existing files when streaming video output rewrites extension or adds index suffixes", async () => {
    primeGeneratedVideoUrl("https://example.com/generated-video.mp4");
    mockVideoFetch(Buffer.from("new-video-bytes"));
    const fixture = await outputFixture(".mp4", "keep-existing-mp4");
    const requestedMov = `${fixture.outputBase}.mov`;

    await expect(generateVideo("--output", requestedMov)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Refusing to overwrite existing file at derived output path");
    await expectOutputFile(fixture, "keep-existing-mp4");

    vi.clearAllMocks();
    const multiFixture = await outputFixture(".mp4", "keep-base-mp4");
    const suffixedPath = path.join(
      multiFixture.dir,
      `${path.basename(multiFixture.outputBase)}-1.mp4`,
    );
    await fs.writeFile(suffixedPath, "keep-existing-index-1");
    mocks.generateVideo.mockResolvedValue({
      provider: "vydra",
      model: "veo3",
      attempts: [],
      videos: [
        { url: "https://example.com/video-1.mp4", mimeType: "video/mp4", fileName: "video-1.mp4" },
        { url: "https://example.com/video-2.mp4", mimeType: "video/mp4", fileName: "video-2.mp4" },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(Buffer.from("new-video-bytes"), {
            headers: { "content-type": "video/mp4" },
          }),
      ),
    );

    await expect(generateVideo("--output", multiFixture.outputPath)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Refusing to overwrite existing file at derived output path");
    expect(await fs.readFile(suffixedPath, "utf8")).toBe("keep-existing-index-1");

    vi.clearAllMocks();
    primeGeneratedVideoUrl("https://example.com/generated-video.mp4");
    mockVideoFetch(Buffer.from("replacement-video-bytes"));
    await generateVideo("--output", fixture.outputPath);
    await expectOutputFile(fixture, "replacement-video-bytes");

    vi.clearAllMocks();
    const prevNativeMode = process.env.OPENCLAW_FS_SAFE_NATIVE_MODE;
    process.env.OPENCLAW_FS_SAFE_NATIVE_MODE = "off";
    try {
      const freshMov = path.join(fixture.dir, "fresh-non-native.mov");
      const freshMp4 = path.join(fixture.dir, "fresh-non-native.mp4");
      primeGeneratedVideoUrl("https://example.com/generated-video.mp4");
      mockVideoFetch(Buffer.from("non-native-video-bytes"));
      await generateVideo("--output", freshMov);
      expect(await fs.readFile(freshMp4, "utf8")).toBe("non-native-video-bytes");
    } finally {
      if (prevNativeMode === undefined) {
        delete process.env.OPENCLAW_FS_SAFE_NATIVE_MODE;
      } else {
        process.env.OPENCLAW_FS_SAFE_NATIVE_MODE = prevNativeMode;
      }
    }

    vi.clearAllMocks();
    const mpegTarget = path.join(fixture.dir, "clip.mpeg");
    const mpgSibling = path.join(fixture.dir, "clip.mpg");
    await fs.writeFile(mpgSibling, "keep-existing-mpg");
    mocks.generateVideo.mockResolvedValue({
      provider: "vydra",
      model: "veo3",
      attempts: [],
      videos: [
        {
          buffer: Buffer.from("buffered-mpeg-bytes"),
          mimeType: "video/mpeg",
          fileName: "generated.mpg",
        },
      ],
    });
    await generateVideo("--output", mpegTarget);
    expect(await fs.readFile(mpegTarget, "utf8")).toBe("buffered-mpeg-bytes");
    expect(await fs.readFile(mpgSibling, "utf8")).toBe("keep-existing-mpg");
  });
}
