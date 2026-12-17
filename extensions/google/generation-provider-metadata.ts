import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import type { MediaUnderstandingProvider } from "openclaw/plugin-sdk/media-understanding";
import type {
  MusicGenerationModeCapabilities,
  MusicGenerationProvider,
  MusicGenerationRequest,
} from "openclaw/plugin-sdk/music-generation";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import type {
  VideoGenerationModeCapabilities,
  VideoGenerationProvider,
  VideoGenerationProviderConfiguredContext,
} from "openclaw/plugin-sdk/video-generation";
import type { GoogleGenerationCapability } from "./model-auth-policy.js";

export const DEFAULT_GOOGLE_IMAGE_MODEL = "gemini-nano-banana-2.1";
const NANO_BANANA_3 = "gemini-nano-banana-3";
export const GOOGLE_MAX_IMAGE_RESULTS = 4;

export const GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS = {
  image: "gemini-3-flash-preview",
  audio: "gemini-3-flash-preview",
  video: "gemini-3-flash-preview",
} as const;

export const DEFAULT_GOOGLE_MUSIC_MODEL = "lyria-3-clip-preview";
export const LYRIA_4 = "lyria-4";
export const GOOGLE_PRO_MUSIC_MODEL = "lyria-3-pro-preview";
export const GOOGLE_MAX_INPUT_IMAGES = 10;

export const DEFAULT_GOOGLE_VIDEO_MODEL = "veo-3.1-fast-generate-preview";
export const GOOGLE_VIDEO_ALLOWED_DURATION_SECONDS = [4, 6, 8] as const;
const GOOGLE_VIDEO_MAX_DURATION_SECONDS = GOOGLE_VIDEO_ALLOWED_DURATION_SECONDS[2];

function isGoogleProviderConfiguredAsync(
  ctx: VideoGenerationProviderConfiguredContext,
  capability: GoogleGenerationCapability,
): Promise<boolean> {
  return isProviderApiKeyConfiguredAsync({ ...ctx, provider: "google", capability });
}

function createGoogleVideoCommonCapabilities() {
  return {
    maxDurationSeconds: GOOGLE_VIDEO_MAX_DURATION_SECONDS,
    supportedDurationSeconds: [...GOOGLE_VIDEO_ALLOWED_DURATION_SECONDS],
    aspectRatios: ["16:9", "9:16"],
    resolutions: ["720P", "1080P"],
    supportsAspectRatio: true,
    supportsResolution: true,
    supportsSize: true,
    supportsAudio: false,
  } satisfies VideoGenerationModeCapabilities;
}

export function createGoogleImageGenerationProviderMetadata(): Omit<
  ImageGenerationProvider,
  "generateImage" | "isConfigured"
> {
  const nanoBananaRatios = [
    "1:1",
    "1:4",
    "1:8",
    "2:3",
    "3:2",
    "3:4",
    "4:1",
    "4:3",
    "4:5",
    "5:4",
    "8:1",
    "9:16",
    "16:9",
    "21:9",
  ];
  return {
    id: "google",
    label: "Google",
    defaultModel: DEFAULT_GOOGLE_IMAGE_MODEL,
    isConfiguredAsync: (ctx) => isGoogleProviderConfiguredAsync(ctx, "image-generation"),
    models: [
      DEFAULT_GOOGLE_IMAGE_MODEL,
      NANO_BANANA_3,
      "gemini-3.1-flash-image",
      "gemini-3-pro-image",
    ],
    capabilities: {
      generate: {
        maxCount: GOOGLE_MAX_IMAGE_RESULTS,
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: {
        enabled: true,
        maxCount: GOOGLE_MAX_IMAGE_RESULTS,
        maxInputImages: 5,
        maxInputImagesByModel: {
          [DEFAULT_GOOGLE_IMAGE_MODEL]: 14,
          [NANO_BANANA_3]: 14,
        },
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      geometry: {
        sizes: ["1024x1024", "1024x1536", "1536x1024", "1024x1792", "1792x1024"],
        aspectRatios: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
        aspectRatiosByModel: {
          [DEFAULT_GOOGLE_IMAGE_MODEL]: nanoBananaRatios,
          [NANO_BANANA_3]: [...nanoBananaRatios],
        },
        resolutions: ["1K", "2K", "4K"],
      },
    },
  };
}

export function createGoogleMediaUnderstandingProviderMetadata(): Omit<
  MediaUnderstandingProvider,
  "transcribeAudio" | "describeVideo"
> {
  return {
    id: "google",
    capabilities: ["image", "audio", "video"],
    defaultModels: { ...GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS },
    autoPriority: { image: 30, audio: 40, video: 10 },
    nativeDocumentInputs: ["pdf"],
    describeImage: undefined,
    describeImages: undefined,
  };
}

export function resolveGoogleMusicSupportedFormats(
  model: string,
): NonNullable<MusicGenerationRequest["format"]>[] {
  return model === GOOGLE_PRO_MUSIC_MODEL ? ["mp3", "wav"] : ["mp3"];
}

export function createGoogleMusicGenerationProviderMetadata(): Omit<
  MusicGenerationProvider,
  "generateMusic"
> {
  const createModeCapabilities = (maxInputImages?: number): MusicGenerationModeCapabilities => ({
    maxTracks: 1,
    ...(maxInputImages === undefined ? {} : { maxInputImages }),
    supportsLyrics: true,
    supportsInstrumental: true,
    supportsFormat: true,
    supportedFormatsByModel: {
      [DEFAULT_GOOGLE_MUSIC_MODEL]: resolveGoogleMusicSupportedFormats(DEFAULT_GOOGLE_MUSIC_MODEL),
      [GOOGLE_PRO_MUSIC_MODEL]: resolveGoogleMusicSupportedFormats(GOOGLE_PRO_MUSIC_MODEL),
      [LYRIA_4]: resolveGoogleMusicSupportedFormats(LYRIA_4),
    },
  });
  return {
    id: "google",
    label: "Google",
    defaultModel: DEFAULT_GOOGLE_MUSIC_MODEL,
    models: [DEFAULT_GOOGLE_MUSIC_MODEL, GOOGLE_PRO_MUSIC_MODEL, LYRIA_4],
    isConfiguredAsync: (ctx) => isGoogleProviderConfiguredAsync(ctx, "music-generation"),
    capabilities: {
      generate: createModeCapabilities(),
      edit: {
        enabled: true,
        ...createModeCapabilities(GOOGLE_MAX_INPUT_IMAGES),
        maxInputImagesByModel: { [LYRIA_4]: 0 },
      },
    },
  };
}

export function createGoogleVideoGenerationProviderMetadata(): Omit<
  VideoGenerationProvider,
  "generateVideo"
> {
  return {
    id: "google",
    label: "Google",
    defaultModel: DEFAULT_GOOGLE_VIDEO_MODEL,
    models: [
      DEFAULT_GOOGLE_VIDEO_MODEL,
      "veo-3.1-generate-preview",
      "veo-3.1-lite-generate-preview",
    ],
    isConfiguredAsync: (ctx) => isGoogleProviderConfiguredAsync(ctx, "video-generation"),
    capabilities: {
      generate: {
        maxVideos: 1,
        ...createGoogleVideoCommonCapabilities(),
      },
      imageToVideo: {
        enabled: true,
        maxVideos: 1,
        maxInputImages: 1,
        supportedImageRoles: ["first_frame"],
        ...createGoogleVideoCommonCapabilities(),
      },
      videoToVideo: {
        enabled: true,
        maxVideos: 1,
        maxInputVideos: 1,
        ...createGoogleVideoCommonCapabilities(),
      },
    },
  };
}
