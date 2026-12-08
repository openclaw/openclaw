import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import type { Command } from "commander";
import { findDecisionReason } from "../../../packages/media-understanding-common/src/format.js";
import { resolveSecretInputRef, type SecretInput } from "../../config/types.secrets.js";
import { resolveFilesystemPath } from "../../infra/home-dir.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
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
        const resolveModelBearerToken = async (token: SecretInput, index: number) => {
          if (!resolveSecretInputRef({ value: token, defaults: cfg.secrets?.defaults }).ref) {
            return token;
          }
          const { resolveCommandSecretRefsViaGateway } =
            await import("../command-secret-gateway.js");
          const path = `tools.media.models[${index}].request.auth.token`;
          const { resolvedConfig, targetStatesByPath } = await resolveCommandSecretRefsViaGateway({
            config: cfg,
            commandName,
            agentId,
            targetIds: new Set(["tools.media.models[].request.auth.token"]),
            allowedPaths: new Set([path]),
          });
          const resolvedAuth = resolvedConfig.tools?.media?.models?.[index]?.request?.auth;
          const value = resolvedAuth?.mode === "authorization-bearer" ? resolvedAuth.token : token;
          return targetStatesByPath[path] === "resolved_local" && typeof value === "string"
            ? { localToken: value }
            : value;
        };
        const modelOverride = requireProviderModelOverride(opts.model);
        const filePath = resolveFilesystemPath(file);
        const signal = getAsyncWorkSignal();
        let mime: "audio/webm" | undefined;
        if (
          audio &&
          cfg.tools?.media?.audio?.enabled !== false &&
          mimeTypeFromFilePath(filePath) === "video/webm"
        ) {
          const { probeAudioWebmMime } = await import("../../media/media-probe.js");
          const { withCommandProcessScope } = await import("../../process/exec-spawn.js");
          mime = await withCommandProcessScope(() => probeAudioWebmMime(filePath), signal);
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
          ...(audio ? { resolveModelBearerToken } : {}),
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
