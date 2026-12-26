import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  parseStrictFiniteNumber,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { canShareVideoUrl } from "../../media-generation/video-url.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { positiveDurationError } from "../../shared/positive-duration.js";
import { registerMediaUnderstandingCommand } from "./media-understanding-command.js";
import { formatEnvelopeForText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

const GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;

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
    .option("--resolution <value>", "Provider resolution hint, such as 720p or 4K")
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
      runCapabilityCommand(
        opts.json,
        formatEnvelopeForText,
        async () => {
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
          const rawResolution = normalizeOptionalString(opts.resolution);
          const resolution =
            rawResolution && /^\d+[pk]$/i.test(rawResolution)
              ? rawResolution.toUpperCase()
              : rawResolution;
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
          const { publishOutputAssetFile, resolveOutputAssetTarget, writeOutputAsset } =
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
          signal?.throwIfAborted();
          const envelope = {
            capability: "video.generate",
            transport: "local" as const,
            provider: result.provider,
            model: result.model,
            attempts: result.attempts,
            normalization: result.normalization,
            ignoredOverrides: result.ignoredOverrides,
          };
          const linkOutputs = result.videos.map((video, index) => {
            if (video.buffer || video.delivery !== "link") {
              return undefined;
            }
            if (!video.url || !canShareVideoUrl(video.url)) {
              throw new Error(`Video asset at index ${index} has no shareable recovery URL`);
            }
            const taskId = normalizeOptionalString(result.metadata?.taskId);
            const status = normalizeOptionalString(result.metadata?.status);
            return {
              url: video.url,
              mimeType: video.mimeType,
              fileName: video.fileName,
              delivery: "link" as const,
              metadata: {
                ...(taskId ? { taskId } : {}),
                ...(status ? { status } : {}),
              },
            };
          });
          const recoveryOutputs = linkOutputs.filter((entry) => entry !== undefined);
          if (output && recoveryOutputs.length > 0) {
            return {
              ...envelope,
              ok: false,
              error:
                "Generated video is available as a link only; --output was not written. No output files were changed.",
              outputs: recoveryOutputs,
            } satisfies CapabilityEnvelope;
          }
          const outputs = await Promise.all(
            result.videos.map(async (video, index) => {
              if (!video.buffer && !video.url) {
                throw new Error(`Video asset at index ${index} has neither buffer nor url`);
              }

              signal?.throwIfAborted();
              const linkOutput = linkOutputs[index];
              if (linkOutput) {
                return linkOutput;
              }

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
                    const target = await resolveOutputAssetTarget({
                      outputPath: output,
                      mimeType: video.mimeType,
                      originalFilename: video.fileName,
                      outputIndex: index,
                      outputCount: result.videos.length,
                    });
                    const size = await publishOutputAssetFile({
                      outputPath: output,
                      filePath: target.filePath,
                      noClobber: target.isDerivedTarget,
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
              return await writeOutputAsset({
                buffer: videoBuffer!,
                mimeType: video.mimeType,
                originalFilename: video.fileName,
                outputPath: output,
                outputIndex: index,
                outputCount: result.videos.length,
                subdir: "generated",
                noClobberDerived: true,
              });
            }),
          );
          return {
            ...envelope,
            ok: true,
            outputs,
          } satisfies CapabilityEnvelope;
        },
        (result) => ({
          exitCode: result.ok ? 0 : 1,
          textOutput: result.outputs.some(
            (entry) => "delivery" in entry && entry.delivery === "link",
          )
            ? "stdout"
            : undefined,
        }),
      ),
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
