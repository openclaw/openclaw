import { listSupportedVideoGenerationModes } from "../../video-generation/capabilities.js";
import { listRuntimeVideoGenerationProviders } from "../../video-generation/runtime.js";
import {
  buildVideoGenerationTaskStatusDetails,
  buildVideoGenerationTaskStatusText,
  findActiveVideoGenerationTaskForSession,
  findDuplicateGuardVideoGenerationTaskForSession,
} from "../media-generation-task-status.js";
import {
  createMediaGenerateProviderListAction,
  createMediaGenerateTaskActions,
} from "./media-generate-tool-actions-shared.js";

export const createVideoGenerateListActionResult = createMediaGenerateProviderListAction<
  ReturnType<typeof listRuntimeVideoGenerationProviders>[number]
>({
  kind: "video_generation",
  listProviders: (params) => listRuntimeVideoGenerationProviders(params),
  emptyText: "No video-generation providers are registered.",
  listModes: listSupportedVideoGenerationModes,
  describeInputs: (provider, modes) => {
    const image = provider.capabilities.imageToVideo;
    return modes.includes("imageToVideo") &&
      image?.enabled &&
      image.supportedImageRoles?.length === 1 &&
      image.supportedImageRoles[0] === "reference_image"
      ? 'reference-only images require imageRoles: ["reference_image"] (one role per image); provider validates model support on submit'
      : undefined;
  },
  summarizeCapabilities: (provider, options) => {
    const supportedModes = options?.modes ?? listSupportedVideoGenerationModes(provider);
    const {
      generate: text = {},
      imageToVideo: image,
      videoToVideo: video,
      providerOptions,
    } = provider.capabilities;
    const generate = supportedModes.includes("generate") ? text : undefined;
    const imageToVideo =
      supportedModes.includes("imageToVideo") && image?.enabled ? image : undefined;
    const videoToVideo =
      supportedModes.includes("videoToVideo") && video?.enabled ? video : undefined;
    const activeModeCapabilities = [generate, imageToVideo, videoToVideo].filter(
      (capabilities) => capabilities !== undefined,
    );
    const maxDurationSeconds = activeModeCapabilities
      .map((capabilities) => capabilities.maxDurationSeconds)
      .find((value) => typeof value === "number");
    const supportedDurationSeconds = activeModeCapabilities
      .map((capabilities) => capabilities.supportedDurationSeconds)
      .find((value) => value && value.length > 0);
    const supportedDurationSecondsByModel = activeModeCapabilities
      .map((capabilities) => capabilities.supportedDurationSecondsByModel)
      .find((value) => value && Object.keys(value).length > 0);
    // Match request validation. An empty mode map rejects every key, while
    // an omitted map inherits the provider options for that mode.
    const declaredProviderOptions = Object.fromEntries(
      activeModeCapabilities.flatMap((mode) =>
        Object.entries(mode.providerOptions ?? providerOptions ?? {}),
      ),
    );
    const maxInputAudios =
      generate?.maxInputAudios ??
      imageToVideo?.maxInputAudios ??
      videoToVideo?.maxInputAudios ??
      (activeModeCapabilities.length ? provider.capabilities.maxInputAudios : undefined);
    const capabilities = [
      options?.includeModes !== false && supportedModes.length > 0
        ? `modes=${supportedModes.join("/")}`
        : null,
      generate?.maxVideos ? `maxVideos=${generate.maxVideos}` : null,
      imageToVideo?.maxInputImages ? `maxInputImages=${imageToVideo.maxInputImages}` : null,
      videoToVideo?.maxInputVideos ? `maxInputVideos=${videoToVideo.maxInputVideos}` : null,
      typeof maxInputAudios === "number" && maxInputAudios > 0
        ? `maxInputAudios=${maxInputAudios}`
        : null,
      maxDurationSeconds ? `maxDurationSeconds=${maxDurationSeconds}` : null,
      supportedDurationSeconds
        ? `supportedDurationSeconds=${supportedDurationSeconds.join("/")}`
        : null,
      supportedDurationSecondsByModel
        ? `supportedDurationSecondsByModel=${Object.entries(supportedDurationSecondsByModel)
            .map(([modelId, durations]) => `${modelId}:${durations.join("/")}`)
            .join("; ")}`
        : null,
      ...(
        [
          ["supportsResolution", "resolution"],
          ["supportsAspectRatio", "aspectRatio"],
          ["supportsSize", "size"],
          ["supportsAudio", "audio"],
          ["supportsWatermark", "watermark"],
        ] as const
      ).flatMap(([key, label]) =>
        activeModeCapabilities.some((modeCapabilities) => modeCapabilities[key]) ? [label] : [],
      ),
      Object.keys(declaredProviderOptions).length > 0
        ? `providerOptions={${Object.entries(declaredProviderOptions)
            .map(([key, type]) => `${key}:${type}`)
            .join(", ")}}`
        : null,
    ]
      .filter((entry): entry is string => Boolean(entry))
      .join(", ");
    return capabilities;
  },
});

export const {
  createStatusActionResult: createVideoGenerateStatusActionResult,
  createDuplicateGuardResult: createVideoGenerateDuplicateGuardResult,
} = createMediaGenerateTaskActions({
  inactiveText: "No active video generation task is currently running for this session.",
  findActiveTask: (sessionKey, agentId) =>
    findActiveVideoGenerationTaskForSession(sessionKey, { agentId }),
  findDuplicateTask: (sessionKey, request) =>
    findDuplicateGuardVideoGenerationTaskForSession(sessionKey, request),
  buildStatusText: buildVideoGenerationTaskStatusText,
  buildStatusDetails: buildVideoGenerationTaskStatusDetails,
});
