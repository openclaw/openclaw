import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { getAgentScopedMediaLocalRoots } from "../../../media/local-roots.js";
import { isImageMediaFact, readPersistedMediaFacts } from "../../../media/media-facts.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import type { SandboxContext } from "../../sandbox/types.js";
import { log } from "../logger.js";
import { buildPromptImageFailureNotice, detectAndLoadPromptImages } from "./images.js";
import type { RunEmbeddedAgentParams } from "./params.js";

type PromptExecutionAttempt = Pick<
  RunEmbeddedAgentParams,
  "config" | "imageOrder" | "images" | "media" | "userTurnTranscriptRecorder" | "workspaceDir"
> & { model: { input?: string[] } };
type PromptImageResult = Awaited<ReturnType<typeof detectAndLoadPromptImages>>;

/** Prepares ordered prompt images using the admitted media and filesystem policy. */
export async function prepareEmbeddedAttemptPromptExecution(input: {
  attempt: PromptExecutionAttempt;
  /** Prepared run owner; scopes media roots without re-resolving session identity. */
  mediaOwnerAgentId: string;
  effectiveFsWorkspaceOnly: boolean;
  effectiveWorkspace: string;
  prompt: string;
  sandbox?: SandboxContext | null;
  skipPromptSubmission: boolean;
  pluginHarness?: boolean;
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
  let localRoots: readonly string[] | undefined;
  const result = await detectAndLoadPromptImages({
    prompt: input.prompt,
    workspaceDir: input.effectiveWorkspace,
    agentWorkspaceDir: attempt.workspaceDir,
    model: attempt.model,
    existingImages: attempt.images,
    imageOrder: attempt.imageOrder,
    media: attempt.media,
    userTurnTranscriptRecorder: attempt.userTurnTranscriptRecorder,
    maxBytes: MAX_IMAGE_BYTES,
    maxDimensionPx: resolveImageSanitizationLimits(attempt.config).maxDimensionPx,
    workspaceOnly: input.effectiveFsWorkspaceOnly,
    localRoots: input.effectiveFsWorkspaceOnly
      ? undefined
      : () =>
          (localRoots ??= getAgentScopedMediaLocalRoots(
            attempt.config ?? {},
            input.mediaOwnerAgentId,
          )),
    sandbox:
      input.sandbox?.enabled && input.sandbox.fsBridge
        ? { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge }
        : undefined,
  });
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
    // Images are already inline; native harnesses still need admitted file sources.
    media: media?.length ? media : undefined,
  };
}

export async function preparePluginHarnessPromptMedia(
  attempt: PromptExecutionAttempt,
  workspace: {
    sessionAgentId: string;
    effectiveFsWorkspaceOnly: boolean;
    effectiveWorkspace: string;
    sandbox?: SandboxContext | null;
  },
) {
  const result = await prepareEmbeddedAttemptPromptExecution({
    attempt,
    mediaOwnerAgentId: workspace.sessionAgentId,
    effectiveFsWorkspaceOnly: workspace.effectiveFsWorkspaceOnly,
    effectiveWorkspace: workspace.effectiveWorkspace,
    prompt: "",
    sandbox: workspace.sandbox,
    skipPromptSubmission: false,
    pluginHarness: true,
  });
  if (result.failedMediaCount) {
    log.warn(
      `failed to hydrate ${result.failedMediaCount} structured image attachment(s) for plugin harness input; continuing the turn without them`,
    );
  }
  return {
    ...result,
    imageFailureNotice: result.failedMediaCount
      ? buildPromptImageFailureNotice(result.failedMediaCount)
      : undefined,
  };
}
