import path from "node:path";
import { detectMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { normalizeImageGenerationResolution } from "../../image-generation/resolution.js";
import { resolveFilesystemPath } from "../../infra/home-dir.js";
import type { ResolveImageModelRequest } from "../../media-understanding/resolve.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { createEnumOptionParser } from "../../shared/enum-option.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import type { MediaInputFile } from "../media-output.js";
import { parseOptionalPositiveInteger } from "../parse-positive-integer.js";
import { collectOption } from "../program/helpers.js";
import { applyParentDefaultHelpAction } from "../program/parent-default-help.js";
import { isMissingMediaUnderstandingProvider } from "./media-understanding-result.js";
import { formatEnvelopeForText, providerSummaryText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

const IMAGE_OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
const IMAGE_BACKGROUNDS = ["transparent", "opaque", "auto"] as const;
const IMAGE_QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"] as const;
const IMAGE_MODERATIONS = ["low", "auto"] as const;
const parseImageOption = createEnumOptionParser();

export function registerImageCapabilityCommands(capabilityCommand: Command): void {
  const imageCommand = capabilityCommand
    .command("image")
    .description("Image generation and description")
    .option("--agent <id>", "Agent whose model and auth state should be used");
  applyParentDefaultHelpAction(imageCommand.helpCommand(true));

  for (const [commandName, description] of [
    ["generate", "Generate images"],
    ["edit", "Edit images with one or more input files"],
  ] as const) {
    const generate = imageCommand.command(commandName).description(description);
    if (commandName === "edit") {
      generate.requiredOption("--file <path>", "Input file", collectOption);
    }
    generate
      .requiredOption("--prompt <text>", "Prompt text")
      .option("--model <provider/model>", "Model override")
      .option("--count <n>", "Number of images")
      .option("--size <size>", "Size hint like 1024x1024")
      .option("--aspect-ratio <ratio>", "Aspect ratio hint like 16:9")
      .option("--resolution <value>", "Resolution hint: 1K, 2K, or 4K")
      .option("--output-format <format>", "Output format hint: png, jpeg, or webp")
      .option("--background <value>", "Background hint: transparent, opaque, or auto")
      .option("--openai-background <value>", "OpenAI background hint: transparent, opaque, or auto")
      .option("--openai-moderation <value>", "OpenAI moderation hint: low or auto")
      .option("--quality <value>", "Quality hint: low, medium, high, xhigh, max, or auto")
      .option("--timeout-ms <ms>", "Provider request timeout in milliseconds")
      .option("--output <path>", "Output path")
      .option(
        "--agent <id>",
        "Agent whose saved provider auth is used (default: agents.defaults.systemAgent.agentId, then the sole agent)",
      )
      .option("--json", "Output JSON", false)
      .action((opts, command) =>
        runCapabilityCommand(opts.json, formatEnvelopeForText, async () => {
          const signal = getAsyncWorkSignal();
          const capability: "image.generate" | "image.edit" = `image.${commandName}`;
          const prompt = String(opts.prompt);
          const file =
            commandName === "edit"
              ? Array.isArray(opts.file)
                ? (opts.file as string[])
                : [String(opts.file)]
              : undefined;
          const {
            resolveCapabilityAgentOption,
            parseOptionalTimeoutMs,
            requireProviderModelOverride,
            resolveLocalCapabilityAgent,
          } = await import("./shared.js");
          const agent = resolveCapabilityAgentOption(command, opts.agent);
          const model = opts.model as string | undefined;
          const count = parseOptionalPositiveInteger(opts.count, "--count");
          const size = opts.size as string | undefined;
          const aspectRatio = normalizeOptionalString(opts.aspectRatio);
          const { parseAspectRatioValue } =
            await import("../../../packages/media-generation-core/src/normalization.js");
          if (aspectRatio && !parseAspectRatioValue(aspectRatio)) {
            throwExpectedCliError(
              "--aspect-ratio must be a W:H ratio of positive numbers, like 16:9",
            );
          }
          const resolution = normalizeImageGenerationResolution(opts.resolution);
          const outputFormat = parseImageOption(
            opts.outputFormat,
            IMAGE_OUTPUT_FORMATS,
            "--output-format",
          );
          const background = parseImageOption(opts.background, IMAGE_BACKGROUNDS, "--background");
          const openaiBackground = parseImageOption(
            opts.openaiBackground,
            IMAGE_BACKGROUNDS,
            "--openai-background",
          );
          const openaiModeration = parseImageOption(
            opts.openaiModeration,
            IMAGE_MODERATIONS,
            "--openai-moderation",
          );
          const quality = parseImageOption(opts.quality, IMAGE_QUALITIES, "--quality");
          const timeoutMs = parseOptionalTimeoutMs(opts.timeoutMs as string | number | undefined);
          const output = opts.output as string | undefined;
          const { getModelsCommandSecretTargetIds } = await import("../model-secret-targets.js");
          const { generateImage } = await import("../../image-generation/runtime.js");
          const { getImageMetadata } = await import("../../media/media-services.js");
          const { writeOutputAssets } = await import("../media-output.js");
          requireProviderModelOverride(model);
          const { cfg, agentDir, agentId } = await resolveLocalCapabilityAgent({
            commandName: `infer ${capability}`,
            targetIds: getModelsCommandSecretTargetIds(),
            agent,
          });
          const { realpath } = await import("node:fs/promises");
          const protectedInputs: MediaInputFile[] = [];
          const inputImages =
            file && file.length > 0
              ? await Promise.all(
                  file.map(async (filePath) => {
                    const resolvedPath = resolveFilesystemPath(filePath);
                    const { readRegularFile } = await import("../../infra/fs-safe.js");
                    const realPath = await realpath(resolvedPath);
                    const { buffer, exactIdentity } = await readRegularFile({ filePath: realPath });
                    protectedInputs.push({ path: resolvedPath, realPath, exactIdentity });
                    return {
                      buffer,
                      fileName: path.basename(resolvedPath),
                      mimeType:
                        (await detectMime({ buffer, filePath: resolvedPath })) ?? "image/png",
                    };
                  }),
                )
              : undefined;
          signal?.throwIfAborted();
          const result = await generateImage({
            cfg,
            agentId,
            agentDir,
            prompt,
            modelOverride: model,
            count,
            size,
            aspectRatio,
            resolution,
            quality,
            outputFormat,
            background,
            providerOptions:
              openaiBackground || openaiModeration
                ? {
                    openai: {
                      ...(openaiBackground ? { background: openaiBackground } : {}),
                      ...(openaiModeration ? { moderation: openaiModeration } : {}),
                    },
                  }
                : undefined,
            timeoutMs,
            inputImages,
            signal,
          });
          signal?.throwIfAborted();
          const written = await writeOutputAssets(
            result.images.map((image, index) => ({
              protectedInputs,
              buffer: image.buffer,
              mimeType: image.mimeType,
              originalFilename: image.fileName,
              outputPath: output,
              outputIndex: index,
              outputCount: result.images.length,
              subdir: "generated",
              noClobberDerived: true,
            })),
          );
          const outputs = await Promise.all(
            result.images.map(async (image, index) => {
              const metadata = await getImageMetadata(image.buffer).catch(() => undefined);
              return {
                ...written[index],
                width: metadata?.width,
                height: metadata?.height,
                revisedPrompt: image.revisedPrompt,
              };
            }),
          );
          return {
            ok: true,
            capability,
            transport: "local" as const,
            provider: result.provider,
            model: result.model,
            attempts: result.attempts,
            outputs,
            normalization: result.normalization,
            ignoredOverrides: result.ignoredOverrides,
          } satisfies CapabilityEnvelope;
        }),
      );
  }

  for (const [commandName, description] of [
    ["describe", "Describe one image file"],
    ["describe-many", "Describe multiple image files"],
  ] as const) {
    const describe = imageCommand.command(commandName).description(description);
    const multiple = commandName === "describe-many";
    if (multiple) {
      describe.requiredOption("--file <path>", "Image file", collectOption);
    } else {
      describe.requiredOption("--file <path>", "Image file");
    }
    describe
      .option("--prompt <text>", "Prompt hint")
      .option("--model <provider/model>", "Model override")
      .option("--timeout-ms <ms>", "Provider request timeout in milliseconds")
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
          const signal = getAsyncWorkSignal();
          const execution = signal
            ? { signal, assertCurrent: () => signal.throwIfAborted() }
            : undefined;
          const capability: "image.describe" | "image.describe-many" = `image.${commandName}`;
          const files = multiple ? (opts.file as string[]) : [String(opts.file)];
          const requestedModel = opts.model as string | undefined;
          const promptInput = opts.prompt as string | undefined;
          const timeoutMs = parseOptionalTimeoutMs(opts.timeoutMs);
          const agent = resolveCapabilityAgentOption(command, opts.agent);
          const { getModelsCommandSecretTargetIds } = await import("../model-secret-targets.js");
          const { resolveAllowedImageFallbackCandidates, runWithImageModelFallback } =
            await import("../../agents/model-fallback-image.js");
          const {
            describeImageFile,
            describePreparedImageWithModel,
            prepareImageDescriptionInput,
          } = await import("../../media-understanding/runtime.js");
          const { cfg, agentId, agentDir } = await resolveLocalCapabilityAgent({
            commandName: `infer ${capability}`,
            targetIds: getModelsCommandSecretTargetIds(),
            agent,
          });
          const resolveModelRequest: ResolveImageModelRequest = async (
            entry,
            headerNames,
            useBearer,
            useHeader,
          ) => {
            const request = entry.request;
            const isImageDefault = request === cfg.tools?.media?.image?.request;
            const index = cfg.tools?.media?.models?.indexOf(entry) ?? -1;
            if (!request || (!isImageDefault && index < 0)) {
              return request;
            }
            const prefix = isImageDefault
              ? "tools.media.image.request"
              : `tools.media.models[${index}].request`;
            const allowedPaths = new Set(
              headerNames.map((name) => appendConfigPathSegment(`${prefix}.headers`, name)),
            );
            if (useBearer) {
              allowedPaths.add(`${prefix}.auth.token`);
            }
            if (useHeader) {
              allowedPaths.add(`${prefix}.auth.value`);
            }
            if (allowedPaths.size === 0) {
              return request;
            }
            const { resolveCommandConfigWithSecrets } =
              await import("../command-config-resolution.js");
            const { resolvedConfig } = await resolveCommandConfigWithSecrets({
              config: cfg,
              commandName: `infer ${capability}`,
              targetIds: new Set([
                "tools.media.image.request.headers.*",
                "tools.media.image.request.auth.token",
                "tools.media.image.request.auth.value",
                "tools.media.models[].request.headers.*",
                "tools.media.models[].request.auth.token",
                "tools.media.models[].request.auth.value",
              ]),
              allowedPaths,
            });
            return (
              (isImageDefault
                ? resolvedConfig.tools?.media?.image
                : resolvedConfig.tools?.media?.models?.[index]
              )?.request ?? request
            );
          };
          const activeModel = requireProviderModelOverride(requestedModel);
          if (cfg.tools?.media?.image?.enabled === false) {
            throw new Error(
              "Image understanding is disabled (tools.media.image.enabled is false). Set tools.media.image.enabled to true, or ask the person who manages this installation to enable it.",
            );
          }
          const modelOverride = activeModel
            ? `${activeModel.provider}/${activeModel.model}`
            : undefined;
          const modelCandidates = modelOverride
            ? resolveAllowedImageFallbackCandidates({ cfg, modelOverride })
            : undefined;
          const prompt = normalizeOptionalString(promptInput);
          const outputs = await Promise.all(
            files.map(async (filePath) => {
              const trimmed = filePath.trim();
              const resolvedPath = /^https?:\/\//i.test(trimmed)
                ? trimmed
                : resolveFilesystemPath(filePath);
              const isRemoteUrl = /^https?:\/\//i.test(resolvedPath);
              const preparedImage = activeModel
                ? await prepareImageDescriptionInput(
                    {
                      filePath: resolvedPath,
                      ...(isRemoteUrl ? { mediaUrl: resolvedPath } : {}),
                      cfg,
                      modelCandidates,
                      timeoutMs,
                    },
                    execution,
                  )
                : undefined;
              const result =
                activeModel && preparedImage
                  ? await runWithImageModelFallback({
                      cfg,
                      modelOverride,
                      abortSignal: signal,
                      run: async (provider, model) => {
                        const described = await describePreparedImageWithModel(
                          {
                            image: preparedImage,
                            cfg,
                            resolveModelRequest,
                            agentId,
                            agentDir,
                            provider,
                            model,
                            prompt,
                            timeoutMs,
                          },
                          execution,
                        );
                        if (!described.text?.trim()) {
                          throw new Error(`No description returned for image: ${resolvedPath}`);
                        }
                        return described;
                      },
                    })
                  : {
                      result: await describeImageFile(
                        {
                          filePath: resolvedPath,
                          ...(isRemoteUrl ? { mediaUrl: resolvedPath } : {}),
                          cfg,
                          resolveModelRequest,
                          agentId,
                          agentDir,
                          prompt,
                          timeoutMs,
                        },
                        execution,
                      ),
                      provider: undefined,
                      model: undefined,
                      attempts: [],
                    };
              if (!result.result.text) {
                if (isMissingMediaUnderstandingProvider(result.result)) {
                  throw new Error(
                    "No image understanding provider is configured or ready. Configure an image-capable tools.media.models entry or agents.defaults.imageModel.primary, or pass --model <provider/model> after configuring that provider's auth/API key.",
                  );
                }
                throw new Error(`No description returned for image: ${resolvedPath}`);
              }
              return {
                path: resolvedPath,
                text: result.result.text,
                provider: result.provider ?? result.result.provider,
                model: result.result.model ?? result.model,
                attempts: result.attempts,
                kind: "image.description",
              };
            }),
          );
          return {
            ok: true,
            capability,
            transport: "local" as const,
            provider: outputs[0]?.provider,
            model: outputs[0]?.model,
            attempts: outputs.flatMap((output) => output.attempts),
            outputs: outputs.map(({ attempts: _attempts, ...output }) => output),
          } satisfies CapabilityEnvelope;
        }),
      );
  }

  registerLocalProvidersCommand(
    imageCommand,
    "List image generation providers",
    async (cfg, agentId) => {
      const { listGenerationProviders } = await import("./media-providers.js");
      return listGenerationProviders("image", cfg, agentId);
    },
    providerSummaryText,
  );
}
