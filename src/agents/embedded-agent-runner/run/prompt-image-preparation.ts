import { isImageMediaFact, readPersistedMediaFacts } from "../../../media/media-facts.js";
import { sessionMediaLocalRoots } from "../../../media/session-media-local-roots.js";
import { isSubagentResultInputProvenance } from "../../../sessions/input-provenance.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import type { SandboxContext } from "../../sandbox/types.js";
import { detectAndLoadPromptImages } from "./images.js";
import type { RunEmbeddedAgentParams } from "./params.js";

type PromptExecutionAttempt = Pick<
  RunEmbeddedAgentParams,
  | "config"
  | "imageOrder"
  | "images"
  | "inputProvenance"
  | "media"
  | "userTurnTranscriptRecorder"
  | "workspaceDir"
> & { model: { input?: string[] } };
type PromptImageResult = Awaited<ReturnType<typeof detectAndLoadPromptImages>>;

export async function prepareEmbeddedAttemptPromptExecution(input: {
  attempt: PromptExecutionAttempt;
  mediaOwnerAgentId: string;
  effectiveFsWorkspaceOnly: boolean;
  effectiveWorkspace: string;
  prompt: string;
  sandbox?: SandboxContext | null;
  skipPromptSubmission: boolean;
  pluginHarness?: boolean;
  signal?: AbortSignal;
}): Promise<
  PromptImageResult & {
    imageOrder?: PromptExecutionAttempt["imageOrder"];
    media?: PromptExecutionAttempt["media"];
  }
> {
  if (input.skipPromptSubmission) {
    return {
      images: [],
      imageFactIndexes: [],
      detectedRefs: [],
      failedMediaCount: 0,
      loadedCount: 0,
      skippedCount: 0,
    };
  }

  const { attempt } = input;
  const result = await detectAndLoadPromptImages(
    {
      prompt: isSubagentResultInputProvenance(attempt.inputProvenance) ? "" : input.prompt,
      workspaceDir: input.effectiveWorkspace,
      agentWorkspaceDir: attempt.workspaceDir,
      model: attempt.model,
      existingImages: attempt.images,
      imageOrder: attempt.imageOrder,
      media: attempt.media,
      userTurnTranscriptRecorder: attempt.userTurnTranscriptRecorder,
      maxDimensionPx: resolveImageSanitizationLimits(attempt.config).maxDimensionPx,
      workspaceOnly: input.effectiveFsWorkspaceOnly,
      localRoots: input.effectiveFsWorkspaceOnly
        ? undefined
        : sessionMediaLocalRoots({
            cfg: attempt.config,
            agentId: input.mediaOwnerAgentId,
            sessionWorkspaceDir: input.effectiveWorkspace,
          }),
      sandbox:
        input.sandbox?.enabled && input.sandbox.fsBridge
          ? { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge }
          : undefined,
    },
    input.signal,
  );
  if (!input.pluginHarness) {
    return result;
  }
  const message = await attempt.userTurnTranscriptRecorder?.resolveMessage();
  const media = ((message ? readPersistedMediaFacts(message) : undefined) ?? attempt.media)?.filter(
    (fact) => !isImageMediaFact(fact),
  );
  return {
    ...result,
    imageOrder: result.images.length ? result.images.map(() => "inline" as const) : undefined,
    media: media?.length ? media : undefined,
  };
}
