import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi, type Mock } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { GeneratedVideoAsset } from "../video-generation/types.js";
import { runCapability } from "./capability-cli.test-harness.js";
import { formatEnvelopeForText } from "./capability-cli/output.js";
import { runCapabilityCommand } from "./capability-cli/providers-command.js";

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
    loadConfig: Mock;
    generateVideo: Mock;
    runtime: { log: Mock; writeStdout: Mock; writeJson: Mock; error: Mock; exit: Mock };
  };
  generateVideo: (...args: string[]) => Promise<void>;
  primeGeneratedVideoUrl: (url: string) => void;
  mockVideoFetch: (body: ConstructorParameters<typeof Response>[0]) => Mock;
  outputFixture: (extension: string, original: string) => Promise<OutputFixture>;
  expectOutputFile: (fixture: OutputFixture, contents: string) => Promise<void>;
  expectRuntimeErrorContains: (expected: string) => void;
}): void {
  const recoveryUrl = "https://video.example.test/finished.mp4?signature=synthetic-signature";
  const recoveryVideo: GeneratedVideoAsset = {
    url: recoveryUrl,
    delivery: "link",
    mimeType: "video/mp4",
    fileName: "finished.mp4",
    metadata: { internalDetail: "not-for-cli" },
  };
  const recoveryOutput = {
    url: recoveryUrl,
    delivery: "link",
    mimeType: "video/mp4",
    fileName: "finished.mp4",
    metadata: { taskId: "completed-task", status: "SUCCEEDED" },
  };

  function primeRecovery(videos: GeneratedVideoAsset[] = [recoveryVideo]): void {
    mocks.generateVideo.mockResolvedValue({
      provider: "vydra",
      model: "veo3",
      attempts: [],
      videos,
      metadata: { taskId: "completed-task", status: "SUCCEEDED", internalDetail: "not-for-cli" },
    });
  }

  function expectRecoveryOutput(json: boolean, ok: boolean): void {
    if (json) {
      expect(mocks.runtime.writeJson).toHaveBeenCalledTimes(1);
      expect(mocks.runtime.writeJson).toHaveBeenCalledWith({
        ok,
        capability: "video.generate",
        transport: "local",
        provider: "vydra",
        model: "veo3",
        attempts: [],
        outputs: [recoveryOutput],
        normalization: undefined,
        ignoredOverrides: undefined,
        ...(ok
          ? {}
          : {
              error:
                "Generated video is available as a link only; --output was not written. No output files were changed.",
            }),
      });
      expect(mocks.runtime.log).not.toHaveBeenCalled();
      expect(mocks.runtime.writeStdout).not.toHaveBeenCalled();
    } else {
      expect(mocks.runtime.writeStdout).toHaveBeenCalledTimes(1);
      expect(mocks.runtime.log).not.toHaveBeenCalled();
      const rendered = String(mocks.runtime.writeStdout.mock.calls[0]?.[0]);
      expect(rendered).toContain(ok ? "video.generate via local" : "video.generate failed:");
      expect(JSON.parse(rendered.split("\n").at(-1) ?? "")).toEqual(recoveryOutput);
      expect(rendered).not.toContain("not-for-cli");
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    }
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.generateVideo).toHaveBeenCalledTimes(1);
  }

  it.each(
    [false, true].flatMap((json) =>
      [false, true].map((allowPrivateNetwork) => ({ json, allowPrivateNetwork })),
    ),
  )(
    "returns marked recovery links without fetching or following private redirects (json=$json, private opt-in=$allowPrivateNetwork)",
    async ({ json, allowPrivateNetwork }) => {
      mocks.loadConfig.mockReturnValue({
        models: { providers: { vydra: { request: { allowPrivateNetwork } } } },
      });
      primeRecovery();
      const fetchMock = mockVideoFetch(Buffer.from("unexpected-download"));
      fetchMock.mockResolvedValueOnce(
        Response.redirect("http://127.0.0.2:40123/private-video.mp4"),
      );
      const output = await import("./media-output.js");
      const writeAsset = vi.spyOn(output, "writeOutputAsset");
      const resolveTarget = vi.spyOn(output, "resolveOutputAssetTarget");

      await runCapability("video", "generate", "--prompt", "recovery", ...(json ? ["--json"] : []));

      expectRecoveryOutput(json, true);
      expect(mocks.generateVideo.mock.calls[0]?.[0]).toMatchObject({
        cfg: { models: { providers: { vydra: { request: { allowPrivateNetwork } } } } },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(writeAsset).not.toHaveBeenCalled();
      expect(resolveTarget).not.toHaveBeenCalled();
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
    },
  );

  it.each(
    [false, true].flatMap((json) =>
      ["existing", "missing", "mixed"].map((target) => ({ json, target })),
    ),
  )(
    "refuses file output before touching a $target batch (json=$json)",
    async ({ json, target }) => {
      const fixture = await outputFixture(".mp4", "keep-existing-video");
      const indexedPath = path.join(fixture.dir, "result-1.mp4");
      if (target === "mixed") {
        await fs.writeFile(indexedPath, "keep-existing-index");
      }
      primeRecovery(
        target === "mixed"
          ? [
              { buffer: Buffer.from("new-buffered-video"), mimeType: "video/mp4" },
              { url: "https://video.example.test/ordinary.mp4", mimeType: "video/mp4" },
              recoveryVideo,
            ]
          : undefined,
      );
      const fetchMock = mockVideoFetch(Buffer.from("unexpected-download"));
      const output = await import("./media-output.js");
      const writeAsset = vi.spyOn(output, "writeOutputAsset");
      const resolveTarget = vi.spyOn(output, "resolveOutputAssetTarget");
      const publishAsset = vi.spyOn(output, "publishOutputAssetFile");
      const { ExitError } = await import("../runtime.js");
      mocks.runtime.exit.mockImplementationOnce((code: number) => {
        throw new ExitError(code);
      });
      const requested =
        target === "missing"
          ? path.join(fixture.dir, "not-created", "video.mp4")
          : fixture.outputPath;

      await expect(
        runCapability(
          "video",
          "generate",
          "--prompt",
          "recovery",
          "--output",
          requested,
          ...(json ? ["--json"] : []),
        ),
      ).rejects.toMatchObject({ name: "ExitError", code: 1 });

      expectRecoveryOutput(json, false);
      expect(mocks.runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(writeAsset).not.toHaveBeenCalled();
      expect(resolveTarget).not.toHaveBeenCalled();
      expect(publishAsset).not.toHaveBeenCalled();
      if (target === "mixed") {
        expect(await fs.readFile(indexedPath, "utf8")).toBe("keep-existing-index");
        expect(await fs.readFile(fixture.outputPath, "utf8")).toBe("keep-existing-video");
        expect((await fs.readdir(fixture.dir)).toSorted()).toEqual(["result-1.mp4", "result.mp4"]);
      } else {
        await expectOutputFile(fixture, "keep-existing-video");
      }
    },
  );

  it.each([
    { url: "https://user:synthetic-secret@video.example.test/finished.mp4", json: false },
    { url: "https://video.example.test/finished.mp4?auth_token=synthetic-secret", json: true },
    { url: "not-a-url", json: false },
    { url: undefined, json: true },
  ])("withholds unshareable marked links (json=$json, url=$url)", async ({ url, json }) => {
    primeRecovery([{ ...recoveryVideo, url }]);
    const fetchMock = mockVideoFetch(Buffer.from("unexpected-download"));

    await expect(
      runCapability("video", "generate", "--prompt", "recovery", ...(json ? ["--json"] : [])),
    ).rejects.toThrow("exit 1");

    expectRuntimeErrorContains("Video asset at index 0 has no shareable recovery URL");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    expect(mocks.runtime.writeStdout).not.toHaveBeenCalled();
    expect(mocks.runtime.log).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.runtime.error.mock.calls)).not.toContain("synthetic-secret");
  });

  it("prefers complete buffered output over a link hint without fetching or exposing its URL", async () => {
    primeRecovery([
      {
        ...recoveryVideo,
        buffer: Buffer.from("complete-video"),
        url: "https://user:synthetic-secret@video.example.test/finished.mp4",
      },
    ]);
    const fixture = await outputFixture(".mp4", "previous-video");
    const fetchMock = mockVideoFetch(Buffer.from("unexpected-download"));

    await generateVideo("--output", fixture.outputPath);

    await expectOutputFile(fixture, "complete-video");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).toHaveBeenCalledTimes(1);
    expect(mocks.runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        outputs: [{ path: fixture.outputPath, mimeType: "video/mp4", size: 14 }],
      }),
    );
    expect(mocks.runtime.exit).not.toHaveBeenCalled();
    expect(mocks.runtime.writeStdout).not.toHaveBeenCalled();
  });

  it("preserves failure text without recovery outputs", () => {
    expect(
      formatEnvelopeForText({
        ok: false,
        capability: "video.generate",
        transport: "local",
        attempts: [],
        outputs: [],
        error: "original failure",
      }),
    ).toBe("video.generate failed: original failure");
  });

  it("does not select an exit status for other capability commands", async () => {
    await runCapabilityCommand(true, undefined, () => ({ ok: false }));
    expect(mocks.runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ ok: false });
    expect(mocks.runtime.exit).not.toHaveBeenCalled();
    expect(mocks.runtime.error).not.toHaveBeenCalled();
  });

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
            } catch {}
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
