import { isDeepStrictEqual } from "node:util";
import {
  ErrorCodes,
  errorShape,
  validateMcpAuthLoginParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  mcpOAuthCliLoginSteps,
  mcpOAuthLoginCommand,
  operatorMcpOAuthIdentity,
} from "../../agents/mcp-oauth-identity.js";
import {
  completeOperatorMcpOAuthLink,
  startOperatorMcpOAuthLink,
} from "../../agents/mcp-oauth-link.js";
import type { McpOAuthLoginLifecycle } from "../../agents/mcp-oauth-provider.js";
import { describeMcpOAuthSignInFailure } from "../../agents/mcp-oauth-sign-in-failure.js";
import {
  cancelMcpOAuthAuthorization,
  completeOAuthCallback,
  startMcpOAuthAuthorization,
} from "../../agents/mcp-oauth.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { resolveOperatorMcpOAuthConnection } from "../../plugins/mcp-auth-status.js";
import {
  ProviderAuthFailure,
  readProviderAuthFailure,
} from "../../plugins/provider-auth-failure.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { WizardSession } from "../../wizard/session.js";
import {
  createGatewayMcpOAuthMetadataReader,
  createMcpOAuthSessionOverrides,
} from "../mcp-oauth-live-readers.js";
import { createProviderBrowserAuthSession } from "../provider-browser-auth.js";
import { startGatewayWizard } from "./setup-admission.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const mcpAuthLoginHandlers: GatewayRequestHandlers = {
  "mcp.authLogin": async (request) => {
    const { params, respond, context, client } = request;
    if (!assertValidParams(params, validateMcpAuthLoginParams, "mcp.authLogin", respond)) {
      return;
    }
    const reject = (message: string) =>
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
    if (!client || !client.connect.scopes?.includes("operator.admin")) {
      reject("Sign-in requires an administrator connection.");
      return;
    }
    const metadata = getGatewayPluginMetadataSnapshot();
    const settlesPastedCallback = !("sessionId" in params) && params.callbackUrl !== undefined;
    const resolveConnection = (serverEnabled?: boolean) =>
      resolveOperatorMcpOAuthConnection({
        config: context.getRuntimeConfig(),
        metadata,
        serverName: params.serverName,
        serverEnabled,
      });
    const connection = resolveConnection(settlesPastedCallback ? true : undefined);
    const methodRegistry = context.getGatewayMethodRegistry?.();
    const isOperatorOwned = () =>
      getGatewayPluginMetadataSnapshot() === metadata &&
      getPluginRuntimeGatewayRequestScope()?.pluginRegistry === methodRegistry?.pluginRegistry;
    if (!connection && !("sessionId" in params) && isOperatorOwned() && resolveConnection(true)) {
      reject(
        `This MCP server is turned off in Settings → MCP. Turn it on there, then run ${mcpOAuthLoginCommand(params.serverName)}. ` +
          "To use it in only one chat, turn it on in that chat and ask there for a new link.",
      );
      return;
    }
    if (!connection || !isOperatorOwned()) {
      reject(
        "sessionId" in params
          ? "This MCP server cannot use operator browser sign-in. Check its existing account settings."
          : "This MCP server has no shared OAuth sign-in. Check its name and OAuth settings; per-requester servers connect through the channel.",
      );
      return;
    }
    if (!("sessionId" in params)) {
      const input = { cfg: context.getRuntimeConfig(), serverName: params.serverName };
      try {
        const result =
          params.callbackUrl === undefined
            ? await startOperatorMcpOAuthLink({ ...input, metadata }, connection)
            : {
                status: await completeOperatorMcpOAuthLink(
                  {
                    ...input,
                    callbackUrl: params.callbackUrl,
                    readMetadata: createGatewayMcpOAuthMetadataReader(),
                    sessionOverrides: createMcpOAuthSessionOverrides(() => context),
                  },
                  connection,
                ),
                serverName: params.serverName,
              };
        respond(true, result);
      } catch (error) {
        reject(
          error instanceof Error
            ? error.message
            : "MCP sign-in could not be completed. Try connecting again.",
        );
      }
      return;
    }
    const { config } = connection;
    const identity = operatorMcpOAuthIdentity(
      params.serverName,
      config.url,
      context.getRuntimeConfig(),
    );
    const terminalLogin = mcpOAuthCliLoginSteps(identity);
    const settingsOwner = identity.configured === false ? "plugin" : "MCP server";
    if (!client.browserOrigin) {
      reject(
        terminalLogin
          ? `Open Settings on this Gateway to sign in, or sign in from its terminal: ${terminalLogin}.`
          : "Open Settings on this Gateway to sign in.",
      );
      return;
    }
    const initialServer = structuredClone(connection.server);
    const assertServerCurrent = () => {
      if (
        context.getGatewayMethodRegistry?.() !== methodRegistry ||
        !isDeepStrictEqual(initialServer, resolveConnection()?.server) ||
        !isOperatorOwned()
      ) {
        throw new Error(
          "This MCP server changed. Close this dialog and review its settings before signing in again.",
        );
      }
    };
    await startGatewayWizard({
      request,
      sessionId: params.sessionId,
      connectionBound: { externalUrlTarget: identity.storeKey },
      assertCurrent: assertServerCurrent,
      createSession: (assertCurrent) =>
        new WizardSession(async (prompter, signal, runner) => {
          const target = request.sessionMutationAuthorization?.admittedTarget;
          const releaseTarget = target && request.sessionMutationAuthorization?.retain?.();
          using _ = { [Symbol.dispose]: () => releaseTarget?.() };
          let attemptState: string | undefined;
          let saved = false;
          const browser = createProviderBrowserAuthSession({
            signal,
            browserOrigin: client.browserOrigin,
            authPolicy: client.authPolicy,
            onRefusal: (failure) =>
              runner.pushProgress(failure.message, undefined, failure.message, failure.reason),
            openUrl: async (url) => {
              login.assertCurrent();
              await prompter.openUrl?.(url);
              login.assertCurrent();
            },
          });
          const login: McpOAuthLoginLifecycle = {
            signal: browser.signal,
            assertCurrent: () => {
              signal.throwIfAborted();
              assertCurrent();
              browser.assertCurrent();
            },
            onAuthorizationPublished: (state) => {
              attemptState = state;
            },
            beforeTokensSaved: () => runner.lockCancellation(),
            onTokensSaved: () => {
              saved = true;
            },
          };
          const failure = () =>
            new Error(
              saved
                ? `Authentication saved, but sign-in cleanup did not finish. Close this dialog and check the ${settingsOwner} before trying again.`
                : settingsOwner === "MCP server"
                  ? "Sign-in did not finish. Check the MCP server settings and try again."
                  : "Sign-in did not finish. Check the plugin settings, then select Connect to try again.",
            );
          try {
            try {
              const result = await browser.authorizePrepared<"authorized">({
                timeoutMs: 10 * 60_000,
                prepare: async (redirectUrl) => {
                  const started = await startMcpOAuthAuthorization(identity, config, {
                    redirectUrl,
                    allowCallbackRelay: true,
                    login,
                  });
                  return started.status === "authorized" ? { result: "authorized" } : started;
                },
              });
              if (
                result !== "authorized" &&
                (await completeOAuthCallback(identity, config, result, login)) !== "authorized"
              ) {
                throw new ProviderAuthFailure("timed_out");
              }
            } finally {
              browser.close();
              if (attemptState) {
                await cancelMcpOAuthAuthorization(identity, attemptState);
              }
            }
          } catch (error) {
            if (saved) {
              throw failure();
            }
            const providerFailure = readProviderAuthFailure(error);
            if (providerFailure) {
              context.logGateway.warn(
                `MCP sign-in failed for server "${params.serverName}": ${providerFailure.reason}`,
              );
              throw providerFailure;
            }
            const diagnosis = await describeMcpOAuthSignInFailure(error);
            context.logGateway.warn(
              `MCP sign-in failed for server "${params.serverName}": ${diagnosis?.reason ?? "unexpected"}${diagnosis?.detail ? ` (${diagnosis.detail})` : ""}`,
            );
            throw diagnosis ? new Error(diagnosis.message) : failure();
          }
          if (saved && target) {
            try {
              const { continuePluginCardChat } = await import("./plugin-card-chat.js");
              await continuePluginCardChat(request, target, {
                method: "mcp.authLogin",
                attemptId: params.sessionId,
                resource: params.serverName,
                outcome: `Sign-in to the MCP server ${params.serverName} from the plugin card in this chat succeeded. This sign-in does not grant access to a separate app account; leave its consent to the user.`,
              });
            } catch (error) {
              context.logGateway.warn(
                `Could not continue chat after MCP sign-in: ${formatErrorMessage(error)}`,
              );
            }
          }
        }),
    });
  },
};
