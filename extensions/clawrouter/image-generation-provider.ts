import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { asSafeIntegerInRange, MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
} from "openclaw/plugin-sdk/provider-http";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  CLAWROUTER_IMAGE_CAPABILITIES,
  GOOGLE_IMAGE_CAPABILITIES,
  GOOGLE_IMAGE_MODELS,
  isClawRouterGoogleImageModel,
  isClawRouterMiniMaxH3ImageModel,
  MINIMAX_H3_IMAGE_CAPABILITIES,
  MINIMAX_H3_IMAGE_MODELS,
} from "./image-model-catalog.js";

const IMAGE_TIMEOUT_KEY = "plugin.clawrouter.image-generation";
const H3_TIMEOUT_KEY = "plugin.clawrouter.image-generation.minimax-h3";
const loadRuntime = createLazyRuntimeModule(() => import("./image-generation-runtime.js"));

export function buildClawRouterImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "clawrouter",
    label: "ClawRouter",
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
      const defaultTimeoutMs =
        asSafeIntegerInRange(req.cfg?.timeouts?.[minimaxH3 ? H3_TIMEOUT_KEY : IMAGE_TIMEOUT_KEY], {
          min: 1,
          max: MAX_TIMER_TIMEOUT_MS,
        }) ??
        (minimaxH3
          ? resolveTimeoutMs(H3_TIMEOUT_KEY, 610_000)
          : resolveTimeoutMs(IMAGE_TIMEOUT_KEY, 180_000));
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
        defaultTimeoutMs: deadline.timeoutMs ?? defaultTimeoutMs,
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
