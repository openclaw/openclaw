import type {
  VideoGenerationMode,
  VideoGenerationModeCapabilities,
  VideoGenerationProviderCapabilities,
  VideoGenerationTransformCapabilities,
} from "./types.js";

export function listSupportedVideoGenerationModes(provider: {
  capabilities: VideoGenerationProviderCapabilities;
}): VideoGenerationMode[] {
  const modes: VideoGenerationMode[] = ["generate"];
  const imageToVideo = provider.capabilities.imageToVideo;
  if (imageToVideo?.enabled) {
    modes.push("imageToVideo");
  }
  const videoToVideo = provider.capabilities.videoToVideo;
  if (videoToVideo?.enabled) {
    modes.push("videoToVideo");
  }
  return modes;
}

export function resolveVideoGenerationModeCapabilities(params: {
  provider?: { capabilities: VideoGenerationProviderCapabilities };
  model?: string;
  inputImageCount?: number;
  inputVideoCount?: number;
}): {
  mode: VideoGenerationMode | null;
  capabilities: VideoGenerationModeCapabilities | VideoGenerationTransformCapabilities | undefined;
} {
  const inputImageCount = params.inputImageCount ?? 0;
  const inputVideoCount = params.inputVideoCount ?? 0;
  let mode: VideoGenerationMode | null = "generate";
  if (inputImageCount > 0 && inputVideoCount > 0) {
    mode = null;
  } else if (inputVideoCount > 0) {
    mode = "videoToVideo";
  } else if (inputImageCount > 0) {
    mode = "imageToVideo";
  }
  const capabilities = params.provider?.capabilities;
  const withModelLimits = <
    T extends VideoGenerationModeCapabilities | VideoGenerationTransformCapabilities | undefined,
  >(
    caps: T,
  ): T => {
    // Model-specific caps narrow the provider defaults without mutating the
    // registered provider object shared across requests.
    const model = params.model?.trim();
    if (!caps || !model) {
      return caps;
    }
    const maxInputImages = caps.maxInputImagesByModel?.[model];
    const maxInputVideos = caps.maxInputVideosByModel?.[model];
    const maxInputAudios = caps.maxInputAudiosByModel?.[model];
    if (
      typeof maxInputImages !== "number" &&
      typeof maxInputVideos !== "number" &&
      typeof maxInputAudios !== "number"
    ) {
      return caps;
    }
    return {
      ...caps,
      ...(typeof maxInputImages === "number" ? { maxInputImages } : {}),
      ...(typeof maxInputVideos === "number" ? { maxInputVideos } : {}),
      ...(typeof maxInputAudios === "number" ? { maxInputAudios } : {}),
    };
  };
  if (!capabilities) {
    return { mode, capabilities: undefined };
  }
  if (mode) {
    return {
      mode,
      capabilities: withModelLimits(capabilities[mode]),
    };
  }
  const videoToVideoCapabilities = withModelLimits(capabilities.videoToVideo);
  // Mixed image+video references have no first-class mode label, but providers
  // may support them through video-to-video capabilities that also accept images.
  if (
    inputImageCount > 0 &&
    inputVideoCount > 0 &&
    videoToVideoCapabilities?.enabled &&
    (videoToVideoCapabilities.maxInputImages ?? 0) > 0
  ) {
    return {
      mode,
      capabilities: videoToVideoCapabilities,
    };
  }
  return {
    mode,
    capabilities: undefined,
  };
}

export function formatUnsupportedVideoReferenceInputError(params: {
  label: string;
  inputImageCount: number;
  inputVideoCount: number;
}): string | undefined {
  if (params.inputImageCount > 0 && params.inputVideoCount === 0) {
    return `${params.label} does not support reference images. Remove the image or choose a video model that supports images.`;
  }
  if (params.inputVideoCount === 0) {
    return undefined;
  }
  const visualLabel =
    params.inputImageCount > 0 ? "images and videos together" : "reference videos";
  return `${params.label} does not support ${visualLabel}. Remove the reference files or choose a video model that supports them.`;
}
