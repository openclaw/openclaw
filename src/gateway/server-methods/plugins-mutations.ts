import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  validatePluginsInstallParams,
  validatePluginsRefreshParams,
  validatePluginsReloadParams,
  validatePluginsSetEnabledParams,
  validatePluginsUninstallParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type {
  PluginsInstallResult,
  PluginsUninstallResult,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { ClawHubInstallSource } from "../../infra/clawhub-artifacts.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withInstallActivity } from "../../infra/install-progress.js";
import { pluginCatalogId } from "../../plugins/catalog-discovery.js";
import { pluginInstallRequiresLocalHost } from "../../plugins/install-source-plan.js";
import {
  capturePluginRuntimeApplications,
  projectPluginRuntimeFailure,
  type PluginLifecycleRuntimeApply,
  type PluginRuntimeApplication,
} from "../../plugins/lifecycle.js";
import { ManagedPluginLifecycleError } from "../../plugins/management-lifecycle-error.js";
import {
  installManagedPlugin,
  refreshManagedPlugins,
  reloadManagedPlugin,
  setManagedPluginEnabled,
} from "../../plugins/management-mutations.js";
import { listManagedPlugins } from "../../plugins/management-service.js";
import { uninstallManagedPlugin } from "../../plugins/management-uninstall.js";
import { withPluginLifecycleLeaseAsync } from "../../plugins/plugin-lifecycle-lease.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isFirstRunWelcomeSessionKey } from "../first-run-welcome-session.js";
import { pluginLifecycleError } from "./plugins-lifecycle-error.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, type Validator } from "./validation.js";

type PluginLifecycleResult = Partial<
  Pick<PluginsInstallResult, "plugin" | "warnings"> &
    Pick<PluginsUninstallResult, "pluginId" | "removed">
> & { application?: PluginRuntimeApplication; pluginIds?: string[] };

type PluginLifecycleOptions = Required<
  Pick<Parameters<typeof installManagedPlugin>[0], "applyRuntime" | "beforePersistentApply">
> & { signal?: AbortSignal; logger?: import("../../plugins/install-types.js").PluginInstallLogger };

function resolveClawHubInstallSource(
  cardSessionKey: string | undefined,
  client: Parameters<GatewayRequestHandler>[0]["client"],
): ClawHubInstallSource | undefined {
  const sessionKey = cardSessionKey ?? getGatewayToolCallerIdentity()?.sessionKey;
  if (sessionKey) {
    return isFirstRunWelcomeSessionKey(sessionKey) ? "openclaw-welcome" : "openclaw-chat";
  }
  const caller = client?.connect.client;
  if (caller?.id === GATEWAY_CLIENT_NAMES.CLI && caller.mode === GATEWAY_CLIENT_MODES.CLI) {
    return "openclaw-cli";
  }
  return isControlUiClient(caller) ? "openclaw-control-ui" : undefined;
}

function lifecycleHandler<T>(
  method: string,
  validate: Validator<T>,
  run: (
    params: T,
    lifecycle: PluginLifecycleOptions,
    client: Parameters<GatewayRequestHandler>[0]["client"],
  ) => Promise<PluginLifecycleResult>,
): GatewayRequestHandler {
  return async (invocation) => {
    const { req, params, respond, context, signal, sessionMutationCommitGuard, client } =
      invocation;
    if (!assertValidParams(params, validate, method, respond)) {
      return;
    }
    let captured: ReturnType<typeof capturePluginRuntimeApplications> | undefined;
    let entered = false;
    try {
      const applyRuntime = context.applyPluginLifecycleChange;
      if (!applyRuntime) {
        throw new Error("Plugin lifecycle changes require a running Gateway.");
      }
      const workSignal = getAsyncWorkSignal();
      const beforePersistentApply = () => {
        signal?.throwIfAborted();
        workSignal?.throwIfAborted();
        sessionMutationCommitGuard?.();
      };
      const connId = client?.connId;
      const logger: PluginLifecycleOptions["logger"] =
        method === "plugins.install" && connId
          ? {
              activity: (event) =>
                context.broadcastToConnIds(
                  "plugins.install.progress",
                  { ...event, requestId: req.id },
                  new Set([connId]),
                ),
            }
          : undefined;
      const applyCapturedRuntime: PluginLifecycleRuntimeApply = logger
        ? (change) =>
            withInstallActivity(
              logger,
              "runtime",
              () => applyRuntime(change),
              undefined,
              (error) =>
                client?.connect?.caps?.includes("plugin-update-status") === true &&
                projectPluginRuntimeFailure(error).retryActivation === true &&
                change.pluginIds.some((id) => context.getPluginUpdate?.(id)?.status === "waiting"),
            )
        : applyRuntime;
      beforePersistentApply();
      let newlyInstalled: readonly string[] | undefined;
      captured = capturePluginRuntimeApplications((change) => {
        beforePersistentApply();
        newlyInstalled = change.newInstall ? change.pluginIds : undefined;
        return applyCapturedRuntime({
          ...change,
          assertInvokerOwned: () => {
            beforePersistentApply();
            change.assertInvokerOwned?.();
          },
        });
      });
      const lifecycle: PluginLifecycleOptions = {
        ...(logger ? { logger } : {}),
        applyRuntime: captured.applyRuntime,
        beforePersistentApply,
        ...(signal ? { signal } : {}),
      };
      const { application, plugin, pluginId, pluginIds, removed, warnings } =
        await withPluginLifecycleLeaseAsync({ signal, waitMs: 0 }, () => {
          entered = true;
          return run(params, lifecycle, client);
        });
      if (!application) {
        throw new Error("Plugin lifecycle did not return a runtime application receipt.");
      }
      const { warnings: runtimeWarnings, restartRequired = false, ...runtime } = application;
      const target = invocation.sessionMutationAuthorization?.admittedTarget;
      let chat: typeof import("./plugins-install-chat.js") | undefined;
      let setup: { notices: string[]; chatHints?: string[] } | undefined;
      const installed =
        method === "plugins.install" && !restartRequired ? newlyInstalled : undefined;
      if (installed?.length) {
        try {
          chat = await import("./plugins-install-chat.js");
          setup = await chat.setUpInstalledPlugins(
            invocation,
            installed,
            plugin?.enabled && plugin.state === "enabled" && installed.includes(plugin.id)
              ? {
                  id: plugin.id,
                  loaded: Boolean(captured.application?.selectedEntries?.[plugin.id]),
                }
              : undefined,
          );
        } catch (error) {
          context.logGateway.warn(
            `Could not set up the installed plugin: ${formatErrorMessage(error)}`,
          );
        }
      }
      const chatHints = target && setup?.chatHints;
      const combinedWarnings = [
        ...new Set([
          ...(warnings ?? []),
          ...(runtimeWarnings ?? []),
          ...(chatHints ? [] : (setup?.notices ?? [])),
        ]),
      ];
      respond(
        true,
        {
          ok: true,
          restartRequired,
          runtime,
          ...(plugin ? { plugin: { ...plugin, catalogId: pluginCatalogId(plugin) } } : {}),
          ...(pluginId ? { pluginId } : {}),
          ...(pluginIds ? { pluginIds } : {}),
          ...(removed ? { removed } : {}),
          ...(combinedWarnings.length ? { warnings: combinedWarnings } : {}),
        },
        undefined,
      );
      if (chat && target && plugin && chatHints) {
        try {
          await chat.continueChatAfterPluginInstall(invocation, target, plugin, chatHints);
        } catch (error) {
          context.logGateway.warn(
            `Could not start post-install chat: ${formatErrorMessage(error)}`,
          );
        }
      }
    } catch (error) {
      const pending = projectPluginRuntimeFailure(error, captured?.application);
      if (
        pending.persistence &&
        pending.retryActivation &&
        client?.connect?.caps?.includes("plugin-update-status")
      ) {
        const id = pending.persistence.pluginId;
        const update = context.getPluginUpdate?.(id);
        if (update?.status === "waiting") {
          const catalog = await listManagedPlugins({
            config: context.getRuntimeConfig(),
            cachedCatalogOnly: true,
          });
          const plugin = catalog.plugins.find(
            (p) =>
              context.getPluginUpdate?.(p.id)?.owner === id &&
              pending.runtime?.pluginIds.includes(p.id),
          );
          if (plugin) {
            respond(true, {
              ok: true,
              restartRequired: false,
              plugin: { ...plugin, catalogId: pluginCatalogId(plugin), update },
            });
            return;
          }
        }
      }
      respond(
        false,
        undefined,
        pluginLifecycleError(error, { application: captured?.application, entered, signal }),
      );
    }
  };
}

export const pluginMutationHandlers: GatewayRequestHandlers = {
  "plugins.refresh": lifecycleHandler(
    "plugins.refresh",
    validatePluginsRefreshParams,
    (_params, lifecycle) => refreshManagedPlugins(lifecycle),
  ),
  "plugins.reload": lifecycleHandler(
    "plugins.reload",
    validatePluginsReloadParams,
    (params, lifecycle) => reloadManagedPlugin({ ...params, ...lifecycle }),
  ),
  "plugins.install": lifecycleHandler(
    "plugins.install",
    validatePluginsInstallParams,
    (params, lifecycle, client) => {
      if (pluginInstallRequiresLocalHost(params) && !client?.internal?.isLocalClient) {
        throw new ManagedPluginLifecycleError(
          "Local plugin artifacts require a connection from the Gateway host. Run `openclaw plugins install` on that host.",
        );
      }
      const clawhubInstallSource = resolveClawHubInstallSource(params.sessionKey, client);
      const source = clawhubInstallSource ? { clawhubInstallSource } : {};
      const cli = client?.connect?.client;
      if (cli?.id === GATEWAY_CLIENT_NAMES.CLI && cli.mode === GATEWAY_CLIENT_MODES.CLI) {
        return installManagedPlugin({ request: params, ...lifecycle, ...source });
      }
      return installManagedPlugin({
        request: params,
        ...lifecycle,
        ...source,
        onCapabilityConsent: async (review) => {
          lifecycle.beforePersistentApply();
          const contracts = review.declared.contracts;
          const selection = contracts.filter((item) =>
            item.startsWith("selectDictationOnInstall: "),
          );
          if (params.enable !== false && params.mode !== "update" && selection.length) {
            const approval = params.acknowledgeDictation;
            if (
              !approval ||
              selection.length !== 1 ||
              selection[0] !== `selectDictationOnInstall: ${approval.provider}` ||
              approval.download !==
                contracts.includes(`downloadDictationModelOnInstall: ${approval.provider}`)
            ) {
              return undefined;
            }
          }
          return { reviewToken: review.reviewToken };
        },
      });
    },
  ),
  "plugins.uninstall": lifecycleHandler(
    "plugins.uninstall",
    validatePluginsUninstallParams,
    (params, lifecycle) => uninstallManagedPlugin({ ...params, ...lifecycle }),
  ),
  "plugins.setEnabled": lifecycleHandler(
    "plugins.setEnabled",
    validatePluginsSetEnabledParams,
    (params, lifecycle) => setManagedPluginEnabled({ ...params, ...lifecycle }),
  ),
};
