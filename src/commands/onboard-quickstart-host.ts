import { readConfigFileSnapshot, resolveGatewayPort } from "../config/config.js";
import { CONTAINER_SERVICE_DOCS_URL, detectServiceContainer } from "../daemon/container-host.js";
import {
  formatUserCliCommand,
  formatUserRecoveryCliCommand,
} from "../daemon/durable-service-entrypoint.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import type { RuntimeEnv } from "../runtime.js";
import { createQuickstartNotePrompter } from "../system-agent/setup-apply.js";
import { t } from "../wizard/i18n/index.js";
import { resolveGatewayStartupTiming } from "./gateway-startup-timing.js";
import {
  resolveOnboardingDashboardTarget,
  runBrowserHatchHandoff,
} from "./onboard-browser-handoff.js";
import { startOnboardingGatewayProcess } from "./onboard-gateway-process.js";
import { resolveLocalControlUiProbeLinks, waitForGatewayReachable } from "./onboard-helpers.js";
import { requestOnboardingWelcome } from "./onboard-welcome.js";

export async function runQuickstartForegroundGateway(params: {
  runtime: RuntimeEnv;
  suppressTokenOutput?: boolean;
  agentId?: string;
  firstRunChat?: boolean;
  onReady?: () => Promise<void>;
}): Promise<void> {
  return await withPluginCache(createPluginCache(), async () => {
    const { runtime } = params;
    const { config } = await readConfigFileSnapshot();
    const links = resolveLocalControlUiProbeLinks({
      bind: config.gateway?.bind,
      port: resolveGatewayPort(config),
      customBindHost: config.gateway?.customBindHost,
      basePath: config.gateway?.controlUi?.basePath,
      tlsEnabled: config.gateway?.tls?.enabled === true,
    });
    const credentials = await resolveGatewayCredentialsWithSecretInputs({
      config,
      modeOverride: "local",
    });
    const authMode = config.gateway?.auth?.mode ?? (credentials.password ? "password" : "token");
    const gateway = await startOnboardingGatewayProcess();
    const readiness = new AbortController();
    let failed = false;
    try {
      const stopped = gateway.wait.then(() => null);
      const probe = {
        url: links.wsUrl,
        token: authMode === "token" ? credentials.token : undefined,
        password:
          authMode === "password" || authMode === "trusted-proxy"
            ? credentials.password
            : undefined,
        ...resolveGatewayStartupTiming(),
        signal: readiness.signal,
      };
      const reachable = await Promise.race([stopped, waitForGatewayReachable(probe)]);
      if (!reachable) {
        return;
      }
      let sessionKey: string | null = null;
      if (reachable.ok) {
        await params.onReady?.();
        if (params.firstRunChat) {
          sessionKey = await requestOnboardingWelcome(config);
        }
        const handoff = await Promise.race([
          stopped,
          runBrowserHatchHandoff({
            config,
            ...(sessionKey ? { sessionKey } : {}),
            prompter: createQuickstartNotePrompter(runtime),
            suppressTokenOutput: params.suppressTokenOutput,
            ...(params.agentId ? { agentId: params.agentId } : {}),
          }).catch(() => false),
        ]);
        if (handoff === null) {
          return;
        }
        if (!handoff) {
          runtime.log(t("wizard.guided.quickstartBrowserUnavailable"));
        }
      } else {
        runtime.log(
          t("wizard.guided.quickstartGatewayPending", {
            statusCommand: await formatUserCliCommand("gateway status"),
          }),
        );
      }
      const { url: dashboardUrl, setupOnly } = await resolveOnboardingDashboardTarget(
        links.httpUrl,
        config,
        params.agentId,
        sessionKey ?? undefined,
      );
      runtime.log(t("wizard.guided.quickstartDashboard", { url: dashboardUrl.toString() }));
      runtime.log(t("wizard.guided.quickstartForeground"));
      runtime.log(
        t("wizard.guided.quickstartBackground", {
          command: await formatUserRecoveryCliCommand("gateway install"),
        }),
      );
      if (detectServiceContainer(process.env)) {
        runtime.log(
          t("wizard.finalize.containerInstallDaemonNote", { url: CONTAINER_SERVICE_DOCS_URL }),
        );
      }
      runtime.log(
        t("wizard.guided.quickstartReopen", {
          tuiCommand: await formatUserCliCommand(),
          dashboardCommand: await formatUserCliCommand("dashboard"),
        }),
      );
      if (setupOnly) {
        runtime.log(
          `Use ${await formatUserCliCommand("setup")} for the setup assistant. Choose a primary model with ${await formatUserCliCommand("onboard")} before regular agent chat.`,
        );
      }
      if (!reachable.ok && params.onReady) {
        const late = await Promise.race([
          stopped,
          waitForGatewayReachable({
            ...probe,
            deadlineMs: Number.POSITIVE_INFINITY,
            pollMs: 5_000,
          }),
        ]);
        if (late?.ok) {
          await params.onReady();
        }
      }
      await gateway.wait;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      readiness.abort();
      await gateway.close().catch((error: unknown) => {
        if (!failed) {
          throw error;
        }
        runtime.error(formatErrorMessage(error));
      });
    }
  });
}
