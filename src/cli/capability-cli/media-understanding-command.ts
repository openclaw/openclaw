import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import type { Command } from "commander";
import { findDecisionReason } from "../../../packages/media-understanding-common/src/format.js";
import { resolveFilesystemPath } from "../../infra/home-dir.js";
import type { ResolveImageModelRequest } from "../../media-understanding/resolve.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { createAudioModelBearerResolver } from "./audio-model-bearer.js";
import { isMissingMediaUnderstandingProvider } from "./media-understanding-result.js";
import { formatEnvelopeForText } from "./output.js";
import { runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

type MediaUnderstandingOptions = {
  file: string;
  agent?: string;
  model?: string;
  language?: string;
  prompt?: string;
  json: boolean;
};

export function registerMediaUnderstandingCommand(parent: Command, kind: "audio" | "video") {
  const audio = kind === "audio";
  const command = parent
    .command(audio ? "transcribe" : "describe")
    .description(audio ? "Transcribe one audio file" : "Describe one video file")
    .requiredOption("--file <path>", audio ? "Audio file" : "Video file")
    .option("--agent <id>", "Agent whose model and auth state should be used");
  if (audio) {
    command.option("--language <code>", "Language hint").option("--prompt <text>", "Prompt hint");
  }
  command
    .option("--model <provider/model>", "Model override")
    .option("--json", "Output JSON", false)
    .action((opts: MediaUnderstandingOptions, actionCommand: Command) =>
      runCapabilityCommand(opts.json, formatEnvelopeForText, async () => {
        const {
          requireProviderModelOverride,
          resolveLocalCapabilityAgent,
          resolveCapabilityAgentOption,
        } = await import("./shared.js");
        const file = opts.file;
        const agent = resolveCapabilityAgentOption(actionCommand, opts.agent);
        const { getModelsCommandSecretTargetIds } = await import("../model-secret-targets.js");
        const { describeVideoFile, runMediaFileWithModel, transcribeAudioFile } =
          await import("../../media-understanding/runtime.js");
        const commandName = audio ? "infer audio transcribe" : "infer video.describe";
        const { cfg, agentId, agentDir } = await resolveLocalCapabilityAgent({
          commandName,
          targetIds: getModelsCommandSecretTargetIds(),
          agent,
          ...(audio ? {} : { surface: "infer video describe" }),
        });
        const resolveModelRequest: ResolveImageModelRequest = async (
          entry,
          headerNames,
          useBearer,
          useHeader,
        ) => {
          const request = entry.request;
          const isSection = request === cfg.tools?.media?.[kind]?.request;
          const index =
            cfg.tools?.media?.models?.findIndex((model) => model.request === request) ?? -1;
          if (!request || (!isSection && index < 0)) {
            return request;
          }
          const prefix = isSection
            ? `tools.media.${kind}.request`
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
            commandName,
            targetIds: new Set([
              `tools.media.${kind}.request.headers.*`,
              `tools.media.${kind}.request.auth.token`,
              `tools.media.${kind}.request.auth.value`,
              "tools.media.models[].request.headers.*",
              "tools.media.models[].request.auth.token",
              "tools.media.models[].request.auth.value",
            ]),
            allowedPaths,
          });
          return (
            (isSection
              ? resolvedConfig.tools?.media?.[kind]
              : resolvedConfig.tools?.media?.models?.[index]
            )?.request ?? request
          );
        };
        const modelOverride = requireProviderModelOverride(opts.model);
        const filePath = resolveFilesystemPath(file);
        const signal = getAsyncWorkSignal();
        const fileMime = mimeTypeFromFilePath(filePath);
        let mime: "audio/webm" | "audio/mp4" | undefined;
        if (
          audio &&
          cfg.tools?.media?.audio?.enabled !== false &&
          (fileMime === "video/webm" || fileMime === "video/mp4")
        ) {
          const { probeAudioContainerMime } = await import("../../media/media-probe.js");
          const { withCommandProcessScope } = await import("../../process/exec-spawn.js");
          mime = await withCommandProcessScope(
            () => probeAudioContainerMime(filePath, fileMime),
            signal,
          );
          signal?.throwIfAborted();
        }
        const input = {
          filePath,
          mime,
          cfg,
          agentId,
          agentDir,
          language: opts.language,
          prompt: opts.prompt,
          resolveModelRequest,
          ...(audio
            ? {
                resolveModelBearerToken: createAudioModelBearerResolver(
                  cfg,
                  agentId,
                  "infer audio transcribe",
                ),
              }
            : {}),
        };
        const execution = signal
          ? { signal, assertCurrent: () => signal.throwIfAborted() }
          : undefined;
        const result = modelOverride
          ? await runMediaFileWithModel({ ...input, capability: kind, modelOverride }, execution)
          : audio
            ? await transcribeAudioFile(input, execution)
            : await describeVideoFile(input, execution);
        if (!result.text) {
          if (isMissingMediaUnderstandingProvider(result)) {
            throw new Error(
              `No ${audio ? "audio transcription" : "video understanding"} provider is configured or ready. Configure ${audio ? "an audio" : "a video"}-capable tools.media.models entry, or pass --model <provider/model> after configuring that provider's auth/API key.`,
            );
          }
          if (result.decision?.outcome === "disabled") {
            throw new Error(
              audio
                ? "Audio transcription is disabled (tools.media.audio.enabled is false)."
                : "Video understanding is disabled (tools.media.video.enabled is false). Set tools.media.video.enabled to true, or ask the person who manages this installation to enable it.",
            );
          }
          if (result.decision?.outcome === "skipped") {
            const reason = findDecisionReason(result.decision, "skipped");
            if (reason) {
              throw new Error(
                `Cannot ${actionCommand.name()} ${filePath}: ${reason.replace(/^\w+: /u, "")}`,
              );
            }
          }
          throw new Error(
            `No ${audio ? "transcript" : "description"} returned for ${kind}: ${filePath}`,
          );
        }
        return {
          ok: true,
          capability: audio ? "audio.transcribe" : "video.describe",
          transport: "local" as const,
          provider: result.provider,
          model: result.model,
          attempts: [],
          outputs: [
            {
              path: filePath,
              text: result.text,
              kind: audio ? "audio.transcription" : "video.description",
            },
          ],
        } satisfies CapabilityEnvelope;
      }),
    );
}
