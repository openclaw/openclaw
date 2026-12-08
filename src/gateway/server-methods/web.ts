import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateWebLoginStartParams,
  validateWebLoginWaitParams,
  type WebLoginStartParams,
  type WebLoginWaitParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { listChannelPlugins, normalizeChannelId } from "../../channels/plugins/index.js";
import { listLoadedChannelPluginsForRegistry } from "../../channels/plugins/registry-loaded.js";
import { resolveMissingOfficialExternalChannelPluginRepairHints } from "../../plugins/official-external-plugin-repair-hints.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveRuntimeAccountSnapshot } from "./channels-account.js";
import { respondUnavailable } from "./response.js";
import { respondSetupAdmissionBusy } from "./setup-admission.js";
import type { GatewayRequestContext, GatewayRequestHandlers, RespondFn } from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";

const WEB_LOGIN_METHODS = new Set(["web.login.start", "web.login.wait"]);

function resolveWebLoginChannelId(
  raw: string,
  plugins: ReturnType<typeof listLoadedChannelPluginsForRegistry>,
) {
  const normalized = normalizeOptionalLowercaseString(raw);
  if (!normalized) {
    return null;
  }
  return (
    plugins.find(
      (plugin) =>
        normalizeOptionalLowercaseString(plugin.id) === normalized ||
        plugin.meta?.aliases?.some(
          (alias) => normalizeOptionalLowercaseString(alias) === normalized,
        ),
    )?.id ?? null
  );
}

const resolveWebLoginProvider = (channelId?: string) => {
  const registry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const plugins = registry ? listLoadedChannelPluginsForRegistry(registry) : listChannelPlugins();
  if (channelId) {
    const normalizedChannelId = registry
      ? resolveWebLoginChannelId(channelId, plugins)
      : normalizeChannelId(channelId);
    return normalizedChannelId
      ? (plugins.find((plugin) => plugin.id === normalizedChannelId) ?? null)
      : null;
  }
  return (
    plugins.find((plugin) =>
      [
        ...(plugin.gatewayMethods ?? []),
        ...(plugin.gatewayMethodDescriptors ?? []).map((descriptor) => descriptor.name),
      ].some((method) => WEB_LOGIN_METHODS.has(method)),
    ) ?? null
  );
};

type WebLoginProvider = NonNullable<ReturnType<typeof resolveWebLoginProvider>>;
type WebLoginGateway = NonNullable<WebLoginProvider["gateway"]>;
type WebLoginGatewayMethod = "loginWithQrStart" | "loginWithQrWait";

function resolveMissingWebLoginPluginHint(context: GatewayRequestContext): string | null {
  const cfg = context.getRuntimeConfig();
  const channels = cfg.channels;
  if (!channels || typeof channels !== "object" || Array.isArray(channels)) {
    return null;
  }
  const hints = resolveMissingOfficialExternalChannelPluginRepairHints({
    config: cfg,
    channelIds: Object.keys(channels),
  });
  const first = hints[0];
  if (!first) {
    return null;
  }
  if (hints.length === 1) {
    return first.repairHint;
  }
  const labels = [...new Set(hints.map((hint) => hint.label))];
  const installCommands = [...new Set(hints.map((hint) => hint.installCommand))];
  return `Configured official external channel plugins are missing for ${labels.join(", ")}. Install them with: ${installCommands.join("; ")}, or run: ${first.doctorFixCommand}.`;
}

function webLoginHandler<
  P extends WebLoginStartParams | WebLoginWaitParams,
  M extends WebLoginGatewayMethod,
>(
  method: string,
  validate: Validator<P>,
  gatewayMethod: M,
  handle: (
    params: P,
    context: GatewayRequestContext,
    request: {
      requestedAccountId?: string;
      lifecycleAccountId: string;
      assertCredentialPersistenceCurrent: () => void;
      provider: WebLoginProvider;
      run: NonNullable<WebLoginGateway[M]>;
    },
    respond: RespondFn,
  ) => Promise<void>,
): GatewayRequestHandlers[string] {
  return defineValidatedGatewayHandler(method, validate, async ({ params, respond, context }) => {
    const invalidRequest = (message: string) =>
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
    try {
      // The hosted WhatsApp wizard can finish its config write before the reload
      // owner applies it. Only this pre-effect refusal is safe to replay.
      if (
        gatewayMethod === "loginWithQrStart" &&
        params.channel === "whatsapp" &&
        !("force" in params && params.force) &&
        !context.isConfigReloadSettled()
      ) {
        respondSetupAdmissionBusy(respond);
        return;
      }
      const provider = resolveWebLoginProvider(params.channel);
      if (!provider) {
        const repairHint = resolveMissingWebLoginPluginHint(context);
        invalidRequest(
          repairHint
            ? `web login provider is not available. ${repairHint}`
            : "web login provider is not available",
        );
        return;
      }
      const gateway = provider.gateway;
      const run = gateway?.[gatewayMethod];
      if (!run) {
        invalidRequest(`web login is not supported by provider ${provider.id}`);
        return;
      }
      const cfg = context.getRuntimeConfig();
      const methodRegistry = context.getGatewayMethodRegistry?.();
      const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
      const requestedAccountId = params.accountId?.trim() || undefined;
      const accountIds = provider.config.listAccountIds(cfg);
      if (!requestedAccountId && accountIds.length > 1) {
        invalidRequest(
          `accountId is required for ${provider.id}; choose one of: ${accountIds.join(", ")}.`,
        );
        return;
      }
      // Preserve single-account providers' omitted-ID credential profile selection.
      const lifecycleAccountId =
        requestedAccountId ?? resolveChannelDefaultAccountId({ plugin: provider, cfg, accountIds });
      const assertCredentialPersistenceCurrent = () => {
        if (
          context.getRuntimeConfig() !== cfg ||
          context.getGatewayMethodRegistry?.() !== methodRegistry ||
          (methodRegistry && requestRegistry !== methodRegistry.pluginRegistry) ||
          !context.isConfigReloadSettled()
        ) {
          throw new Error(`Channel ${provider.id} changed during login; start a new QR login.`);
        }
      };
      assertCredentialPersistenceCurrent();
      await handle(
        params,
        context,
        {
          requestedAccountId,
          lifecycleAccountId,
          assertCredentialPersistenceCurrent,
          provider,
          run: run.bind(gateway) as NonNullable<WebLoginGateway[M]>,
        },
        respond,
      );
    } catch (err) {
      respondUnavailable(respond, err);
    }
  });
}

export const webHandlers: GatewayRequestHandlers = {
  "web.login.start": webLoginHandler(
    "web.login.start",
    validateWebLoginStartParams,
    "loginWithQrStart",
    async (
      params,
      context,
      { requestedAccountId, lifecycleAccountId, provider, run, assertCredentialPersistenceCurrent },
      respond,
    ) => {
      const runtime = context.getRuntimeSnapshot();
      const account = resolveRuntimeAccountSnapshot({
        runtime,
        channelId: provider.id,
        accountId: lifecycleAccountId,
      });
      const wasRunning = account?.running === true;
      const forceLogin = Boolean(params.force);
      const stoppedBeforeLogin = forceLogin || !wasRunning;
      if (stoppedBeforeLogin) {
        await context.stopChannel(provider.id, lifecycleAccountId);
      }
      assertCredentialPersistenceCurrent();
      const result = await run({
        force: forceLogin,
        timeoutMs: params.timeoutMs,
        verbose: Boolean(params.verbose),
        accountId: requestedAccountId,
        assertCredentialPersistenceCurrent,
      });
      assertCredentialPersistenceCurrent();
      const stoppedAfterQrTakeover = !stoppedBeforeLogin && Boolean(result.qrDataUrl);
      if (stoppedAfterQrTakeover) {
        await context.stopChannel(provider.id, lifecycleAccountId);
      }
      const stoppedForLogin = stoppedBeforeLogin || stoppedAfterQrTakeover;
      // A failed start without a QR code must also restore the running account.
      if (stoppedForLogin && (result.connected || (wasRunning && !result.qrDataUrl))) {
        assertCredentialPersistenceCurrent();
        await context.startChannel(provider.id, lifecycleAccountId);
      }
      respond(true, result, undefined);
    },
  ),
  "web.login.wait": webLoginHandler(
    "web.login.wait",
    validateWebLoginWaitParams,
    "loginWithQrWait",
    async (
      params,
      context,
      { requestedAccountId, lifecycleAccountId, provider, run, assertCredentialPersistenceCurrent },
      respond,
    ) => {
      const result = await run({
        timeoutMs: params.timeoutMs,
        accountId: requestedAccountId,
        sessionKey: params.sessionKey,
        currentQrDataUrl: params.currentQrDataUrl,
      });
      if (result.connected) {
        assertCredentialPersistenceCurrent();
        await context.startChannel(provider.id, lifecycleAccountId);
      }
      respond(true, result, undefined);
    },
  ),
};
