import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider,
} from "../../media-understanding/provider-registry.js";
import type {
  ImageDescriptionRequest,
  ImagesDescriptionRequest,
  MediaUnderstandingProvider,
} from "../../plugin-sdk/media-understanding.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import {
  createRequiredImageTool,
  createMinimaxImageConfig,
  ONE_PIXEL_PNG_B64,
  resolveConfiguredImageModelForTest,
  testing,
} from "./image-tool.test-support.js";
import { createMediaModelPolicyFixture } from "./media-model-policy.test-support.js";

const buildProviderRegistry = buildMediaUnderstandingRegistry;
const readProvider = getMediaUnderstandingProvider;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type ProviderDeps = NonNullable<Parameters<typeof testing.setProviderDepsForTest>[0]>;
type MockImageLoadWebMedia = NonNullable<ProviderDeps["loadWebMedia"]>;

function imageMedia() {
  return {
    buffer: Buffer.from(ONE_PIXEL_PNG_B64, "base64"),
    contentType: "image/png",
    kind: "image" as const,
  };
}

function executeAbortImage(
  signal: AbortSignal,
  paths = ["https://example.test/a.png", "https://example.test/b.png"],
) {
  const tool = createRequiredImageTool({
    config: createMinimaxImageConfig(),
    agentDir: tempDirs.make("openclaw-image-abort-"),
  });
  return tool.execute("t1", { prompt: "Describe the images.", paths }, signal);
}

describe("image tool run abort", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    testing.setProviderDepsForTest();
  });

  function makeDescribeSpies() {
    const describeImage = vi.fn(async (params: ImageDescriptionRequest) => ({
      text: "ok",
      model: params.model,
    }));
    const describeImages = vi.fn(async (params: ImagesDescriptionRequest) => ({
      text: "ok",
      model: params.model,
    }));
    return { describeImage, describeImages };
  }

  function installAbortImageDeps(
    loadWebMedia: MockImageLoadWebMedia,
    spies: ReturnType<typeof makeDescribeSpies>,
    providers: MediaUnderstandingProvider[] = [
      { id: "minimax", capabilities: ["image"] },
      { id: "moonshot", capabilities: ["image"] },
    ],
    resolveModelAsync = resolveConfiguredImageModelForTest,
  ) {
    const providerRegistry = buildProviderRegistry(undefined, undefined, providers);
    testing.setProviderDepsForTest({
      buildProviderRegistry: (overrides, cfg) => buildProviderRegistry(overrides, cfg, providers),
      getMediaUnderstandingProvider: readProvider,
      resolveRegisteredMediaUnderstandingProvider: ({ providerId }) =>
        readProvider(providerId, providerRegistry),
      resolveModelAsync,
      loadWebMedia,
      optimizeImageBufferForWebMedia: async ({ buffer, contentType, fileName }) => ({
        buffer,
        contentType: contentType ?? "image/png",
        kind: "image",
        fileName,
      }),
      describeImageWithModel: spies.describeImage,
      describeImagesWithModel: spies.describeImages,
    });
  }

  it.each([
    { source: "admitted", scenario: "denied override" },
    { source: "admitted", scenario: "permitted fallback" },
    { source: "admitted", scenario: "retired after download" },
    { source: "direct", scenario: "retired after download" },
  ] as const)(
    "preserves $source requester model policy for $scenario",
    async ({ source, scenario }) => {
      let sourceHolds = 0;
      const { cfg, setActive, runWithRequester } = createMediaModelPolicyFixture(
        "image",
        "image-reader",
        source,
        (delta) => {
          sourceHolds += delta;
        },
      );
      const loadWebMedia = vi.fn<MockImageLoadWebMedia>(async () => {
        setActive(scenario !== "retired after download");
        return imageMedia();
      });
      const spies = makeDescribeSpies();
      const resolveModel = vi.fn(resolveConfiguredImageModelForTest);
      installAbortImageDeps(
        loadWebMedia,
        spies,
        [{ id: "test-provider", capabilities: ["image"] }],
        resolveModel,
      );
      const tool = createRequiredImageTool({
        config: cfg,
        agentDir: tempDirs.make("openclaw-image-abort-"),
      });
      const args = {
        paths: ["https://example.test/image.png"],
        prompt: "Answer using this image.",
        model: scenario === "denied override" ? "blocked-alias" : undefined,
      };
      const work = new AsyncWorkScope();
      try {
        const execution = work.track(() => runWithRequester(() => tool.execute("policy", args)));
        if (scenario === "permitted fallback") {
          await expect(execution).resolves.toMatchObject({
            content: [{ type: "text", text: "ok" }],
          });
          expect(spies.describeImage).toHaveBeenCalledWith(
            expect.objectContaining({ provider: "test-provider", model: "allowed" }),
          );
        } else {
          await expect(execution).rejects.toThrow();
          expect(spies.describeImage).not.toHaveBeenCalled();
          expect(spies.describeImages).not.toHaveBeenCalled();
        }
        if (scenario === "denied override") {
          expect(loadWebMedia).not.toHaveBeenCalled();
          expect(resolveModel).not.toHaveBeenCalled();
        }
      } finally {
        await work.drain();
      }
      expect(sourceHolds).toBe(0);
    },
  );

  it("forwards the run signal through the provider request contract", async () => {
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    const loadWebMedia: MockImageLoadWebMedia = vi.fn(async () => imageMedia());
    const spies = makeDescribeSpies();
    installAbortImageDeps(loadWebMedia, spies, [{ id: "minimax", capabilities: ["image"] }]);
    const controller = new AbortController();

    await executeAbortImage(controller.signal);

    expect(spies.describeImages).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it.each(["before execution", "during model resolution"] as const)(
    "skips downloads and provider calls when aborted %s",
    async (phase) => {
      vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
      const loadWebMedia: MockImageLoadWebMedia = vi.fn(async () => imageMedia());
      const spies = makeDescribeSpies();
      const controller = new AbortController();
      const reason = new Error("Image model selection cancelled");
      const modelStarted = createDeferredCore<AbortSignal | undefined>();
      const releaseModel = createDeferredCore();
      const resolveModel = vi.fn(resolveConfiguredImageModelForTest);
      if (phase === "during model resolution") {
        resolveModel.mockImplementation(async (...args) => {
          const abortSignal = args[4]?.abortSignal;
          modelStarted.resolve(abortSignal);
          await racePromiseWithAbortSignal(releaseModel.promise, abortSignal);
          return resolveConfiguredImageModelForTest(...args);
        });
      }
      installAbortImageDeps(loadWebMedia, spies, undefined, resolveModel);

      if (phase === "before execution") {
        controller.abort(reason);
      }
      const execution = executeAbortImage(controller.signal);
      const assertion = expect(execution).rejects.toBe(reason);
      try {
        if (phase === "during model resolution") {
          expect(await modelStarted.promise).toBe(controller.signal);
          controller.abort(reason);
        }
        await assertion;
        expect(loadWebMedia).not.toHaveBeenCalled();
        expect(spies.describeImage).not.toHaveBeenCalled();
        expect(spies.describeImages).not.toHaveBeenCalled();
        if (phase === "during model resolution") {
          expect(resolveModel).toHaveBeenCalledOnce();
        }
      } finally {
        releaseModel.resolve();
        await Promise.allSettled([execution, assertion]);
      }
    },
  );

  it("aborts the sandbox stat for a staged reference", async () => {
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    installAbortImageDeps(async () => imageMedia(), makeDescribeSpies());
    const root = tempDirs.make("openclaw-image-abort-");
    const controller = new AbortController();
    const statStarted = createDeferredCore<AbortSignal | undefined>();
    const releaseStat = createDeferredCore<null>();
    const tool = createRequiredImageTool({
      config: createMinimaxImageConfig(),
      agentDir: root,
      sandbox: {
        root,
        bridge: {
          ...createHostSandboxFsBridge(root),
          stat: async ({ signal }) => {
            statStarted.resolve(signal);
            return await racePromiseWithAbortSignal(releaseStat.promise, signal);
          },
        },
        stagedMediaPaths: new Map([["media://inbound/a.png", "staged-a.png"]]),
      },
    });
    const args = { prompt: "Describe.", paths: ["media://inbound/a.png"] };
    const execution = tool.execute("t1", args, controller.signal);
    const assertion = expect(execution).rejects.toThrow(/abort/i);
    try {
      expect(await statStarted.promise).toBe(controller.signal);
      controller.abort();
      await assertion;
    } finally {
      releaseStat.resolve(null);
      await Promise.allSettled([execution, assertion]);
    }
  });

  it("stops remaining downloads and skips the provider call when aborted mid-run", async () => {
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    const controller = new AbortController();
    const downloadStarted = createDeferredCore();
    const loadWebMedia: MockImageLoadWebMedia = vi.fn(async (_url, options) => {
      const downloadSignal = typeof options === "object" ? options.requestInit?.signal : undefined;
      expect(downloadSignal).toBe(controller.signal);
      downloadStarted.resolve();
      return await new Promise<never>((_, reject) => {
        downloadSignal?.addEventListener(
          "abort",
          () => reject(new Error("aborted", { cause: downloadSignal.reason })),
          { once: true },
        );
      });
    });
    const spies = makeDescribeSpies();
    installAbortImageDeps(loadWebMedia, spies);

    const execution = executeAbortImage(controller.signal, [
      "https://example.test/a.png",
      "https://example.test/b.png",
      "https://example.test/c.png",
    ]);
    await downloadStarted.promise;
    controller.abort();

    await expect(execution).rejects.toThrow();

    // Only the first image is fetched; the loop exits before the rest and the
    // paid vision provider is never called for the dead run.
    expect(loadWebMedia).toHaveBeenCalledTimes(1);
    expect(spies.describeImage).not.toHaveBeenCalled();
    expect(spies.describeImages).not.toHaveBeenCalled();
  });
});
