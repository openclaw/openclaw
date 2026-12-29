import type {
  ImageDescriptionResult,
  ImagesDescriptionResult,
} from "../../packages/media-understanding-common/src/types.js";
import type { ProviderStreamOptions } from "../llm/types.js";
import { createLazyRuntimeMethodBinder, createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { ImageDescriptionRequest, ImagesDescriptionRequest } from "./provider-types.js";

const loadImageRuntime = createLazyRuntimeModule(() => import("./image.js"));
const bindImageRuntime = createLazyRuntimeMethodBinder(loadImageRuntime);

export const describeImageWithModel: (
  params: ImageDescriptionRequest,
) => Promise<ImageDescriptionResult> = bindImageRuntime(
  (runtime) => runtime.describeImageWithModelCore,
);
export const describeImagesWithModel: (
  params: ImagesDescriptionRequest,
) => Promise<ImagesDescriptionResult> = bindImageRuntime(
  (runtime) => runtime.describeImagesWithModelCore,
);
export const describeImageWithModelPayloadTransform: (
  params: ImageDescriptionRequest,
  onPayload: ProviderStreamOptions["onPayload"],
) => Promise<ImageDescriptionResult> = bindImageRuntime(
  (runtime) => runtime.describeImageWithModelPayloadTransformCore,
);
export const describeImagesWithModelPayloadTransform: (
  params: ImagesDescriptionRequest,
  onPayload: ProviderStreamOptions["onPayload"],
) => Promise<ImagesDescriptionResult> = bindImageRuntime(
  (runtime) => runtime.describeImagesWithModelPayloadTransformCore,
);
