import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { normalizeRouteBasePath } from "@openclaw/uirouter";
import {
  CONTROL_UI_BOOTSTRAP_CONFIG_PATH,
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  CONTROL_UI_ENVIRONMENT_ATTRIBUTE,
  CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE,
  type ControlUiBootstrapConfig,
  type ControlUiEmbedSandboxMode,
  type ControlUiEnvironment,
  type ControlUiPluginFrameGrantAck,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS } from "../../../src/gateway/control-ui-plugin-frame-contract.js";
import { registerListener } from "../../../src/shared/listeners.js";
import { uiDevGatewayResourceUrl } from "../dev-gateway.ts";
import { normalizeAssistantIdentity } from "../lib/assistant-identity.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import { fetchControlUiResource } from "./browser-http.ts";
import { resolveControlUiAuthCandidates, type ControlUiAuthSource } from "./control-ui-auth.ts";
import { applyControlUiOperatorSeamColor } from "./control-ui-presentation.ts";
import { canReloadControlUiDocument } from "./document-reload-guard.ts";

type ApplicationConfig = {
  preferences?: ControlUiBootstrapConfig["preferences"];
  assistantIdentity: ReturnType<typeof normalizeAssistantIdentity>;
  serverVersion: string | null;
  serverBuildId?: string | null;
  devGitBranch: string | null;
  environment: ControlUiEnvironment | null;
  readOnlyConfig?: ReadOnlyConfigNotice;
  embedSandboxMode: ControlUiEmbedSandboxMode;
  allowExternalEmbedUrls: boolean;
  automaticallyFetchFavicons: boolean;
  linkFaviconSlots: boolean;
  communityInvite: boolean;
  chatBubblesEnabled?: boolean;
  audioRecordingsEnabled?: boolean;
  openclawIdEnabled?: boolean;
  composerPredictionsEnabled?: boolean;
  newSessionModelDefaults?: "last-used" | "configured" | null;
  terminalEnabled: boolean;
  uploadsEnabled: boolean;
  cliAgentsEnabled?: boolean;
  pluginAssetsRequireAuth: boolean;
  pluginFrameGrants: ControlUiPluginFrameGrantAck[];
  pluginControlUiModules: NonNullable<ControlUiBootstrapConfig["pluginControlUiModules"]>;
  browserTelemetry: { sampleRate: number } | null;
};

export type ApplicationConfigCapability = ReturnType<typeof createApplicationConfigCapability>;

export type ReadOnlyConfigNotice = { message: string; docsUrl?: string };

function readOnlyConfigNotice(text = ""): ReadOnlyConfigNotice {
  const message = text.trim();
  const docsUrl = /(?:^|\s)(https?:\/\/\S+)$/iu.exec(message)?.[1];
  return docsUrl && isHttpUrl(docsUrl)
    ? { message: message.slice(0, -docsUrl.length).trimEnd(), docsUrl }
    : { message };
}

const LINK_FAVICON_SLOTS_STORAGE_PREFIX = "openclaw.control.link-favicons.v1:";

function readStoredLinkFaviconSlots(resourceBasePath: string): boolean | null {
  try {
    const raw = getSafeLocalStorage()?.getItem(
      `${LINK_FAVICON_SLOTS_STORAGE_PREFIX}${normalizeRouteBasePath(resourceBasePath)}`,
    );
    return raw === "1" ? true : raw === "0" ? false : null;
  } catch {
    return null;
  }
}

function writeStoredLinkFaviconSlots(resourceBasePath: string, enabled: boolean): void {
  try {
    getSafeLocalStorage()?.setItem(
      `${LINK_FAVICON_SLOTS_STORAGE_PREFIX}${normalizeRouteBasePath(resourceBasePath)}`,
      enabled ? "1" : "0",
    );
  } catch {
    // ignore storage quota/privacy errors
  }
}

function readDocumentTerminalEnabled(): boolean | null {
  if (typeof document === "undefined") {
    return null;
  }
  const value = document.documentElement.getAttribute(CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE);
  return value === "true" ? true : value === "false" ? false : null;
}

const DEFAULT_APPLICATION_CONFIG: ApplicationConfig = {
  assistantIdentity: normalizeAssistantIdentity(),
  serverVersion: null,
  serverBuildId: null,
  devGitBranch: null,
  environment: null,
  embedSandboxMode: "strict",
  allowExternalEmbedUrls: false,
  automaticallyFetchFavicons: false,
  linkFaviconSlots: false,
  communityInvite: false,
  chatBubblesEnabled: false,
  audioRecordingsEnabled: false,
  openclawIdEnabled: false,
  composerPredictionsEnabled: false,
  newSessionModelDefaults: null,
  terminalEnabled: readDocumentTerminalEnabled() ?? false,
  uploadsEnabled: true,
  cliAgentsEnabled: false,
  pluginAssetsRequireAuth: true,
  pluginFrameGrants: [],
  pluginControlUiModules: [],
  browserTelemetry: null,
};

function loadControlUiPresentation(
  environment: ControlUiEnvironment | null,
  seamColor: string | undefined,
  isCurrent: () => boolean,
) {
  const seamChanged = applyControlUiOperatorSeamColor(seamColor);
  if (
    seamChanged ||
    environment ||
    document.documentElement.hasAttribute(CONTROL_UI_ENVIRONMENT_ATTRIBUTE)
  ) {
    void import("./control-ui-environment-presentation.runtime.ts").then(
      ({ applyControlUiPresentation }) => {
        if (isCurrent()) {
          applyControlUiPresentation({ environment, seamColor });
        }
      },
    );
  }
}

function normalizeApplicationConfig(parsed: ControlUiBootstrapConfig): ApplicationConfig {
  return {
    preferences: parsed.preferences,
    assistantIdentity: normalizeAssistantIdentity({
      agentId: parsed.assistantAgentId,
      name: parsed.assistantName,
      avatar: parsed.assistantAvatar,
      avatarStatus: parsed.assistantAvatarStatus,
      avatarReason: parsed.assistantAvatarReason,
    }),
    serverVersion: parsed.serverVersion ?? null,
    serverBuildId: parsed.serverBuildId ?? null,
    devGitBranch: parsed.devGitBranch?.trim() || null,
    environment: parsed.environment ?? null,
    readOnlyConfig:
      parsed.configReadOnly === true
        ? readOnlyConfigNotice(parsed.configReadOnlyNotice)
        : undefined,
    embedSandboxMode: parsed.embedSandbox ?? "scripts",
    allowExternalEmbedUrls: Boolean(parsed.allowExternalEmbedUrls),
    automaticallyFetchFavicons: Boolean(parsed.automaticallyFetchFavicons),
    linkFaviconSlots: Boolean(parsed.automaticallyFetchFavicons),
    communityInvite: parsed.communityInvite === true,
    chatBubblesEnabled: parsed.chatBubblesEnabled === true,
    audioRecordingsEnabled: parsed.audioRecordingsEnabled === true,
    openclawIdEnabled: parsed.openclawIdEnabled === true,
    composerPredictionsEnabled: parsed.composerPredictionsEnabled === true,
    newSessionModelDefaults: parsed.newSessionModelDefaults ?? "last-used",
    terminalEnabled: Boolean(parsed.terminalEnabled),
    uploadsEnabled: parsed.uploadsEnabled !== false,
    cliAgentsEnabled: Boolean(parsed.cliAgentsEnabled),
    pluginAssetsRequireAuth: parsed.pluginAssetsRequireAuth !== false,
    pluginControlUiModules: parsed.pluginControlUiModules ?? [],
    browserTelemetry: parsed.browserTelemetry ?? null,
    pluginFrameGrants: (parsed.pluginFrameGrants ?? [])
      .filter(
        (grant): grant is ControlUiPluginFrameGrantAck =>
          typeof grant?.pluginId === "string" &&
          typeof grant.path === "string" &&
          (grant.match === "exact" || grant.match === "prefix"),
      )
      .map((grant) => ({
        pluginId: grant.pluginId,
        path: uiDevGatewayResourceUrl(grant.path),
        match: grant.match,
      })),
  };
}

async function loadApplicationConfig(params: {
  url: string;
  authCandidates: readonly string[];
  signal?: AbortSignal;
}): Promise<{ config: ApplicationConfig; seamColor?: string } | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return null;
  }

  try {
    let res: Response | null = null;
    for (const candidate of params.authCandidates.length ? params.authCandidates : [""]) {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (candidate) {
        headers.Authorization = `Bearer ${candidate}`;
      }
      res = await fetchControlUiResource(params.url, {
        method: "GET",
        headers,
        credentials: "same-origin",
        signal: params.signal,
      });
      if (res.ok) {
        break;
      }
      if (res.status !== 401 && res.status !== 403) {
        return null;
      }
    }
    if (!res?.ok) {
      return null;
    }
    const parsed = (await res.json()) as ControlUiBootstrapConfig;
    return { config: normalizeApplicationConfig(parsed), seamColor: parsed.seamColor };
  } catch {
    return null;
  }
}

export function createApplicationConfigCapability(params: {
  resourceBasePath: string;
  getAuth?: () => ControlUiAuthSource;
}) {
  let current = DEFAULT_APPLICATION_CONFIG;
  let authVersion = 0;
  let refreshVersion = 0;
  let publishedVersion = 0;
  let preferenceAuthCandidates: string[] = [];
  const environmentAttribute = document.documentElement.getAttribute(
    CONTROL_UI_ENVIRONMENT_ATTRIBUTE,
  );
  if (environmentAttribute) {
    current = {
      ...current,
      environment: JSON.parse(environmentAttribute),
    };
  }
  const url = `${normalizeRouteBasePath(params.resourceBasePath)}${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`;
  const sameOrigin = new URL(url, window.location.origin).origin === window.location.origin;
  const resolveAuth = () =>
    sameOrigin ? resolveControlUiAuthCandidates(params.getAuth?.() ?? {}) : [];
  const storedLinkFaviconSlots = sameOrigin
    ? readStoredLinkFaviconSlots(params.resourceBasePath)
    : null;
  if (storedLinkFaviconSlots !== null) {
    current = { ...current, linkFaviconSlots: storedLinkFaviconSlots };
  }
  const embedded = sameOrigin
    ? document.documentElement.getAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE)
    : null;
  let loadedAt = Number.NEGATIVE_INFINITY;
  let seamColor: string | undefined;
  if (embedded) {
    const parsed: ControlUiBootstrapConfig = JSON.parse(embedded);
    if (
      normalizeRouteBasePath(parsed.basePath) === normalizeRouteBasePath(params.resourceBasePath)
    ) {
      current = normalizeApplicationConfig(parsed);
      writeStoredLinkFaviconSlots(params.resourceBasePath, current.automaticallyFetchFavicons);
      loadedAt = Date.now();
      seamColor = parsed.seamColor;
    }
  }
  loadControlUiPresentation(current.environment, seamColor, () => publishedVersion === 0);
  let authCandidates: string[] = [];
  let pending: { signal?: AbortSignal; promise: Promise<ApplicationConfig | null> } | undefined;
  const listeners = new Set<(config: ApplicationConfig) => void>();

  return {
    get current() {
      return current;
    },
    get preferences() {
      const auth = params.getAuth?.() ?? {};
      const candidates = resolveControlUiAuthCandidates({
        settings: auth.settings,
        password: auth.password,
      });
      return sameOrigin &&
        candidates.length === preferenceAuthCandidates.length &&
        candidates.every((candidate, index) => candidate === preferenceAuthCandidates[index])
        ? current.preferences
        : undefined;
    },
    async refresh(options?: { ifNeeded?: boolean; signal?: AbortSignal }) {
      const candidates = resolveAuth();
      if (
        candidates.length !== authCandidates.length ||
        candidates.some((candidate, index) => candidate !== authCandidates[index])
      ) {
        authCandidates = candidates;
        authVersion++;
        loadedAt = Number.NEGATIVE_INFINITY;
        pending = undefined;
      }
      if (pending && pending.signal === options?.signal) {
        return pending.promise;
      }
      if (options?.ifNeeded && Date.now() - loadedAt < CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS / 2) {
        return current;
      }
      const version = ++refreshVersion;
      const authority = authVersion;
      const signal = options?.signal;
      const isCurrent = () => {
        const liveCandidates = resolveAuth();
        return (
          authority === authVersion &&
          !signal?.aborted &&
          candidates.length === liveCandidates.length &&
          candidates.every((candidate, index) => candidate === liveCandidates[index])
        );
      };
      const promise = loadApplicationConfig({
        url,
        authCandidates: candidates,
        signal,
      }).then((loaded) => {
        if (!loaded || !isCurrent()) {
          return null;
        }
        const next = loaded.config;
        if (version < publishedVersion) {
          return next;
        }
        publishedVersion = version;
        loadControlUiPresentation(
          next.environment,
          loaded.seamColor,
          () => isCurrent() && version === publishedVersion,
        );
        const documentTerminalEnabled = readDocumentTerminalEnabled();
        if (documentTerminalEnabled !== null && next.terminalEnabled !== documentTerminalEnabled) {
          if (canReloadControlUiDocument()) {
            window.location.reload();
          }
          return next;
        }
        current = next;
        if (sameOrigin) {
          writeStoredLinkFaviconSlots(params.resourceBasePath, current.automaticallyFetchFavicons);
        }
        const auth = params.getAuth?.() ?? {};
        preferenceAuthCandidates = resolveControlUiAuthCandidates({
          settings: auth.settings,
          password: auth.password,
        });
        loadedAt = Date.now();
        for (const listener of listeners) {
          listener(current);
        }
        return next;
      });
      pending = { promise, signal };
      try {
        return await promise;
      } finally {
        if (pending?.promise === promise) {
          pending = undefined;
        }
      }
    },
    subscribe: (listener: (config: ApplicationConfig) => void) =>
      registerListener(listeners, listener),
  };
}
