import { createLazyRuntimeMethodBinder, createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { ImageDescriptionRequest, ImagesDescriptionRequest } from "./provider-types.js";

const loadImageRuntime = createLazyRuntimeModule(() => import("./image.js"));
const bindImageRuntime = createLazyRuntimeMethodBinder(loadImageRuntime);

export const describeImageWithModel: (
  params: ImageDescriptionRequest,
) => Promise<{ text: string; model?: string }> = bindImageRuntime(
  (runtime) => runtime.describeImageWithModelCore,
);
export const describeImagesWithModel: (
  params: ImagesDescriptionRequest,
) => Promise<{ text: string; model?: string }> = bindImageRuntime(
  (runtime) => runtime.describeImagesWithModelCore,
);
export const describeImageWithModelPayloadTransform: (
  params: ImageDescriptionRequest,
  onPayload:
    | ((
        payload: unknown,
        model: import("@openclaw/llm-core").Model,
      ) => import("@openclaw/llm-core").MaybePromise<unknown>)
    | undefined,
) => Promise<{ text: string; model?: string }> = bindImageRuntime(
  (runtime) => runtime.describeImageWithModelPayloadTransformCore,
);
export const describeImagesWithModelPayloadTransform: (
  params: ImagesDescriptionRequest,
  onPayload:
    | ((
        payload: unknown,
        model: import("@openclaw/llm-core").Model,
      ) => import("@openclaw/llm-core").MaybePromise<unknown>)
    | undefined,
) => Promise<{ text: string; model?: string }> = bindImageRuntime(
  (runtime) => runtime.describeImagesWithModelPayloadTransformCore,
);
