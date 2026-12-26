import { buildControlUiSessionPath } from "@openclaw/session-url-contract";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatUserCliCommand } from "../daemon/durable-service-entrypoint.js";
import { callGateway } from "../gateway/call.js";
import { buildControlUiSessionEntryUrl } from "../gateway/control-ui-session-entry-path.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import { READ_SCOPE } from "../gateway/operator-scopes.js";
import { openUrlPrivately } from "../infra/browser-handoff.js";
import { resolveControlUiBrowser } from "../infra/control-ui-browser.js";
import type { SystemPresence } from "../infra/system-presence.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { sleep } from "../utils.js";
import { t } from "../wizard/i18n/index.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import {
  hasVerifiedControlUiLoopbackAlias,
  issueControlUiBrowserHandoff,
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
  type ControlUiHandoffTarget,
} from "./control-ui-handoff.js";
import {
  detectBrowserOpenSupport,
  formatControlUiSshHint,
  resolveAdvertisedControlUiLinks,
} from "./onboard-helpers.js";

const GUI_HANDOFF_TIMEOUT_MS = 60_000;
const HEADLESS_HANDOFF_TIMEOUT_MS = 300_000;
const HANDOFF_POLL_INTERVAL_MS = 1_000;
const HANDOFF_PROBE_TIMEOUT_MS = 5_000;

type BrowserHatchTarget = {
  config: OpenClawConfig;
  links: ControlUiHandoffTarget["links"];
  documentUrl: string;
  sshHint?: string;
  port: number;
  loopbackAliasHost?: string;
  tlsConfig?: ControlUiHandoffTarget["tlsConfig"];
  token?: string;
  password?: string;
};

function isConnectedControlUi(entry: SystemPresence): boolean {
  return (
    entry.host === GATEWAY_CLIENT_IDS.CONTROL_UI &&
    entry.mode === GATEWAY_CLIENT_MODES.WEBCHAT &&
    entry.reason !== "disconnect"
  );
}

async function probeDashboardPresence(
  target: BrowserHatchTarget,
  timeoutMs: number,
): Promise<string[] | null> {
  try {
    const presence = await callGateway<SystemPresence[]>({
      config: target.config,
      method: "system-presence",
      scopes: [READ_SCOPE],
      timeoutMs,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      mode: GATEWAY_CLIENT_MODES.CLI,
      ...(target.token ? { token: target.token } : {}),
      ...(target.password ? { password: target.password } : {}),
      expectFinal: false,
      ignoreEnvUrlOverride: true,
    });
    return (presence ?? [])
      .filter(isConnectedControlUi)
      .map((entry) => [entry.deviceId, entry.instanceId, entry.host, entry.mode].join("\0"));
  } catch {
    return null;
  }
}

export async function resolveOnboardingDashboardTarget(
  dashboardUrl: string,
  config: OpenClawConfig,
  agentId?: string,
  sessionKey?: string,
): Promise<{ url: URL; setupOnly: boolean }> {
  const url = new URL(dashboardUrl);
  const [{ resolveConfiguredSetupModelForAgent }, { resolveSystemAgentOnboardingTarget }] =
    await Promise.all([import("../agents/utility-model.js"), import("./onboard-agent-target.js")]);
  const setupOnly =
    resolveConfiguredSetupModelForAgent({
      cfg: config,
      agentId: agentId ?? resolveSystemAgentOnboardingTarget(config).agentId,
    })?.modelTarget === "utility";
  if (setupOnly) {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/custodian`;
    url.searchParams.set("onboarding", "1");
  } else if (sessionKey) {
    const basePath = url.pathname.replace(/\/$/, "");
    const path = buildControlUiSessionPath({
      namespace: "chat",
      sessionKey,
      basePath,
      exactKey: true,
    });
    if (path) {
      url.searchParams.set("__openclawComposerFocus", "1");
      const entryUrl = new URL(
        buildControlUiSessionEntryUrl(`${path}${url.search}`, basePath),
        url,
      );
      entryUrl.hash = url.hash;
      return { url: entryUrl, setupOnly };
    }
  } else if (agentId) {
    url.searchParams.set("session", `agent:${agentId}:main`);
  }
  return { url, setupOnly };
}

export async function runBrowserHatchHandoff(params: {
  config: OpenClawConfig;
  prompter: WizardPrompter;
  suppressTokenOutput?: boolean;
  agentId?: string;
  sessionKey?: string;
  // Set by callers that switch to the terminal UI when the dashboard does not connect.
  announceTerminalFallback?: boolean;
}): Promise<boolean> {
  const env = process.env;
  if (params.suppressTokenOutput === true || params.config.gateway?.controlUi?.enabled === false) {
    return false;
  }
  const browserSupport = await detectBrowserOpenSupport({ localFile: true });
  const browser = browserSupport.ok ? await resolveControlUiBrowser() : { canOpen: false };
  const canOpenBrowser = browserSupport.ok && browser.canOpen;
  let target: BrowserHatchTarget;
  try {
    const config = params.config;
    const shared = await resolveControlUiHandoffTarget({ config, env });
    const credentials = await resolveGatewayCredentialsWithSecretInputs({
      config,
      env,
      modeOverride: "local",
    });
    const authMode =
      !config.gateway?.auth?.mode && credentials.password ? "password" : shared.authMode;
    const token = authMode === "token" ? credentials.token : undefined;
    const setupAuthValue = authMode === "password" ? credentials.password : undefined;
    target = {
      config,
      links: shared.links,
      documentUrl: shared.documentUrl,
      port: shared.port,
      ...(shared.loopbackAliasHost ? { loopbackAliasHost: shared.loopbackAliasHost } : {}),
      ...(shared.tlsConfig ? { tlsConfig: shared.tlsConfig } : {}),
      ...(shared.bind === "loopback" || shared.tlsConfig?.enabled !== true
        ? {
            sshHint: formatControlUiSshHint({
              port: shared.port,
              ...(shared.basePath ? { basePath: shared.basePath } : {}),
              tlsEnabled: shared.tlsConfig?.enabled === true,
            }),
          }
        : {}),
      ...(token ? { token } : {}),
    };
    if (setupAuthValue) {
      target["password"] = setupAuthValue;
    }
  } catch {
    return false;
  }

  if (!(await hasVerifiedControlUiLoopbackAlias(target))) {
    return false;
  }

  let progress: ReturnType<WizardPrompter["progress"]> | undefined;
  try {
    const document = await waitForControlUiDocument({
      url: target.documentUrl,
      tlsConfig: target.tlsConfig,
      signal: getAsyncWorkSignal(),
      onPending: () => {
        progress = params.prompter.progress(t("wizard.guided.controlUiPreparing"));
      },
    });
    if (!document.ready) {
      return false;
    }
  } catch {
    return false;
  } finally {
    progress?.stop();
    getAsyncWorkSignal()?.throwIfAborted();
  }

  const baseline = await probeDashboardPresence(target, HANDOFF_PROBE_TIMEOUT_MS);
  if (!baseline) {
    return false;
  }

  let browserUrl: string;
  try {
    const browserHandoff = await issueControlUiBrowserHandoff(target.links);
    const { url } = await resolveOnboardingDashboardTarget(
      browserHandoff.browserUrl,
      params.config,
      params.agentId,
      params.sessionKey,
    );
    browserUrl = url.toString();
  } catch {
    return false;
  }

  let opened = false;
  if (browser.notice) {
    await params.prompter.note(browser.notice, t("wizard.guided.browserHandoffTitle"));
  }
  if (canOpenBrowser) {
    try {
      opened = browser.openOptions
        ? await openUrlPrivately(browserUrl, browser.openOptions)
        : await openUrlPrivately(browserUrl);
    } catch {
      opened = false;
    }
  }
  if (opened) {
    await params.prompter.note(
      t("wizard.guided.browserHandoffOpening"),
      t("wizard.guided.browserHandoffTitle"),
    );
  } else {
    const bind = target.config.gateway?.bind;
    const remoteBind = bind === "lan" || bind === "tailnet" || bind === "custom";
    const remoteSession = Boolean(
      env.SSH_CLIENT ||
      env.SSH_TTY ||
      env.SSH_CONNECTION ||
      env.REMOTE_CONTAINERS ||
      env.CODESPACES,
    );
    const directRemoteDisplay = remoteBind && target.tlsConfig?.enabled === true;
    // A Windows opener that did not deliver from WSL keeps the no-opener recovery.
    const noOpener = !canOpenBrowser || !(await detectBrowserOpenSupport()).ok;
    const tunnelHint =
      !directRemoteDisplay && (noOpener || remoteSession)
        ? (target.sshHint ??
          (remoteBind
            ? formatControlUiSshHint({
                port: target.port,
                ...(target.config.gateway?.controlUi?.basePath
                  ? { basePath: target.config.gateway.controlUi.basePath }
                  : {}),
                tlsEnabled: target.tlsConfig?.enabled === true,
              })
            : undefined))
        : undefined;
    const sshHint = tunnelHint ? `\n\n${tunnelHint}` : "";
    const visibleLinks = directRemoteDisplay
      ? await resolveAdvertisedControlUiLinks({
          bind,
          port: target.port,
          customBindHost: target.config.gateway?.customBindHost,
          basePath: target.config.gateway?.controlUi?.basePath,
          tlsEnabled: target.tlsConfig?.enabled === true,
        })
      : target.links;
    const issued = new URL(browserUrl);
    const visible = new URL(visibleLinks.httpUrl);
    const fragment = new URLSearchParams(issued.hash.slice(1));
    fragment.set("gatewayUrl", visibleLinks.wsUrl);
    visible.pathname = issued.pathname;
    visible.search = issued.search;
    visible.hash = fragment.toString();
    const visibleUrl = visible.toString();
    await params.prompter.note(
      `${t("wizard.guided.browserHandoffCopy", { url: visibleUrl })}${sshHint}`,
      t("wizard.guided.browserHandoffTitle"),
    );
  }

  const baselineClientKeys = new Set(baseline);
  const deadline = monotonicNow() + (opened ? GUI_HANDOFF_TIMEOUT_MS : HEADLESS_HANDOFF_TIMEOUT_MS);
  // Say why the terminal takes over instead of leaving the waiting note on screen.
  const stopWaiting = async () => {
    if (params.announceTerminalFallback === true) {
      await params.prompter.note(
        t("wizard.guided.browserHandoffTimedOut", {
          dashboardCommand: await formatUserCliCommand("dashboard"),
        }),
        t("wizard.guided.browserHandoffTitle"),
      );
    }
    return false;
  };
  while (true) {
    const beforeProbeMs = deadline - monotonicNow();
    if (beforeProbeMs <= 0) {
      return await stopWaiting();
    }
    const result = await probeDashboardPresence(
      target,
      Math.min(HANDOFF_PROBE_TIMEOUT_MS, beforeProbeMs),
    );
    if (!result) {
      return await stopWaiting();
    }
    if (result.some((key) => !baselineClientKeys.has(key))) {
      break;
    }
    const remainingMs = deadline - monotonicNow();
    if (remainingMs <= 0) {
      return await stopWaiting();
    }
    await sleep(Math.min(HANDOFF_POLL_INTERVAL_MS, remainingMs));
  }
  await params.prompter.note(
    t("wizard.guided.browserHandoffContinuing"),
    t("wizard.guided.browserHandoffTitle"),
  );
  return true;
}
