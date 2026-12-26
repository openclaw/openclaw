/// <reference lib="es2026.typedarrays" />

import {
  buildGatewayConnectAuth,
  buildDeviceAuthPayload,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  LONG_OPERATION_RECEIPTS,
  resolveGatewayConnectScopes,
  resolveModelCatalogConnect,
  selectGatewayConnectAuth,
  MIN_CLIENT_PROTOCOL_VERSION,
  OPTIONAL_AUTH_ACCOUNT_NAME_CAP,
  PROTOCOL_VERSION,
  type ConnectParams,
  type GatewayClientMode,
  type GatewayClientName,
  type GatewayConnectAuthSelection,
  type GatewayProtocolRequestTiming,
  type GatewaySessionMessageSubscriptionOptions,
  type EventFrame,
  type HelloOk,
} from "@openclaw/gateway-client/browser";
import {
  CONTROL_UI_OPERATOR_SCOPES,
  CONTROL_UI_OWNER_BOOTSTRAP_PROFILE_HINT,
  CONTROL_UI_ROLE_REFRESH_CAP,
  type ControlUiBootstrapProfileHint,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  BOOTSTRAP_HANDOFF_OPERATOR_SCOPES,
  CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES,
} from "../../../src/shared/device-bootstrap-profile.js";
import { roleScopesAllow } from "../../../src/shared/operator-scope-compat.js";
import type {
  NativeGatewayAuthorization,
  NativeGatewayConnectAuth,
} from "../app/native-gateway-auth-contract.ts";
import {
  isNativeEmbedHost,
  isNativeMobileHost,
  isNativeWebChromeHost,
} from "../app/native-web-chrome.ts";
import { i18n } from "../i18n/index.ts";
import {
  loadDeviceAuthToken,
  loadOrCreateDeviceIdentity,
  signDevicePayload,
} from "../lib/nodes/index.ts";
import { isTrustedRetryEndpoint, type GatewayBrowserCloseInfo } from "./gateway-connect-errors.ts";

export type GatewayControlUiPluginTab = NonNullable<HelloOk["controlUiTabs"]>[number];
export type GatewayControlUiPluginWidgetKind = NonNullable<HelloOk["controlUiWidgetKinds"]>[number];
export type GatewayHelloOk = Omit<HelloOk, "server" | "features" | "snapshot" | "policy"> & {
  server?: Partial<HelloOk["server"]>;
  features?: Partial<HelloOk["features"]>;
  snapshot?: Partial<HelloOk["snapshot"]>;
  policy?: Partial<HelloOk["policy"]>;
};

export type GatewayBrowserClientOptions = GatewayBrowserConnectOptions & {
  offlineRecoveryScope?: string;
  onHello?: (hello: GatewayHelloOk, earlyCatalog?: ConnectParams["modelCatalog"]) => void;
  onEvent?: (evt: EventFrame) => void;
  onClose?: (info: GatewayBrowserCloseInfo) => void;
  onConnecting?: () => void;
  onReconnectScheduled?: (delayMs: number) => void;
  onGap?: (info: { expected: number; received: number }) => void;
  onRequestTiming?: (timing: GatewayProtocolRequestTiming) => void;
  onRecoveryScopeChange?: () => void;
};

export type GatewayEventListener = (evt: EventFrame) => void;

type GatewayBrowserConnectOptions = {
  foregroundReconnect?: boolean;
  includeSessionMessageBodies?: boolean;
  url: string;
  nativeConnectAuth?: NativeGatewayConnectAuth;
  token?: string;
  bootstrapToken?: string;
  bootstrapProfile?: ControlUiBootstrapProfileHint;
  password?: string;
  clientName?: GatewayClientName;
  clientVersion?: string;
  clientBuildId?: string;
  platform?: string;
  deviceFamily?: string;
  mode?: GatewayClientMode;
  instanceId?: string;
  scopes?: string[];
  modelCatalog?: ConnectParams["modelCatalog"];
  knownModelCatalogRevision?: string;
};

export const CONTROL_UI_OPERATOR_ROLE = "operator";

export function browserGatewayClientName(options: GatewayBrowserConnectOptions): GatewayClientName {
  return options.clientName ?? GATEWAY_CLIENT_NAMES.CONTROL_UI;
}

export type ConnectPlan = {
  subscriptionTail: boolean;
  generation: number;
  params: ConnectParams;
  explicitGatewayToken?: string;
  selectedAuth: GatewayConnectAuthSelection;
  deviceIdentity: Awaited<ReturnType<typeof loadOrCreateDeviceIdentity>> | null;
};

const CHAT_SUBSCRIPTION_TAIL = "chat-subscription-tail-v1";

export function subscriptionHistoryFor(
  client: Pick<ConnectPlan, "subscriptionTail">,
  history: GatewaySessionMessageSubscriptionOptions["initialHistory"],
) {
  return history?.maxBytes === 256 * 1024 && history.cursor === undefined && client.subscriptionTail
    ? { ...history, maxBytes: 6_144 }
    : history;
}

function browserDeviceFamily(): string | undefined {
  if (navigator.platform !== "MacIntel") {
    return undefined;
  }
  return navigator.maxTouchPoints > 1 || /iPad/u.test(navigator.userAgent) ? "iPad" : "Mac";
}

export async function deriveLegacyV4RecoveryScope(material: string | undefined): Promise<string> {
  if (!material || typeof crypto === "undefined" || !crypto.subtle) {
    return "";
  }
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
    return new Uint8Array(digest).toHex();
  } catch {
    return "";
  }
}

function selectBrowserGatewayConnectAuth(
  opts: GatewayBrowserConnectOptions,
  deviceId: string,
  pendingDeviceTokenRetry: boolean,
): GatewayConnectAuthSelection {
  const storedEntry = loadDeviceAuthToken({
    deviceId,
    gatewayUrl: opts.url,
    role: CONTROL_UI_OPERATOR_ROLE,
  });
  const storedScopes = storedEntry?.scopes ?? [];
  const storedTokenCanRead = roleScopesAllow({
    role: CONTROL_UI_OPERATOR_ROLE,
    requestedScopes: ["operator.sessions.read"],
    allowedScopes: storedScopes,
  });
  return selectGatewayConnectAuth({
    token: opts.token,
    bootstrapToken: opts.bootstrapToken,
    password: opts.password,
    storedToken: storedTokenCanRead ? storedEntry?.token : undefined,
    storedScopes: storedEntry?.scopes,
    pendingDeviceTokenRetry,
    trustedDeviceTokenRetry: isTrustedRetryEndpoint(opts.url),
    preferBootstrapToken: true,
  });
}

export async function buildBrowserGatewayConnectPlan({
  opts,
  nonce: connectNonce,
  challengeTs: connectChallengeTs,
  generation,
  serverCapabilities,
  signal: nativeSignal,
  remoteIngress,
  roleRefreshScopes,
  pendingDeviceTokenRetry,
}: {
  opts: GatewayBrowserConnectOptions;
  nonce: string | null;
  challengeTs: number | null | undefined;
  generation: number;
  serverCapabilities: readonly string[];
  signal: AbortSignal;
  remoteIngress: boolean;
  roleRefreshScopes?: string[];
  pendingDeviceTokenRetry: boolean;
}): Promise<ConnectPlan> {
  const role = CONTROL_UI_OPERATOR_ROLE;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  const explicitGatewayToken = opts.token?.trim() || undefined;
  const explicitPassword = opts.password?.trim() || undefined;

  let selectedAuth: GatewayConnectAuthSelection = {
    authToken: explicitGatewayToken,
    authPassword: explicitPassword,
  };
  let nativeAuth: NativeGatewayAuthorization | undefined;
  if (opts.nativeConnectAuth) {
    if (
      !connectNonce ||
      typeof connectChallengeTs !== "number" ||
      !Number.isSafeInteger(connectChallengeTs)
    ) {
      throw new Error("The Gateway did not provide a valid native authentication challenge.");
    }
    nativeAuth = await opts.nativeConnectAuth({
      gatewayUrl: opts.url,
      nonce: connectNonce,
      signedAt: connectChallengeTs,
      signal: nativeSignal,
    });
    nativeSignal.throwIfAborted();
    selectedAuth = {
      authToken: nativeAuth.auth.token,
      authPassword: nativeAuth.auth.password,
      resolvedDeviceToken: nativeAuth.auth.deviceToken,
    };
  }
  const client: ConnectParams["client"] = {
    ...(nativeAuth?.client ?? {
      id: browserGatewayClientName(opts),
      version: opts.clientVersion ?? "control-ui",
      platform: opts.platform ?? navigator.platform ?? "web",
      deviceFamily:
        opts.deviceFamily ?? (opts.platform === undefined ? browserDeviceFamily() : undefined),
      mode: opts.mode ?? GATEWAY_CLIENT_MODES.WEBCHAT,
      instanceId: opts.instanceId,
    }),
    buildId: opts.clientBuildId,
    ...(timeZone ? { timeZone } : {}),
  };
  const deviceIdentity = nativeAuth ? null : await loadOrCreateDeviceIdentity().catch(() => null);
  if (deviceIdentity) {
    selectedAuth =
      remoteIngress || roleRefreshScopes
        ? {}
        : selectBrowserGatewayConnectAuth(opts, deviceIdentity.deviceId, pendingDeviceTokenRetry);
  }
  if (!nativeAuth) {
    selectedAuth.authPassword ??= selectedAuth.authToken;
  }
  const scopes =
    nativeAuth?.scopes ??
    roleRefreshScopes ??
    resolveGatewayConnectScopes({
      requestedScopes: selectedAuth.authBootstrapToken
        ? opts.bootstrapProfile === CONTROL_UI_OWNER_BOOTSTRAP_PROFILE_HINT
          ? [...CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES]
          : [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES]
        : opts.scopes,
      usingStoredDeviceToken: selectedAuth.usingStoredDeviceToken,
      storedScopes: selectedAuth.storedScopes,
      defaultScopes: CONTROL_UI_OPERATOR_SCOPES,
    });
  let device = nativeAuth?.device;
  if (deviceIdentity) {
    if (connectChallengeTs === null) {
      throw new Error("gateway connect challenge timestamp invalid");
    }
    const signedAt = connectChallengeTs ?? Date.now();
    const nonce = connectNonce ?? "";
    const payload = buildDeviceAuthPayload({
      deviceId: deviceIdentity.deviceId,
      clientId: client.id,
      clientMode: client.mode,
      role,
      scopes,
      signedAtMs: signedAt,
      token: selectedAuth.signatureToken ?? null,
      nonce,
    });
    const signature = await signDevicePayload(deviceIdentity.privateKey, payload);
    device = {
      id: deviceIdentity.deviceId,
      publicKey: deviceIdentity.publicKey,
      signature,
      signedAt,
      nonce,
    };
  }
  const mobileHost = isNativeMobileHost();
  const webClient = !nativeAuth && !mobileHost && client.id === GATEWAY_CLIENT_NAMES.CONTROL_UI;
  const refreshRole =
    webClient &&
    (selectedAuth.usingStoredDeviceToken || roleRefreshScopes) &&
    opts.scopes === undefined &&
    !explicitGatewayToken;
  const inlineVideo =
    webClient && typeof window !== "undefined" && !isNativeEmbedHost() && !isNativeWebChromeHost();
  return {
    generation,
    subscriptionTail: !nativeAuth && serverCapabilities.includes(CHAT_SUBSCRIPTION_TAIL),
    params: {
      minProtocol: MIN_CLIENT_PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client,
      role,
      scopes,
      device,
      ...(!nativeAuth && opts.includeSessionMessageBodies
        ? { includeSessionMessageBodies: true }
        : {}),
      ...resolveModelCatalogConnect({
        get modelCatalog() {
          return opts.modelCatalog;
        },
        get knownModelCatalogRevision() {
          return opts.knownModelCatalogRevision;
        },
        serverCapabilities,
        caps: [
          ...(refreshRole ? [CONTROL_UI_ROLE_REFRESH_CAP] : []),
          "agent-kind",
          "approvals",
          "approval-review-evidence",
          "template-greeting-pending",
          "template-scripts",
          "terminal-offset-seq",
          "terminal-session-metadata",
          "terminal-upload-path-style",
          "tool-events",
          ...(webClient ? ["compact-tool-events", "google-live-interactions-webrtc"] : []),
          "chat-only-assistant-text",
          "chat-queue-status",
          ...(!nativeAuth ? ["chat-history-compact-delta-v1", CHAT_SUBSCRIPTION_TAIL] : []),
          "hello-health-on-demand",
          "health-summary",
          "hello-presence-self",
          "secret-store-owner",
          "session-scoped-events",
          "session-editor-attachment-warnings",
          ...(inlineVideo ? ["session-editor-inline-video"] : []),
          "personal-session-pins",
          "presence-deltas",
          ...(webClient && opts.foregroundReconnect
            ? ["presence-on-demand", "chat-cursor-commands-on-demand", "chat-history-silent-reply"]
            : []),
          "session-search-match-lines",
          ...(!nativeAuth
            ? ["session-row-deltas", "session-event-field-refs", "roster-message-bodies-optional"]
            : []),
          "inline-widgets",
          "invite-pending-profiles",
          "model-selection-policy",
          "model-wait-status",
          LONG_OPERATION_RECEIPTS,
          OPTIONAL_AUTH_ACCOUNT_NAME_CAP,
          "question-form-message",
          "question-requester-session",
          ...(!mobileHost ? ["ui-agent-github-settings", "ui-commands"] : []),
          "ultrafast",
          "update-host-install",
          "usage-refreshing",
        ],
      }),
      auth: nativeAuth?.auth ?? buildGatewayConnectAuth(selectedAuth),
      userAgent: navigator.userAgent,
      locale: i18n.getRequestedLocale(),
    },
    explicitGatewayToken: nativeAuth ? undefined : explicitGatewayToken,
    selectedAuth,
    deviceIdentity,
  };
}
