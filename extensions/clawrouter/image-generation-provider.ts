import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
} from "openclaw/plugin-sdk/provider-http";
import {
  CLAWROUTER_IMAGE_CAPABILITIES,
  CLAWROUTER_IMAGE_TIMEOUT_MS,
  GOOGLE_IMAGE_CAPABILITIES,
  GOOGLE_IMAGE_MODELS,
  isClawRouterGoogleImageModel,
  isClawRouterMiniMaxH3ImageModel,
  MINIMAX_H3_IMAGE_CAPABILITIES,
  MINIMAX_H3_IMAGE_MODELS,
  MINIMAX_H3_IMAGE_TIMEOUT_MS,
} from "./image-model-catalog.js";

const loadRuntime = createLazyRuntimeModule(() => import("./image-generation-runtime.js"));

export function buildClawRouterImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "clawrouter",
    label: "ClawRouter",
    // Omit provider-wide defaultTimeoutMs so shared runtime preserves model-specific defaults (180s vs 610s H3).
    // No credential-independent models/default: callers select an entitled live row.
    models: [],
    capabilities: CLAWROUTER_IMAGE_CAPABILITIES,
    capabilitiesByModel: {
      ...Object.fromEntries(GOOGLE_IMAGE_MODELS.map((model) => [model, GOOGLE_IMAGE_CAPABILITIES])),
      ...Object.fromEntries(
        MINIMAX_H3_IMAGE_MODELS.map((model) => [model, MINIMAX_H3_IMAGE_CAPABILITIES]),
      ),
    },
    async generateImage(req) {
      req.signal?.throwIfAborted();
      const google = isClawRouterGoogleImageModel(req.model);
      const minimaxH3 = isClawRouterMiniMaxH3ImageModel(req.model);
      const defaultTimeoutMs = minimaxH3
        ? MINIMAX_H3_IMAGE_TIMEOUT_MS
        : CLAWROUTER_IMAGE_TIMEOUT_MS;
      // The first import is part of this operation's budget, before any credential or network work.
      const deadline = createProviderOperationDeadline({
        timeoutMs: req.timeoutMs ?? defaultTimeoutMs,
        label: google
          ? "ClawRouter Google images"
          : minimaxH3
            ? "ClawRouter MiniMax H3 images"
            : "ClawRouter image generation",
      });
      const runtime = await loadRuntime();
      req.signal?.throwIfAborted();
      const remaining = createProviderOperationTimeoutResolver({
        deadline,
        defaultTimeoutMs:
          google || minimaxH3 ? defaultTimeoutMs : (deadline.timeoutMs ?? defaultTimeoutMs),
      });
      remaining();
      if (google) {
        return runtime.generateClawRouterGoogleImage(req, remaining);
      }
      if (minimaxH3) {
        return runtime.generateClawRouterMiniMaxH3Image(req, remaining);
      }
      return runtime.generateClawRouterImage(req, remaining);
    },
  };
}
