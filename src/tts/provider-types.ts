import type { TalkProviderConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ResolvedTtsPersona, TtsModelOverrideConfig } from "../config/types.tts.js";
import type {
  SpeechProviderConfig,
  SpeechProviderId,
  SpeechProviderOverrides,
  SpeechSynthesisTarget,
} from "./tts-runtime-types.js";

export type SpeechModelOverridePolicy = {
  [Key in keyof TtsModelOverrideConfig]-?: Exclude<TtsModelOverrideConfig[Key], undefined>;
};

type SpeechProviderSelection = {
  selectedExplicitly?: boolean;
  savedKeyEligible?: boolean;
  agentDir?: string;
};

export type SpeechProviderConfiguredContext = SpeechProviderSelection & {
  cfg?: OpenClawConfig;
  providerConfig: SpeechProviderConfig;
  timeoutMs: number;
};

export type SpeechSynthesisRequest = SpeechProviderSelection & {
  text: string;
  cfg: OpenClawConfig;
  providerConfig: SpeechProviderConfig;
  target: SpeechSynthesisTarget;
  providerOverrides?: SpeechProviderOverrides;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type SpeechSynthesisStreamRequest = SpeechSynthesisRequest;

export type SpeechTelephonySynthesisRequest = Omit<SpeechSynthesisRequest, "target">;

export type SpeechProviderPrepareSynthesisContext = SpeechSynthesisRequest & {
  isTalk?: boolean;
  persona?: ResolvedTtsPersona;
  personaProviderConfig?: SpeechProviderConfig;
};

export type SpeechListVoicesRequest = {
  cfg?: OpenClawConfig;
  providerConfig?: SpeechProviderConfig;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
};

export type SpeechProviderResolveConfigContext = {
  cfg: OpenClawConfig;
  rawConfig: Record<string, unknown>;
  timeoutMs: number;
};

export type SpeechDirectiveTokenParseContext = {
  key: string;
  value: string;
  policy: SpeechModelOverridePolicy;
  selectedProvider?: SpeechProviderId;
  providerConfig?: SpeechProviderConfig;
  currentOverrides?: SpeechProviderOverrides;
};

export type SpeechProviderResolveTalkConfigContext = {
  cfg: OpenClawConfig;
  baseTtsConfig: Record<string, unknown>;
  talkProviderConfig: TalkProviderConfig;
  timeoutMs: number;
};

export type SpeechProviderResolveTalkOverridesContext = {
  talkProviderConfig: TalkProviderConfig;
  params: Record<string, unknown>;
};
