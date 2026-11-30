import type { ImageContent } from "../../llm/types.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { hashCliImageTurnEntryId } from "../cli-image-turn-correlation.js";
import {
  detectImageReferences,
  hasHydratableMediaImages,
} from "../embedded-agent-runner/run/images.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { isClaudeCliBackendId, prepareCliPromptImagePayload } from "./helpers.js";
import { readCliPromptContext, toCliModelRequestPayload } from "./model-request-hook.js";
import { composeCliPromptContext } from "./prompt-context.js";
import type { PreparedCliRunContext } from "./types.js";

export async function prepareCliAttemptPrompt(
  context: PreparedCliRunContext,
  cliSessionIdToUse: string | undefined,
  resumeContext: string | undefined,
  promptImages?: ImageContent[],
) {
  const params = context.params;
  const backend = context.preparedBackend.backend;
  const nodePlacement = context.executionTarget.kind === "node";
  const usePluginOwnedExecution = context.executionTarget.kind === "plugin";
  const attemptPrompt = cliSessionIdToUse
    ? params.prompt
    : (context.openClawHistoryPrompt ?? params.prompt);
  const turnContext = [context.contextEngineSystemPromptAddition, resumeContext]
    .filter(Boolean)
    .join("\n\n");
  const basePrompt = usePluginOwnedExecution
    ? attemptPrompt
    : composeCliPromptContext(attemptPrompt, { prependContext: turnContext });
  const privatePrependContext = [
    usePluginOwnedExecution ? context.contextEngineSystemPromptAddition : undefined,
    context.promptContext?.prependContext,
    usePluginOwnedExecution ? resumeContext : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
  let prompt =
    params.controlOperation !== undefined
      ? basePrompt
      : applyPluginTextReplacements(basePrompt, context.backendResolved.textTransforms?.input);
  let promptContext: PreparedCliRunContext["promptContext"] =
    privatePrependContext || context.promptContext?.appendContext
      ? {
          ...(privatePrependContext
            ? {
                prependContext: applyPluginTextReplacements(
                  privatePrependContext,
                  context.backendResolved.textTransforms?.input,
                ),
              }
            : {}),
          ...(context.promptContext?.appendContext
            ? {
                appendContext: applyPluginTextReplacements(
                  context.promptContext.appendContext,
                  context.backendResolved.textTransforms?.input,
                ),
              }
            : {}),
        }
      : undefined;
  // Last text a plugin can screen before the CLI owns it; image paths stay host-owned.
  if (context.beforeModelRequest) {
    const request = await context.beforeModelRequest(
      toCliModelRequestPayload(prompt, promptContext),
    );
    prompt = request.prompt;
    promptContext = readCliPromptContext(request);
  }
  if (
    nodePlacement &&
    ((params.images?.length ?? 0) > 0 ||
      (params.mediaImageLayout
        ? params.mediaImageLayout.slots.length > 0
        : hasHydratableMediaImages(params.media)) ||
      (params.imagePrompt ? detectImageReferences(params.imagePrompt).length > 0 : false))
  ) {
    throw new Error("paired-node Claude CLI sessions do not support attachments or images");
  }
  const imageTurnEntryId = isClaudeCliBackendId(context.backendResolved.id)
    ? params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId
    : undefined;
  const imagePayload = nodePlacement
    ? { prompt, imagePaths: [] }
    : await prepareCliPromptImagePayload({
        backend,
        prompt,
        imagePrompt: params.imagePrompt,
        workspaceDir: context.workspaceDir,
        localRoots: getAgentScopedMediaLocalRoots(params.config ?? {}, params.agentId),
        config: params.config,
        images: params.images,
        imageOrder: params.imageOrder,
        mediaImageLayout: params.mediaImageLayout,
        media: params.media,
        preparedImages: promptImages,
        ...(imageTurnEntryId ? { imageTurnKey: hashCliImageTurnEntryId(imageTurnEntryId) } : {}),
      });
  return { ...imagePayload, promptContext };
}
