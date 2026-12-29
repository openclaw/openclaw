import type { Result } from "@openclaw/normalization-core/result";
import type {
  AudioTranscriptionResult,
  ImageDescriptionResult,
  ImagesDescriptionInput,
  ImagesDescriptionResult,
  MediaUnderstandingCapability,
  MediaUnderstandingProviderMetadata,
  StructuredExtractionInput,
  StructuredExtractionResult,
  VideoDescriptionResult,
} from "../../packages/media-understanding-common/src/types.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderResolveSyntheticAuthContext } from "../plugins/provider-external-auth.types.js";
import type {
  AudioTranscriptionRequest,
  MediaUnderstandingProviderAuthResult,
  MediaUnderstandingProviderSyntheticAuthResult,
  VideoDescriptionRequest,
} from "./types.js";

export type AudioTranscriptionConfigContext = Pick<
  AudioTranscriptionRequest,
  "baseUrl" | "headers" | "request" | "model"
> & {
  cfg: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  profile?: string;
  preferredProfile?: string;
};

type AudioTranscriptionContext = Omit<AudioTranscriptionRequest, "apiKey" | "auth"> &
  AudioTranscriptionConfigContext;

export type ImageDescriptionRequest = ImagesDescriptionInput &
  Omit<ImagesDescriptionRequest, "images">;

export type ImagesDescriptionRequest = {
  requestEndpoint?: { baseUrl: string; headers?: Record<string, string> };
  resolveRequestEndpoint?: () => Promise<ImagesDescriptionRequest["requestEndpoint"]>;
  images: ImagesDescriptionInput[];
  model: string;
  provider: string;
  prompt?: string;
  maxTokens?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  profile?: string;
  preferredProfile?: string;
  authStore?: AuthProfileStore;
  agentId?: string;
  agentDir: string;
  workspaceDir?: string;
  preparedModelRuntime?: Readonly<{
    agentDir: string;
    workspaceDir?: string;
    config: OpenClawConfig;
    createStores: () => unknown;
  }>;
  cfg: OpenClawConfig;
};

export type StructuredExtractionRequest = Omit<
  ImagesDescriptionRequest,
  | "images"
  | "prompt"
  | "maxTokens"
  | "agentId"
  | "workspaceDir"
  | "preparedModelRuntime"
  | "resolveRequestEndpoint"
> & {
  input: StructuredExtractionInput[];
  instructions: string;
  schemaName?: string;
  jsonSchema?: unknown;
  jsonMode?: boolean;
};

export type MediaUnderstandingProviderAuthContext = ProviderResolveSyntheticAuthContext;

export type MediaUnderstandingProvider = MediaUnderstandingProviderMetadata & {
  id: string;
  autoSelect?: boolean | Partial<Record<MediaUnderstandingCapability, boolean>>;
  inheritConfiguredImageCapability?: boolean;
  sharedEntryCapabilities?: MediaUnderstandingCapability[];
  resolveAuth?: (
    ctx: MediaUnderstandingProviderAuthContext,
  ) => MediaUnderstandingProviderAuthResult | null | undefined;
  /** @deprecated Use resolveAuth. */
  resolveSyntheticAuth?: (
    ctx: MediaUnderstandingProviderAuthContext,
  ) => MediaUnderstandingProviderSyntheticAuthResult | null | undefined;
  transcribeAudio?: (req: AudioTranscriptionRequest) => Promise<AudioTranscriptionResult>;
  isAudioConfigured?: (context: AudioTranscriptionConfigContext) => boolean | Promise<boolean>;
  transcribeAudioWithContext?: (
    req: AudioTranscriptionContext,
  ) => Promise<Result<AudioTranscriptionResult, unknown>>;
  describeVideo?: (req: VideoDescriptionRequest) => Promise<VideoDescriptionResult>;
  describeImage?: (req: ImageDescriptionRequest) => Promise<ImageDescriptionResult>;
  describeImages?: (req: ImagesDescriptionRequest) => Promise<ImagesDescriptionResult>;
  extractStructured?: (req: StructuredExtractionRequest) => Promise<StructuredExtractionResult>;
};
