import type { EmbeddedAgentQueueMessageOptions } from "../agents/embedded-agent-runner/runs.js";
import type { SandboxFsBridge } from "../agents/sandbox/fs-bridge.js";
import type { ImageContent } from "../llm/types.js";
import type { PromptImageOrderEntry } from "../media/prompt-image-order.js";

/**
 * Detect prompt image references and load them through the same limits used by embedded runs.
 * With `agentId` and no `localRoots`, a host read uses the session's own media roots.
 */
export async function detectAndLoadAgentHarnessPromptImages(params: {
  prompt: string;
  userTurnTranscriptRecorder?: EmbeddedAgentQueueMessageOptions["userTurnTranscriptRecorder"];
  workspaceDir: string;
  agentWorkspaceDir?: string;
  model: { input?: string[] };
  existingImages?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: import("../media/media-facts.js").MediaFact[];
  config?: import("../config/types.openclaw.js").OpenClawConfig;
  agentId?: string;
  workspaceOnly?: boolean;
  localRoots?: readonly string[];
  sandbox?: { root: string; bridge: SandboxFsBridge };
}): Promise<{
  images: ImageContent[];
  imageFactIndexes: Array<number | null>;
  detectedRefs: Array<{ raw: string; resolved: string; type: "path" | "media-uri" }>;
  loadedCount: number;
  skippedCount: number;
  failedMediaCount: number;
}> {
  const [
    { resolveImageSanitizationLimits },
    { detectAndLoadPromptImages },
    { MAX_IMAGE_BYTES },
    { sessionMediaLocalRoots },
  ] = await Promise.all([
    import("../agents/image-sanitization.js"),
    import("../agents/embedded-agent-runner/run/images.js"),
    import("@openclaw/media-core/constants"),
    import("../media/session-media-local-roots.js"),
  ]);

  return detectAndLoadPromptImages({
    prompt: params.prompt,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    model: params.model,
    existingImages: params.existingImages,
    imageOrder: params.imageOrder,
    media: params.media,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    maxBytes: MAX_IMAGE_BYTES,
    maxDimensionPx: resolveImageSanitizationLimits(params.config).maxDimensionPx,
    workspaceOnly: params.workspaceOnly,
    localRoots:
      params.localRoots ??
      (params.agentId && !params.workspaceOnly
        ? sessionMediaLocalRoots({
            cfg: params.config,
            agentId: params.agentId,
            sessionWorkspaceDir: params.workspaceDir,
            sessionOnly: true,
          })
        : undefined),
    sandbox: params.sandbox,
  });
}
