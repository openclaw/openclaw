import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
import {
  buildControlUiSessionPath,
  parseAgentSessionKeyParts,
} from "@openclaw/session-url-contract";
import {
  CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS,
  CONTROL_UI_PLUGIN_AUTH_PROBE_MESSAGE,
  CONTROL_UI_PLUGIN_AUTH_PROBE_ORIGIN_QUERY,
  CONTROL_UI_PLUGIN_AUTH_PROBE_QUERY,
  resolveControlUiPluginTabPathname,
} from "../../../../src/gateway/control-ui-plugin-frame-contract.js";
import type { GatewayBrowserClient, GatewayControlUiPluginTab } from "../../api/gateway.ts";
import { pluginTabKey } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { uiDevGatewayResourceUrl } from "../../dev-gateway.ts";
import { resolveEmbedSandbox } from "../../lib/chat/canvas-embed-policy.ts";
import { isLoaderUncarriedFrame } from "../../lib/chat/loader-frame.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { openPreferredApplicationSession } from "../../lib/sessions/route-navigation.ts";
import { postWidgetTheme, registerWidgetThemeFrame } from "../../lib/widget-theme.ts";

/**
 * One-way navigation request from an advertised, authenticated same-origin plugin
 * tab iframe to its parent. Post only these fields with window.parent.postMessage;
 * the host checks the mounted frame and current connection before navigating.
 * sessionKey is a routable session key of at most 512 UTF-16 code units,
 * without surrounding whitespace or control characters; agentId, when present,
 * is a canonical agent-id input matching any owner in sessionKey. No URLs,
 * credentials, session contents, or response channel are accepted or returned.
 * Navigation uses normal session selection and Gateway authorization; it grants
 * no session access.
 */
type ControlUiPluginSessionOpenMessage = {
  type: "openclaw-plugin-session-open";
  sessionKey: string;
  agentId?: string;
};

function isPluginSessionOpenMessage(value: unknown): value is ControlUiPluginSessionOpenMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return (
    "type" in value &&
    value.type === "openclaw-plugin-session-open" &&
    "sessionKey" in value &&
    typeof value.sessionKey === "string" &&
    value.sessionKey.length > 0 &&
    value.sessionKey.length <= 512 &&
    value.sessionKey.trim() === value.sessionKey &&
    !/[\p{Cc}\p{Cs}]/u.test(value.sessionKey) &&
    !/^(?:[a-z][a-z\d+.-]*:)?\/\//iu.test(value.sessionKey) &&
    (!("agentId" in value) ||
      (typeof value.agentId === "string" &&
        value.agentId.trim() === value.agentId &&
        isValidAgentId(value.agentId))) &&
    Object.keys(value).every((key) => key === "type" || key === "sessionKey" || key === "agentId")
  );
}

const EXTERNAL_AUTH_REFRESH_TIMEOUT_MS = 10_000;
const EXTERNAL_AUTH_PROBE_TIMEOUT_MS = 5_000;

export type PluginPageProps = {
  pluginId?: string;
  tabId?: string;
  params?: Readonly<Record<string, string>>;
};

// Auth grants and retired frame epochs must change synchronously at the effect boundary.
// Solid observes the owner; its deferred signal writes never own these facts.
export class PluginPageOwner {
  private disposed = false;
  externalAuthReadyKey: string | null = null;
  externalAuthUnavailableKey: string | null = null;
  pluginFrameGeneration: object = {};

  private readonly stopListeners: (() => void)[];
  private actionLifetime = Promise.withResolvers<void>();

  constructor(
    readonly props: PluginPageProps,
    readonly context: ApplicationContext,
    private readonly host: HTMLElement,
    private readonly notify: () => void,
  ) {
    let location = context.router.getState().location;
    this.stopListeners = [
      listen(document, "visibilitychange", this.handleVisibilityChange),
      listen(window, "message", this.handlePluginSessionOpen),
      context.router.subscribe((state) => {
        if (state.location !== location) {
          location = state.location;
          this.retireActions();
        }
      }),
    ];
  }

  get actionRetired() {
    return this.actionLifetime.promise;
  }

  private retireActions() {
    this.actionLifetime.resolve();
    this.actionLifetime = Promise.withResolvers<void>();
  }

  bundledViewHost: object = {};
  private gatewaySource?: ApplicationContext["gateway"];
  private gatewayClient: GatewayBrowserClient | null = null;
  private gatewayConnected = false;
  private gatewayHello: ApplicationContext["gateway"]["snapshot"]["hello"] = null;
  private gatewayConnectionRevision = 0;
  private externalAuthTargetKey: string | null = null;
  private externalAuthRefreshAbortController: AbortController | null = null;
  private externalAuthRefreshWatchdog: ReturnType<typeof setTimeout> | null = null;
  private externalAuthProbeAbortController: AbortController | null = null;
  private externalAuthRestartKey: string | null = null;
  private externalAuthRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private externalAuthExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private externalAuthRefreshedAt = 0;
  private pluginThemeFrame: HTMLIFrameElement | null = null;
  private releasePluginTheme: (() => void) | null = null;
  private readonly handleVisibilityChange = () => {
    if (document.visibilityState !== "visible" || !this.externalAuthTargetKey) {
      return;
    }
    if (Date.now() - this.externalAuthRefreshedAt >= CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS) {
      // A suspended browser may miss renewal timers. Remove an expired frame
      // until the parent refreshes its route-bound cookie on resume.
      this.externalAuthReadyKey = null;
      this.externalAuthRefreshedAt = 0;
      this.pluginFrameGeneration = {};
      this.requestExternalTabAuthRestart(this.externalAuthTargetKey);
      this.notify();
      return;
    }
    this.refreshExternalTabAuth(this.externalAuthTargetKey);
  };

  dispose() {
    this.retireActions();
    this.disposed = true;
    this.stopListeners.forEach((stop) => stop());
    this.syncPluginThemeFrame(null);
    this.clearExternalTabAuth();
  }

  tabKey(): string {
    return pluginTabKey({ pluginId: this.props.pluginId ?? "", id: this.props.tabId ?? "" });
  }

  hasBundledView(info = this.tabInfo()): boolean {
    // Tab ids are only unique within their plugin.
    return info?.pluginId === "logbook" && info.id === "logbook";
  }

  readonly update = () => {
    this.updateGatewaySource(this.context.gateway);
    if (this.disposed) {
      return;
    }
    const info = this.tabInfo();
    const bundled = this.hasBundledView(info);
    if (!bundled) {
      this.retireActions();
    }
    this.syncExternalTabAuth(info, bundled);
    this.notify();
  };

  syncPluginThemeFrame(frame: HTMLIFrameElement | null) {
    if (frame === this.pluginThemeFrame) {
      return;
    }
    this.releasePluginTheme?.();
    this.pluginThemeFrame = frame;
    this.releasePluginTheme = frame ? registerWidgetThemeFrame(frame, "*") : null;
  }

  readonly handlePluginThemeLoad = (event: Event) => {
    const frame = event.currentTarget;
    if (!(frame instanceof HTMLIFrameElement) || frame !== this.pluginThemeFrame) {
      return;
    }
    postWidgetTheme(frame);
  };

  /** The mounting owner certifies its connection epoch; this boundary validates the frame and message. */
  private readonly handlePluginSessionOpen = (event: MessageEvent<unknown>) => {
    const context = this.context;
    const descriptor = this.tabInfo();
    if (
      this.disposed ||
      !context ||
      this.gatewaySource !== context.gateway ||
      this.gatewayClient !== context.gateway.snapshot.client ||
      this.gatewayHello !== context.gateway.snapshot.hello ||
      this.gatewayConnectionRevision !== context.gateway.connectionRevision ||
      this.externalAuthTargetKey !== this.externalTabAuthKey(descriptor, false)
    ) {
      return;
    }
    const frame = this.pluginThemeFrame;
    const authenticated =
      this.externalAuthReadyKey !== null &&
      this.externalAuthReadyKey === this.externalAuthTargetKey;
    const authenticatedAt = this.externalAuthRefreshedAt;
    if (
      !frame?.isConnected ||
      !this.host.contains(frame) ||
      event.source !== frame.contentWindow ||
      (event.origin !== "null" && event.origin !== window.location.origin) ||
      event.ports.length !== 0 ||
      !isPluginSessionOpenMessage(event.data) ||
      !descriptor?.path ||
      descriptor.requiresGatewayAuth !== true ||
      !resolveControlUiPluginTabPathname(descriptor.path) ||
      frame.getAttribute("src") !== descriptor.path ||
      context.gateway.snapshot.phase !== "connected" ||
      !context.gateway.snapshot.client ||
      !context.gateway.snapshot.hello?.auth ||
      !hasOperatorReadAccess(context.gateway.snapshot.hello.auth) ||
      !authenticated ||
      Date.now() - authenticatedAt >= CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS
    ) {
      return;
    }
    // Only session metadata crosses this boundary. Destination Gateway reads still own access.
    const { sessionKey, agentId } = event.data;
    const sessionAgentId = parseAgentSessionKeyParts(sessionKey)?.agentId;
    if (
      (sessionAgentId &&
        (!isValidAgentId(sessionAgentId) ||
          (agentId && sessionAgentId.toLowerCase() !== agentId.toLowerCase()))) ||
      !buildControlUiSessionPath({
        namespace: "chat",
        sessionKey,
        fallbackAgentId: agentId ?? "main",
        exactKey: true,
      })
    ) {
      return;
    }
    openPreferredApplicationSession(context, sessionKey, agentId);
  };

  loaderUncarriedFrame(info: GatewayControlUiPluginTab | undefined): boolean {
    return isLoaderUncarriedFrame(
      info?.path,
      resolveEmbedSandbox(this.context.config.current.embedSandboxMode),
    );
  }

  externalTabAuthKey(
    info: GatewayControlUiPluginTab | undefined,
    hasBundledDescriptor: boolean,
  ): string | null {
    // Secure cross-site cookies work on HTTPS and browser-trusted loopback.
    // Insecure LAN HTTP must not fall back to an ambient bearer substitute.
    return info?.path &&
      info.requiresGatewayAuth === true &&
      !hasBundledDescriptor &&
      !this.loaderUncarriedFrame(info) &&
      window.isSecureContext
      ? `${this.tabKey()}\n${info.path}`
      : null;
  }

  private probeExternalTabAuth(path: string, signal: AbortSignal): Promise<boolean> {
    const url = new URL(path, window.location.href);
    if (url.origin !== window.location.origin) {
      return Promise.resolve(false);
    }
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    const nonce = Array.from(random, (value) => value.toString(16).padStart(2, "0")).join("");
    url.searchParams.set(CONTROL_UI_PLUGIN_AUTH_PROBE_QUERY, nonce);
    url.searchParams.set(CONTROL_UI_PLUGIN_AUTH_PROBE_ORIGIN_QUERY, window.location.origin);

    return new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.setAttribute("aria-hidden", "true");
      frame.setAttribute("sandbox", "allow-scripts");
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: boolean) => {
        if (timeout) {
          clearTimeout(timeout);
        }
        stopMessage();
        stopAbort();
        frame.remove();
        resolve(result);
      };
      const handleMessage = (event: MessageEvent) => {
        if (
          event.source === frame.contentWindow &&
          event.data?.type === CONTROL_UI_PLUGIN_AUTH_PROBE_MESSAGE &&
          event.data?.nonce === nonce
        ) {
          finish(true);
        }
      };
      const handleAbort = () => finish(false);
      const stopMessage = listen(window, "message", handleMessage);
      const stopAbort = listen(signal, "abort", handleAbort, { once: true });
      timeout = setTimeout(() => finish(false), EXTERNAL_AUTH_PROBE_TIMEOUT_MS);
      frame.src = url.toString();
      document.body.append(frame);
    });
  }

  private syncExternalTabAuth(
    info: GatewayControlUiPluginTab | undefined,
    hasBundledDescriptor: boolean,
  ) {
    const targetKey = this.externalTabAuthKey(info, hasBundledDescriptor);
    if (this.externalAuthTargetKey !== targetKey) {
      this.clearExternalTabAuth();
      this.externalAuthTargetKey = targetKey;
    }
    if (
      targetKey &&
      this.externalAuthReadyKey !== targetKey &&
      this.externalAuthUnavailableKey !== targetKey
    ) {
      this.refreshExternalTabAuth(targetKey);
    }
  }

  private refreshExternalTabAuth(targetKey: string) {
    const context = this.context;
    if (
      !context ||
      context.gateway.snapshot.phase !== "connected" ||
      this.externalAuthTargetKey !== targetKey ||
      this.externalAuthRefreshAbortController ||
      this.externalAuthProbeAbortController
    ) {
      return;
    }
    const refreshStartedAt = Date.now();
    const abortController = new AbortController();
    this.externalAuthUnavailableKey = null;
    this.notify();
    this.externalAuthRefreshAbortController = abortController;
    this.externalAuthRefreshWatchdog = setTimeout(() => {
      if (this.externalAuthRefreshAbortController === abortController) {
        this.requestExternalTabAuthRestart(targetKey);
      }
    }, EXTERNAL_AUTH_REFRESH_TIMEOUT_MS);
    const finish = () => {
      if (
        this.externalAuthRefreshAbortController !== abortController ||
        this.externalAuthTargetKey !== targetKey
      ) {
        return false;
      }
      if (this.finishExternalTabAuthRefreshAttempt(targetKey)) {
        this.refreshExternalTabAuth(targetKey);
        return false;
      }
      return true;
    };
    void context.config
      .refresh({ signal: abortController.signal })
      .then((refreshed) => {
        if (!finish()) {
          return;
        }
        const info = this.tabInfo();
        const path = info?.path;
        const granted =
          refreshed !== null &&
          info !== undefined &&
          path !== undefined &&
          refreshed.pluginFrameGrants.some((grant) => {
            if (!info.path || grant.pluginId !== info.pluginId) {
              return false;
            }
            const tabPath = resolveControlUiPluginTabPathname(info.path);
            if (!tabPath) {
              return false;
            }
            return (
              tabPath === grant.path ||
              (grant.match !== "exact" &&
                tabPath.startsWith(grant.path) &&
                (grant.path.endsWith("/") || tabPath.at(grant.path.length) === "/"))
            );
          });
        if (granted) {
          this.startExternalTabAuthProbe(targetKey, path, refreshStartedAt);
        } else if (refreshed) {
          this.externalAuthReadyKey = null;
          this.externalAuthUnavailableKey = targetKey;
          this.externalAuthRefreshedAt = 0;
          this.notify();
        } else {
          this.scheduleExternalTabAuthRefresh(targetKey, false);
        }
      })
      .catch(() => {
        if (finish()) {
          this.scheduleExternalTabAuthRefresh(targetKey, false);
        }
      });
  }

  private startExternalTabAuthProbe(targetKey: string, path: string, refreshedAt: number) {
    this.cancelExternalTabAuthProbe();
    const abortController = new AbortController();
    this.externalAuthProbeAbortController = abortController;
    let probeResult: Promise<boolean>;
    try {
      probeResult = this.probeExternalTabAuth(path, abortController.signal);
    } catch {
      probeResult = Promise.resolve(false);
    }
    void probeResult
      .catch(() => false)
      .then((available) => {
        if (
          this.externalAuthProbeAbortController !== abortController ||
          this.externalAuthTargetKey !== targetKey
        ) {
          return;
        }
        this.externalAuthProbeAbortController = null;
        if (available) {
          this.externalAuthReadyKey = targetKey;
          this.externalAuthRefreshedAt = refreshedAt;
          this.scheduleExternalTabAuthExpiry(targetKey, refreshedAt);
          this.scheduleExternalTabAuthRefresh(targetKey, true);
          this.notify();
          return;
        }
        this.externalAuthReadyKey = null;
        this.externalAuthUnavailableKey = targetKey;
        this.externalAuthRefreshedAt = 0;
        this.clearExternalTabAuthTimers();
        this.notify();
      });
  }

  private cancelExternalTabAuthProbe() {
    const abortController = this.externalAuthProbeAbortController;
    this.externalAuthProbeAbortController = null;
    abortController?.abort();
  }

  private finishExternalTabAuthRefreshAttempt(targetKey: string): boolean {
    const shouldRestart = this.externalAuthRestartKey === targetKey;
    if (this.externalAuthRefreshWatchdog) {
      clearTimeout(this.externalAuthRefreshWatchdog);
    }
    this.externalAuthRefreshWatchdog = null;
    this.externalAuthRefreshAbortController = null;
    this.externalAuthRestartKey = null;
    return shouldRestart;
  }

  private requestExternalTabAuthRestart(targetKey: string) {
    if (this.externalAuthTargetKey !== targetKey) {
      return;
    }
    if (this.externalAuthRefreshAbortController) {
      // Wait for abort settlement before starting the replacement request so a
      // stale response cannot overwrite its newer route cookie.
      this.externalAuthRestartKey = targetKey;
      this.externalAuthRefreshAbortController?.abort();
      return;
    }
    this.cancelExternalTabAuthProbe();
    this.refreshExternalTabAuth(targetKey);
  }

  private scheduleExternalTabAuthExpiry(targetKey: string, refreshedAt: number) {
    if (this.externalAuthExpiryTimer) {
      clearTimeout(this.externalAuthExpiryTimer);
    }
    const delay = Math.max(0, refreshedAt + CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS - Date.now());
    this.externalAuthExpiryTimer = setTimeout(() => {
      this.externalAuthExpiryTimer = null;
      if (this.externalAuthTargetKey !== targetKey || this.externalAuthReadyKey !== targetKey) {
        return;
      }
      // Cookie expiry is independent of renewal completion. Unmount the frame,
      // abandon any hung refresh, and obtain a fresh grant before remounting.
      this.externalAuthReadyKey = null;
      this.externalAuthRefreshedAt = 0;
      this.pluginFrameGeneration = {};
      this.clearExternalTabAuthTimers();
      this.requestExternalTabAuthRestart(targetKey);
      this.notify();
    }, delay);
  }

  private scheduleExternalTabAuthRefresh(targetKey: string, refreshed: boolean) {
    if (this.externalAuthRefreshTimer) {
      clearTimeout(this.externalAuthRefreshTimer);
    }
    const delay = refreshed ? CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS / 2 : 5_000;
    this.externalAuthRefreshTimer = setTimeout(() => {
      this.externalAuthRefreshTimer = null;
      this.refreshExternalTabAuth(targetKey);
    }, delay);
  }

  private clearExternalTabAuthTimers() {
    clearTimeout(this.externalAuthRefreshTimer ?? undefined);
    clearTimeout(this.externalAuthExpiryTimer ?? undefined);
    this.externalAuthRefreshTimer = null;
    this.externalAuthExpiryTimer = null;
  }

  private clearExternalTabAuth() {
    this.pluginFrameGeneration = {};
    this.clearExternalTabAuthTimers();
    if (this.externalAuthRefreshWatchdog) {
      clearTimeout(this.externalAuthRefreshWatchdog);
    }
    this.externalAuthRefreshAbortController?.abort();
    this.cancelExternalTabAuthProbe();
    this.externalAuthRefreshWatchdog = null;
    this.externalAuthRefreshAbortController = null;
    this.externalAuthRestartKey = null;
    this.externalAuthTargetKey = null;
    this.externalAuthReadyKey = null;
    this.externalAuthUnavailableKey = null;
    this.externalAuthRefreshedAt = 0;
  }

  private resetExternalTabAuthForGatewayChange(targetKey: string, connected: boolean) {
    this.pluginFrameGeneration = {};
    this.clearExternalTabAuthTimers();
    this.externalAuthReadyKey = null;
    this.externalAuthUnavailableKey = null;
    this.externalAuthRefreshedAt = 0;
    this.externalAuthTargetKey = targetKey;
    this.cancelExternalTabAuthProbe();
    if (this.externalAuthRefreshAbortController) {
      this.externalAuthRestartKey = connected ? targetKey : null;
      this.externalAuthRefreshAbortController?.abort();
    } else if (connected) {
      this.refreshExternalTabAuth(targetKey);
    }
  }

  private updateGatewaySource(gateway: ApplicationContext["gateway"]) {
    const { client, hello } = gateway.snapshot;
    const connected = gateway.snapshot.phase === "connected";
    if (
      this.gatewaySource === gateway &&
      this.gatewayClient === client &&
      this.gatewayHello === hello &&
      this.gatewayConnectionRevision === gateway.connectionRevision &&
      this.gatewayConnected === connected
    ) {
      return;
    }
    const externalAuthTargetKey = this.externalAuthTargetKey;
    this.retireActions();
    // A new key retires the bundled view's owner and all of its pending work.
    this.bundledViewHost = {};
    this.gatewaySource = gateway;
    this.gatewayClient = client;
    this.gatewayHello = hello;
    this.gatewayConnectionRevision = gateway.connectionRevision;
    this.gatewayConnected = connected;
    if (externalAuthTargetKey) {
      this.resetExternalTabAuthForGatewayChange(externalAuthTargetKey, connected);
    }
  }

  tabInfo(): GatewayControlUiPluginTab | undefined {
    const tabs = this.context?.gateway.snapshot.hello?.controlUiTabs ?? [];
    const tab = tabs.find(
      (entry) =>
        entry.pluginId === (this.props.pluginId ?? "") && entry.id === (this.props.tabId ?? ""),
    );
    const path = tab?.path && uiDevGatewayResourceUrl(tab.path);
    return tab && path && path !== tab.path ? { ...tab, path } : tab;
  }
}
