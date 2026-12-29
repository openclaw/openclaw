import {
  asSafeIntegerInRange,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import type { CanvasDocumentViewResult } from "../../packages/gateway-protocol/src/schema/canvas.js";
import type { ConnectParams } from "../../packages/gateway-protocol/src/schema/frames.js";
import type { PluginControlUiModule } from "../../packages/gateway-protocol/src/schema/plugins.js";

export const CONTROL_UI_BOOTSTRAP_CONFIG_PATH = "/control-ui-config.json";

export function matchesControlUiBootstrapConfigPath(pathname: string, basePath: string): boolean {
  return (
    pathname === `${basePath}${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}` ||
    (basePath === "" && pathname === `/__openclaw__${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`)
  );
}

export const CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE = "data-openclaw-bootstrap-config";

export const CONTROL_UI_BOOTSTRAP_PROFILE_FRAGMENT_PARAM = "bootstrapProfile";
export const CONTROL_UI_OWNER_BOOTSTRAP_PROFILE_HINT = "owner";
export type ControlUiBootstrapProfileHint = typeof CONTROL_UI_OWNER_BOOTSTRAP_PROFILE_HINT;

export const CONTROL_UI_ROLE_REFRESH_CAP = "operator-role-refresh";
export const CONTROL_UI_HANDSHAKE_TIMEOUT_MS = 65_000;
export const SESSION_REPLY_PARTS = "session-reply-parts-v1";
export const SESSION_REPLY_PART_BYTES = 8 * 1024;
export const MAX_SESSION_REPLY_BYTES = 256 * 1024;

export function acceptsSessionReplyParts(connect: ConnectParams) {
  return (
    connect.client.id === "openclaw-control-ui" &&
    connect.client.mode === "webchat" &&
    (connect.role ?? "operator") === "operator" &&
    connect.caps?.includes(SESSION_REPLY_PARTS)
  );
}

export const CONTROL_UI_OPERATOR_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
] as const;

export const CONTROL_UI_BASE_PATH_ATTRIBUTE = "data-openclaw-control-ui-base-path";

export const CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE = "data-openclaw-terminal-enabled";

export const CONTROL_UI_ID_LABS_ATTRIBUTE = "data-openclaw-id-enabled";

export const CONTROL_UI_ENVIRONMENT_ATTRIBUTE = "data-openclaw-environment";
export const CONTROL_UI_ENVIRONMENT_COLORS = [
  "teal",
  "amber",
  "purple",
  "coral",
  "pink",
  "blue",
  "green",
  "red",
  "gray",
] as const;
export type ControlUiEnvironment = {
  label: string;
  color: (typeof CONTROL_UI_ENVIRONMENT_COLORS)[number];
};

export type ControlUiEmbedSandboxMode = NonNullable<CanvasDocumentViewResult["embedSandbox"]>;

export type ControlUiPluginFrameGrantAck = {
  pluginId: string;
  path: string;
  match: "exact" | "prefix";
};

export function projectControlUiTimeouts(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries: Array<[string, number]> = [];
  for (const [key, raw] of Object.entries(value)) {
    if (key !== "session-title" && !/^ui(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/u.test(key)) {
      continue;
    }
    const timeout = asSafeIntegerInRange(raw, { min: 1, max: MAX_TIMER_TIMEOUT_MS });
    if (timeout !== undefined) {
      entries.push([key, timeout]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export type ControlUiBootstrapConfig = {
  timeouts?: Record<string, number>;
  preferences?: {
    profileId?: string;
    config?: Record<string, unknown>;
    entries?: Record<string, unknown>;
  };
  basePath: string;
  assistantName: string;
  assistantAvatar: string;
  assistantAvatarSource?: string | null;
  assistantAvatarStatus?: "none" | "local" | "remote" | "data" | null;
  assistantAvatarReason?: string | null;
  assistantAgentId?: string;
  serverVersion?: string;
  serverBuildId?: string;
  devGitBranch?: string;
  embedSandbox?: ControlUiEmbedSandboxMode;
  allowExternalEmbedUrls?: boolean;
  automaticallyFetchFavicons?: boolean;
  chatBubblesEnabled?: boolean;
  audioRecordingsEnabled?: boolean;
  openclawIdEnabled?: boolean;
  composerPredictionsEnabled?: boolean;
  seamColor?: string;
  environment?: ControlUiEnvironment;
  configReadOnly?: boolean;
  configReadOnlyNotice?: string;
  communityInvite?: boolean;
  newSessionModelDefaults?: "last-used" | "configured";
  terminalEnabled?: boolean;
  uploadsEnabled?: boolean;
  cliAgentsEnabled?: boolean;
  pluginAssetsRequireAuth?: boolean;
  pluginFrameGrants?: ControlUiPluginFrameGrantAck[];
  pluginControlUiModules?: PluginControlUiModule[];
  /** Present only when `diagnostics.otel.controlUi` is effective; absent means no browser telemetry. */
  browserTelemetry?: { sampleRate: number };
};
