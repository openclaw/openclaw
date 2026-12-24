import type { ChannelId } from "../channels/plugins/types.public.js";
import type { SecretInputMode } from "../plugins/provider-auth-types.js";
import type { GatewayDaemonRuntime } from "./daemon-runtime.js";

export type OnboardMode = "local" | "remote";

type BuiltInAuthChoice =
  /** @deprecated Use `setup-token`. */
  "oauth" | "setup-token" | "token" | "apiKey" | "custom-api-key" | "skip";
export type AuthChoice = BuiltInAuthChoice | (string & {});

export type AuthChoiceGroupId = "custom" | (string & {});
export type ResetScope = "config" | "config+creds+sessions" | "full";
const NODE_MANAGER_CHOICES = ["npm", "pnpm", "bun"] as const;
export type NodeManagerChoice = (typeof NODE_MANAGER_CHOICES)[number];
const ONBOARD_FLOWS = ["quickstart", "advanced", "manual", "import"] as const;
type OnboardFlow = (typeof ONBOARD_FLOWS)[number];
export type ChannelChoice = ChannelId;
export type { SecretInputMode } from "../plugins/provider-auth-types.js";

export function isNodeManagerChoice(value: unknown): value is NodeManagerChoice {
  return NODE_MANAGER_CHOICES.some((choice) => choice === value);
}

export function isOnboardFlow(value: unknown): value is OnboardFlow {
  return ONBOARD_FLOWS.some((flow) => flow === value);
}

type OnboardDynamicProviderOptions = {
  [optionKey: string]: unknown;
};

export type OnboardOptions = OnboardDynamicProviderOptions & {
  desktopSetupScope?: import("../wizard/setup.desktop.js").DesktopSetupScope;
  mode?: OnboardMode;
  flow?: OnboardFlow;
  classic?: boolean;
  tui?: boolean;
  workspace?: string;
  agentName?: string;
  team?: boolean;
  nonInteractive?: boolean;
  acceptRisk?: boolean;
  reset?: boolean;
  resetScope?: ResetScope;
  authChoice?: AuthChoice;
  tokenProvider?: string;
  token?: string;
  tokenProfileId?: string;
  tokenExpiresIn?: string;
  secretInputMode?: SecretInputMode;
  arceeaiApiKey?: string;
  cloudflareAiGatewayAccountId?: string;
  cloudflareAiGatewayGatewayId?: string;
  customBaseUrl?: string;
  customApiKey?: string;
  customNoAuth?: boolean;
  lmstudioApiKey?: string;
  customModelId?: string;
  customModelIds?: string[];
  customProviderId?: string;
  customCompatibility?: "openai" | "openai-responses" | "anthropic";
  customImageInput?: boolean;
  gatewayPort?: number;
  gatewayBind?: "loopback" | "lan" | "auto" | "custom" | "tailnet";
  gatewayBindDisplay?: OnboardOptions["gatewayBind"];
  gatewayAuth?: "token" | "password";
  gatewayToken?: string;
  gatewayTokenRefEnv?: string;
  gatewayPassword?: string;
  tailscale?: "off" | "serve" | "funnel";
  installDaemon?: boolean;
  daemonRuntime?: GatewayDaemonRuntime;
  skipChannels?: boolean;
  skipSkills?: boolean;
  skipBootstrap?: boolean;
  skipSearch?: boolean;
  skipHealth?: boolean;
  skipUi?: boolean;
  suppressGatewayTokenOutput?: boolean;
  skipHooks?: boolean;
  nodeManager?: NodeManagerChoice;
  remoteUrl?: string;
  remoteToken?: string;
  remotePassword?: string;
  importFrom?: string;
  importSource?: string;
  importSecrets?: boolean;
  json?: boolean;
};
