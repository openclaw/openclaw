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
        const mediaSectionTargetIds = audio
          ? ["tools.media.audio.request.headers.*", "tools.media.audio.request.auth.token"]
          : ["tools.media.video.request.headers.*", "tools.media.video.request.auth.token"];
        const targetIds = getModelsCommandSecretTargetIds();
        // Section request credentials belong to the HTTP provider attempt only. A local CLI
        // backend never reads them, so resolve them best-effort and let an attempted provider
        // request fail closed on any ref still left unread.
        const optionalTargetIds = new Set(mediaSectionTargetIds);
        for (const id of mediaSectionTargetIds) {
          targetIds.add(id);
        }
        const { cfg, agentId, agentDir } = await resolveLocalCapabilityAgent({
          commandName,
          targetIds,
          optionalTargetIds,
          agent,
          ...(audio ? {} : { surface: "infer video describe" }),
        });
        const resolveModelRequest: ResolveImageModelRequest = async (entry, headerNames) => {
          const request = entry.request;
          const index =
            cfg.tools?.media?.models?.findIndex((model) => model.request === request) ?? -1;
          if (!request || index < 0) {
            return request;
          }
          const prefix = `tools.media.models[${index}].request`;
          const allowedPaths = new Set(
            headerNames.map((name) => appendConfigPathSegment(`${prefix}.headers`, name)),
          );
          if (allowedPaths.size === 0) {
            return request;
          }
          const { resolveCommandConfigWithSecrets } =
            await import("../command-config-resolution.js");
          const { resolvedConfig } = await resolveCommandConfigWithSecrets({
            config: cfg,
            commandName,
            targetIds: new Set(["tools.media.models[].request.headers.*"]),
            allowedPaths,
          });
          return resolvedConfig.tools?.media?.models?.[index]?.request ?? request;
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
          // A best-effort probe returns no MIME hint even when its child was canceled.
          signal?.throwIfAborted();
        }
        // Video registers no --language/--prompt, so these stay undefined there.
        const input = {
          filePath,
          mime,
          cfg,
          agentId,
          agentDir,
          language: opts.language,
          prompt: opts.prompt,
          ...(audio
            ? {
                resolveModelRequest,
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
          if (audio && isMissingMediaUnderstandingProvider(result)) {
            throw new Error(
              "No audio transcription provider is configured or ready. Configure an audio-capable tools.media.models entry, or pass --model <provider/model> after configuring that provider's auth/API key.",
            );
          }
          if (audio && result.decision?.outcome === "disabled") {
            throw new Error(
              "Audio transcription is disabled (tools.media.audio.enabled is false).",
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
