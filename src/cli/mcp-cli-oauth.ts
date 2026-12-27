import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import type { McpAuthLoginLinkResult } from "../../packages/gateway-protocol/src/schema/wizard.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveMcpOAuthClientSecret } from "../agents/mcp-oauth-client-secret.js";
import { mcpOAuthLoginCommand, operatorMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import {
  McpOAuthAttemptMissingError,
  McpOAuthClientConfigError,
  type McpOAuthLoginLifecycle,
} from "../agents/mcp-oauth-provider.js";
import { describeMcpOAuthSignInFailure } from "../agents/mcp-oauth-sign-in-failure.js";
import { findMcpOAuthTransportError } from "../agents/mcp-oauth-transport-error.js";
import {
  clearMcpOAuthCredentials,
  completeMcpOAuthAuthorization,
  startMcpOAuthAuthorization,
} from "../agents/mcp-oauth.js";
import { resolveMcpTransportConfig } from "../agents/mcp-transport-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  startOAuthLoopbackCallbackServer,
  waitForOAuthRedirect,
  type OAuthLoopbackCallbackServer,
} from "../infra/oauth-loopback-callback.js";
import { parseOAuthAuthorizationInput } from "../plugin-sdk/provider-oauth-runtime.js";
import { defaultRuntime } from "../runtime.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { formatCliCommand } from "./command-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";

const MCP_OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

type McpLoginOptions = { code?: string; issuer?: string; callbackUrl?: string };

type McpOAuthCommandDeps = {
  loadServer: (
    name: string,
  ) => Promise<{ config: OpenClawConfig; server: Record<string, unknown> }>;
  fail: (message: string) => never;
};

export function registerMcpOAuthCommands(mcp: Command, { loadServer, fail }: McpOAuthCommandDeps) {
  mcp
    .command("login")
    .description("Authorize an OAuth MCP server")
    .argument("<name>", "MCP server name")
    .option("--code <code>", "Authorization code from an offline CLI OAuth redirect")
    .option("--issuer <iss>", "Exact iss value from that offline redirect (with --code)")
    .option(
      "--callback-url <url>",
      "Complete a running Gateway's sign-in with the full redirect URL",
    )
    .action(async (name: string, opts: McpLoginOptions) =>
      runWithLocalStateOwner({
        method: "mcp.authLogin",
        params: {},
        target: "MCP credentials",
        onForeignOwner: async ({ requestOwner }) => {
          if (opts.code !== undefined || opts.issuer !== undefined) {
            fail("With a running Gateway, use --callback-url <url> instead of --code/--issuer.");
          }
          if (opts.callbackUrl?.trim() === "") {
            fail("--callback-url is empty. Pass the complete redirect address from your browser.");
          }
          const result = await requestOwner<McpAuthLoginLinkResult>("mcp.authLogin", {
            serverName: name,
            ...(opts.callbackUrl === undefined ? {} : { callbackUrl: opts.callbackUrl }),
          });
          if (result.status === "redirect") {
            defaultRuntime.log(
              terminalText`Open this URL to connect the Gateway's shared account for "${name}":`,
            );
            defaultRuntime.log(result.authorizationUrl);
            defaultRuntime.log(
              "After the page says you're connected, the next MCP call can use this account.",
            );
            if (!result.usesPublicOrigin) {
              defaultRuntime.log(
                "If the page cannot load on another device, copy the complete address and run:",
              );
              defaultRuntime.log(
                formatCliCommand(`openclaw mcp login ${name} --callback-url <url>`),
              );
            }
          } else if (result.status === "authorized") {
            defaultRuntime.log(terminalText`MCP OAuth credentials saved for "${name}".`);
          } else {
            fail(
              terminalText`This MCP sign-in link expired or was already used. Run ${mcpOAuthLoginCommand(name)} for a new link. If the server is off in Settings → MCP, turn it on there first. If you started in a chat, you can instead turn it on in that chat and ask there for a new link.`,
            );
          }
        },
        runLocal: async (owner) => {
          if (opts.callbackUrl !== undefined) {
            fail("--callback-url requires the Gateway that started sign-in to be running.");
          }
          const { config, server } = await loadServer(name);
          try {
            await loginMcpServer({ ...opts, name, config, server, owner, fail });
          } catch (error) {
            const refusal =
              error instanceof McpOAuthClientConfigError ||
              error instanceof McpOAuthAttemptMissingError
                ? error
                : findMcpOAuthTransportError(error);
            if (refusal) {
              fail(refusal.message);
            }
            throw error;
          }
        },
      }),
    );

  mcp
    .command("logout")
    .description("Clear stored OAuth credentials for an MCP server")
    .argument("<name>", "MCP server name")
    .action(async (name: string) =>
      runWithLocalStateOwner({
        method: "mcp.authLogout",
        params: {},
        target: "MCP credentials",
        onForeignOwner: async ({ requestOwner }) => {
          await requestOwner("mcp.authLogout", { serverName: name });
          defaultRuntime.log(terminalText`MCP OAuth credentials cleared for "${name}".`);
        },
        runLocal: async () => {
          const { server } = await loadServer(name);
          if (asRecord(server.oauth)?.identity === "per-requester") {
            fail(
              `MCP server "${name}" uses per-requester OAuth. Remove or replace the server to clear requester credentials.`,
            );
          }
          const resolved = resolveMcpTransportConfig(name, server);
          const url =
            resolved?.kind === "http"
              ? resolved.url
              : fail(`MCP server "${name}" needs a valid HTTP transport for OAuth logout.`);
          await clearMcpOAuthCredentials(operatorMcpOAuthIdentity(name, url));
          defaultRuntime.log(terminalText`MCP OAuth credentials cleared for "${name}".`);
        },
      }),
    );
}

async function loginMcpServer(
  params: McpLoginOptions & {
    name: string;
    config: OpenClawConfig;
    server: Record<string, unknown>;
    owner: Pick<McpOAuthLoginLifecycle, "signal" | "assertCurrent">;
    fail: (message: string) => never;
  },
): Promise<void> {
  const { name, config, server, code, issuer, owner, fail } = params;
  if (issuer !== undefined && code === undefined) {
    return fail("--issuer requires --code from the same OAuth callback.");
  }
  if (asRecord(server.oauth)?.identity === "per-requester") {
    return fail(
      `MCP server "${name}" uses per-requester OAuth. Senders connect from the channel via the MCP connect flow.`,
    );
  }
  if (server.auth !== "oauth") {
    return fail(`MCP server "${name}" is not configured with auth: "oauth".`);
  }
  if (typeof server.url !== "string" || server.url.trim().length === 0) {
    return fail(`MCP server "${name}" needs a URL for OAuth login.`);
  }
  const configured = resolveMcpTransportConfig(name, server);
  if (!configured || configured.kind !== "http") {
    return fail(`MCP server "${name}" needs a valid HTTP transport for OAuth login.`);
  }
  const identity = operatorMcpOAuthIdentity(name, configured.url);
  const resolveConfig = async () => {
    const resolved = await resolveMcpOAuthClientSecret(config, name, configured);
    owner.assertCurrent();
    return resolved;
  };
  if (code !== undefined) {
    owner.assertCurrent();
    await completeMcpOAuthAuthorization(
      identity,
      configured,
      { code, ...(issuer === undefined ? {} : { iss: issuer }) },
      resolveConfig,
    );
    defaultRuntime.log(`MCP OAuth credentials saved for "${name}".`);
    return;
  }

  let callbackServer: OAuthLoopbackCallbackServer | undefined;
  const manualCommand = formatCliCommand(`openclaw mcp login ${name} --code <code>`);
  try {
    const resolved = await resolveConfig();
    const session = await startMcpOAuthAuthorization(identity, resolved, {}).catch(
      async (error: unknown) => {
        const diagnosis = await describeMcpOAuthSignInFailure(error);
        if (diagnosis) {
          return fail(diagnosis.message);
        }
        throw error;
      },
    );
    owner.assertCurrent();
    if (session.status === "authorized") {
      defaultRuntime.log(`MCP OAuth credentials saved for "${name}".`);
      return;
    }
    if (session.state.length >= 16) {
      try {
        callbackServer = await startOAuthLoopbackCallbackServer({
          redirectUrl: session.redirectUrl,
          expectedState: session.state,
          timeoutMs: MCP_OAUTH_CALLBACK_TIMEOUT_MS,
          signal: owner.signal,
        });
      } catch (error) {
        defaultRuntime.log(
          `Could not start the local OAuth callback (${formatErrorMessage(error)}).`,
        );
      }
    }
    defaultRuntime.log(
      terminalText`Open this URL to connect the Gateway's shared account for "${name}":`,
    );
    defaultRuntime.log(session.authorizationUrl);
    const interactive = process.stdin.isTTY;
    if (!interactive) {
      if (callbackServer) {
        defaultRuntime.log("Waiting for the browser to return to OpenClaw...");
        defaultRuntime.log(
          `If the callback cannot reach this terminal, cancel this attempt, then run ${manualCommand}.`,
        );
      } else {
        defaultRuntime.log(`After approval, run ${manualCommand}.`);
      }
      defaultRuntime.log(
        "If the callback URL includes iss, pass its exact value with --issuer <iss> when completing login manually.",
      );
      if (!callbackServer) {
        return;
      }
    }

    let callback;
    try {
      callback = await waitForOAuthRedirect({
        server: callbackServer,
        paste: interactive
          ? (signal) =>
              createClackPrompter().text({
                message: "Paste the address the browser ended on, or wait for it to return here",
                signal,
                validate: (value) => {
                  try {
                    parseOAuthAuthorizationInput(value, {
                      state: session.state,
                      signInUrl: session.authorizationUrl,
                    });
                    return undefined;
                  } catch (error) {
                    return formatErrorMessage(error);
                  }
                },
              })
          : undefined,
        expectedState: session.state,
        signal: owner.signal,
      });
    } catch (error) {
      return fail(`${formatErrorMessage(error)}. Complete login manually with ${manualCommand}.`);
    }
    if (callback.type === "oauth_error") {
      return fail(`OAuth authorization did not complete. Retry login or use ${manualCommand}.`);
    }
    if (callback.parameters.getAll("iss").length > 1) {
      return fail("OAuth callback includes multiple issuer values. Retry login.");
    }
    const iss = callback.parameters.get("iss");
    owner.assertCurrent();
    await completeMcpOAuthAuthorization(identity, resolved, {
      code: callback.code,
      ...(iss === null ? {} : { iss }),
    });
    defaultRuntime.log(`MCP OAuth credentials saved for "${name}".`);
  } finally {
    await callbackServer?.close();
  }
}
