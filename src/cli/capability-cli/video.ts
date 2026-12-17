import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { detectMime, extensionForMime, normalizeMimeType } from "@openclaw/media-core/mime";
import {
  parseStrictFiniteNumber,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import type { Command } from "commander";
import { resolveFilesystemPath } from "../../infra/home-dir.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { createEnumOptionParser } from "../../shared/enum-option.js";
import { positiveDurationError } from "../../shared/positive-duration.js";
import { registerMediaUnderstandingCommand } from "./media-understanding-command.js";
import { formatEnvelopeForText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

const GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;

async function resolveVideoOutputTarget(params: {
  output: string;
  buffer?: Buffer;
  mimeType?: string;
  fileName?: string;
  index: number;
  count: number;
}): Promise<{
  filePath: string;
  mimeType: string | undefined;
  isDerivedTarget: boolean;
}> {
  const resolvedOutput = resolveFilesystemPath(params.output);
  const parsed = path.parse(resolvedOutput);
  const detectedMime = params.buffer
    ? ((await detectMime({ buffer: params.buffer, headerMime: params.mimeType })) ??
      params.mimeType)
    : params.mimeType;
  const normalizedMime = normalizeMimeType(detectedMime);
  const requestedMime = normalizeMimeType(await detectMime({ filePath: resolvedOutput }));
  const ext =
    parsed.ext && requestedMime === normalizedMime
      ? parsed.ext
      : extensionForMime(normalizedMime) || path.extname(params.fileName ?? "") || parsed.ext;
  const filePath =
    params.count <= 1
      ? path.join(parsed.dir, `${parsed.name}${ext}`)
      : path.join(parsed.dir, `${parsed.name}-${String(params.index + 1)}${ext}`);
  return {
    filePath,
    mimeType: normalizedMime ?? params.mimeType,
    isDerivedTarget: params.count > 1 || (Boolean(parsed.ext) && filePath !== resolvedOutput),
  };
}

async function publishVideoOutputFile<T>(params: {
  publishOutputFileAtomically: typeof import("../media-output.js").publishOutputFileAtomically;
  output: string;
  filePath: string;
  isDerivedTarget: boolean;
  writeTemp: (tempPath: string) => Promise<T>;
}): Promise<T> {
  const existingDerivedError = () =>
    new Error(
      `Refusing to overwrite existing file at derived output path ${params.filePath} (requested --output ${params.output}).`,
    );
  if (
    params.isDerivedTarget &&
    (await fs
      .lstat(params.filePath)
      .then(() => true)
      .catch(() => false))
  ) {
    throw existingDerivedError();
  }
  try {
    return await params.publishOutputFileAtomically({
      filePath: params.filePath,
      noClobber: params.isDerivedTarget,
      writeTemp: params.writeTemp,
    });
  } catch (error) {
    if (
      params.isDerivedTarget &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      throw existingDerivedError();
    }
    throw error;
  }
}

const parseVideoOption = createEnumOptionParser();
const VIDEO_RESOLUTIONS = ["360P", "480P", "540P", "720P", "768P", "1080P"] as const;

export function registerVideoCapabilityCommands(capability: Command): void {
  const videoCommand = capability
    .command("video")
    .description("Video generation and description")
    .option("--agent <id>", "Agent whose model and auth state should be used");

  videoCommand
    .command("generate")
    .description("Generate video")
    .requiredOption("--prompt <text>", "Prompt text")
    .option("--model <provider/model>", "Model override")
    .option("--size <size>", "Size hint like 1280x720")
    .option("--aspect-ratio <ratio>", "Aspect ratio hint like 16:9")
    .option("--resolution <value>", "Resolution hint: 360P, 480P, 540P, 720P, 768P, or 1080P")
    .option("--duration <seconds>", "Target duration in seconds")
    .option("--audio", "Enable generated audio when supported")
    .option("--watermark", "Request provider watermark when supported")
    .option("--timeout-ms <ms>", "Provider request timeout in milliseconds")
    .option("--output <path>", "Output path")
    .option(
      "--agent <id>",
      "Agent whose saved provider auth is used (default: agents.defaults.systemAgent.agentId, then the sole agent)",
    )
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, formatEnvelopeForText, async () => {
        const {
          parseOptionalTimeoutMs,
          resolveCapabilityAgentOption,
          requireProviderModelOverride,
          resolveLocalCapabilityAgent,
        } = await import("./shared.js");
        const prompt = String(opts.prompt);
        const agent = resolveCapabilityAgentOption(command, opts.agent);
        const model = opts.model as string | undefined;
        const output = opts.output as string | undefined;
        const resolution = parseVideoOption(opts.resolution, VIDEO_RESOLUTIONS, "video resolution");
        const durationSeconds = parseStrictFiniteNumber(opts.duration);
        if (
          opts.duration !== undefined &&
          (durationSeconds === undefined ||
            parseStrictPositiveInteger(Math.round(durationSeconds)) === undefined)
        ) {
          throw positiveDurationError("--duration", "s");
        }
        const timeoutMs = parseOptionalTimeoutMs(opts.timeoutMs);
        const { getModelsCommandSecretTargetIds } = await import("../model-secret-targets.js");
        const { generateVideo } = await import("../../video-generation/runtime.js");
        const { readResponseWithLimit } = await import("../../infra/http-body.js");
        const { resolveGeneratedMediaMaxBytes } =
          await import("../../media/configured-max-bytes.js");
        const { publishOutputFileAtomically, writeOutputAsset } =
          await import("../media-output.js");
        requireProviderModelOverride(model);
        const { cfg, agentDir } = await resolveLocalCapabilityAgent({
          commandName: "infer video.generate",
          targetIds: getModelsCommandSecretTargetIds(),
          agent,
        });
        const result = await generateVideo({
          cfg,
          agentDir,
          prompt,
          modelOverride: model,
          size: opts.size as string | undefined,
          aspectRatio: opts.aspectRatio as string | undefined,
          resolution,
          durationSeconds,
          audio: opts.audio === true ? true : undefined,
          watermark: opts.watermark === true ? true : undefined,
          timeoutMs,
        });
        const signal = getAsyncWorkSignal();
        const outputs = await Promise.all(
          result.videos.map(async (video, index) => {
            if (!video.buffer && !video.url) {
              throw new Error(`Video asset at index ${index} has neither buffer nor url`);
            }

            signal?.throwIfAborted();

            let videoBuffer = video.buffer;
            if (!videoBuffer && video.url) {
              const downloadProvider = result.provider;
              const downloadUrl = video.url;
              const { assertOkOrThrowHttpError, assertProviderBinaryResponseContent } =
                await import("../../agents/provider-http-errors.js");
              const {
                fetchWithTimeoutGuarded,
                resolveProviderHttpRequestConfig,
                sanitizeConfiguredModelProviderRequest,
              } = await import("../../plugin-sdk/provider-http.js");
              const providerConfig = cfg.models?.providers?.[downloadProvider];
              const { allowPrivateNetwork, dispatcherPolicy } = resolveProviderHttpRequestConfig({
                baseUrl: downloadUrl,
                defaultBaseUrl: downloadUrl,
                request: sanitizeConfiguredModelProviderRequest(providerConfig?.request),
                provider: downloadProvider,
                capability: "video",
                transport: "http",
              });
              const download = await fetchWithTimeoutGuarded(
                downloadUrl,
                { method: "GET", signal },
                GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
                fetch,
                {
                  ...(allowPrivateNetwork ? { ssrfPolicy: { allowPrivateNetwork: true } } : {}),
                  ...(dispatcherPolicy ? { dispatcherPolicy } : {}),
                  auditContext: `${downloadProvider}-generated-video-download`,
                },
              );
              try {
                await assertOkOrThrowHttpError(
                  download.response,
                  `${downloadProvider} generated video download failed`,
                );
                assertProviderBinaryResponseContent(
                  download.response,
                  `${downloadProvider} generated video download`,
                  "video",
                );
                const response = download.response;
                if (output && response.body) {
                  const target = await resolveVideoOutputTarget({
                    output,
                    mimeType: video.mimeType,
                    fileName: video.fileName,
                    index,
                    count: result.videos.length,
                  });
                  const size = await publishVideoOutputFile({
                    publishOutputFileAtomically,
                    output,
                    filePath: target.filePath,
                    isDerivedTarget: target.isDerivedTarget,
                    writeTemp: async (tempPath) => {
                      await pipeline(
                        Readable.fromWeb(
                          response.body as import("node:stream/web").ReadableStream<Uint8Array>,
                        ),
                        createWriteStream(tempPath, { flags: "wx" }),
                        { signal },
                      );
                      const writtenSize = (await fs.stat(tempPath)).size;
                      if (writtenSize === 0) {
                        throw new Error("Generated media output is empty.");
                      }
                      signal?.throwIfAborted();
                      return writtenSize;
                    },
                  });
                  return { path: target.filePath, mimeType: video.mimeType, size };
                }
                const videoMaxBytes = resolveGeneratedMediaMaxBytes(cfg, "video");
                videoBuffer = await readResponseWithLimit(response, videoMaxBytes, {
                  onOverflow: ({ maxBytes }) =>
                    new Error(
                      `${result.provider} generated video download exceeds ${maxBytes} bytes; pass --output to stream large videos to disk`,
                    ),
                });
                if (videoBuffer.byteLength === 0) {
                  throw new Error("Generated media output is empty.");
                }
              } finally {
                await download.release();
              }
            }

            signal?.throwIfAborted();
            if (output) {
              const target = await resolveVideoOutputTarget({
                output,
                buffer: videoBuffer!,
                mimeType: video.mimeType,
                fileName: video.fileName,
                index,
                count: result.videos.length,
              });
              await publishVideoOutputFile({
                publishOutputFileAtomically,
                output,
                filePath: target.filePath,
                isDerivedTarget: target.isDerivedTarget,
                writeTemp: async (tempPath) => {
                  await fs.writeFile(tempPath, videoBuffer!, { flag: "wx" });
                },
              });
              return {
                path: target.filePath,
                mimeType: target.mimeType,
                size: videoBuffer!.byteLength,
              };
            }
            return await writeOutputAsset({
              buffer: videoBuffer!,
              mimeType: video.mimeType,
              originalFilename: video.fileName,
              outputPath: output,
              outputIndex: index,
              outputCount: result.videos.length,
              subdir: "generated",
            });
          }),
        );
        return {
          ok: true,
          capability: "video.generate",
          transport: "local" as const,
          provider: result.provider,
          model: result.model,
          attempts: result.attempts,
          outputs,
          ignoredOverrides: result.ignoredOverrides,
        } satisfies CapabilityEnvelope;
      }),
    );

  registerMediaUnderstandingCommand(videoCommand, "video");

  registerLocalProvidersCommand(
    videoCommand,
    "List video generation and description providers",
    async (cfg, agentId) => {
      const { listGenerationProviders, listUnderstandingProviders } =
        await import("./media-providers.js");
      return {
        generation: await listGenerationProviders("video", cfg, agentId),
        description: await listUnderstandingProviders("video", cfg, agentId),
      };
    },
  );
}
