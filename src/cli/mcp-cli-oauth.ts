import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import type { McpAuthLoginLinkResult } from "../../packages/gateway-protocol/src/schema/wizard.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { operatorMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import {
  McpOAuthClientConfigError,
  type McpOAuthLoginLifecycle,
} from "../agents/mcp-oauth-provider.js";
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
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { parseOAuthAuthorizationInput } from "../plugin-sdk/provider-oauth-runtime.js";
import { defaultRuntime } from "../runtime.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { materializeSecretInput } from "../secrets/resolve-secret-input-string.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { formatCliCommand } from "./command-format.js";
import { shouldShowDebugDetails } from "./failure-output.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";

const MCP_OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

type McpLoginOptions = { code?: string; issuer?: string; callbackUrl?: string };

type McpOAuthCommandDeps = {
  loadServer: (
    name: string,
  ) => Promise<{ config: OpenClawConfig; server: Record<string, unknown> }>;
  fail: (message: string) => never;
};

/**
 * Gateway-stopped commands read the source config, where the Gateway's runtime snapshot has not
 * resolved SecretRefs. Resolve a pre-registered client secret for this one command.
 */
export async function resolveMcpOAuthClientSecretLocally(
  config: OpenClawConfig,
  name: string,
  server: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const oauth = asRecord(server.oauth);
  if (oauth?.clientSecret === undefined) {
    return server;
  }
  const path = `${appendConfigPathSegment("mcp.servers", name)}.oauth.clientSecret`;
  const unresolved = (detail: string): never => {
    throw new McpOAuthClientConfigError(
      `MCP server "${name}": ${path} ${detail}. Make the secret available to this terminal, then run the command again.`,
    );
  };
  const clientSecret = await materializeSecretInput({
    config,
    value: oauth.clientSecret,
    env: process.env,
    onResolveRefError: (error, ref) =>
      unresolved(
        `(${secretRefKey(ref)}) could not be resolved: ${formatErrorMessage(error).replace(/\.$/, "")}`,
      ),
  });
  if (clientSecret === undefined) {
    return unresolved("is empty");
  }
  registerSecretValueForRedaction(clientSecret);
  return { ...server, oauth: { ...oauth, clientSecret } };
}

/** A running Gateway owns shared sign-in; the local flows serve only a stopped Gateway. */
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
          const result = await requestOwner<McpAuthLoginLinkResult>("mcp.authLogin", {
            serverName: name,
            ...(opts.callbackUrl ? { callbackUrl: opts.callbackUrl } : {}),
          });
          if (result.status === "redirect") {
            defaultRuntime.log(terminalText`Open this URL to authorize "${name}":`);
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
            fail("This MCP sign-in link expired or was already used. Run login again.");
          }
        },
        runLocal: async (owner) => {
          if (opts.callbackUrl !== undefined) {
            fail("--callback-url requires the Gateway that started sign-in to be running.");
          }
          const { config, server } = await loadServer(name);
          try {
            await loginMcpServer({
              name,
              server: await resolveMcpOAuthClientSecretLocally(config, name, server),
              code: opts.code,
              issuer: opts.issuer,
              owner,
              fail,
            });
          } catch (error) {
            if (error instanceof McpOAuthClientConfigError && !shouldShowDebugDetails()) {
              fail(error.message);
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
    server: Record<string, unknown>;
    owner: Pick<McpOAuthLoginLifecycle, "signal" | "assertCurrent">;
    fail: (message: string) => never;
  },
): Promise<void> {
  const { name, server, code, issuer, owner, fail } = params;
  if (issuer !== undefined && !code) {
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
  const resolved = resolveMcpTransportConfig(name, server);
  if (!resolved || resolved.kind !== "http") {
    return fail(`MCP server "${name}" needs a valid HTTP transport for OAuth login.`);
  }
  const identity = operatorMcpOAuthIdentity(name, resolved.url);
  if (code) {
    owner.assertCurrent();
    await completeMcpOAuthAuthorization(identity, resolved, {
      code,
      ...(issuer === undefined ? {} : { iss: issuer }),
    });
    defaultRuntime.log(`MCP OAuth credentials saved for "${name}".`);
    return;
  }

  let callbackServer: OAuthLoopbackCallbackServer | undefined;
  const manualCommand = formatCliCommand(`openclaw mcp login ${name} --code <code>`);
  try {
    owner.assertCurrent();
    const session = await startMcpOAuthAuthorization(identity, resolved, {}).catch(
      async (error: unknown) => {
        const { OAuthErrorCode, RegistrationRejectedError } =
          await import("@modelcontextprotocol/client");
        if (!(error instanceof RegistrationRejectedError) || shouldShowDebugDetails()) {
          throw error;
        }
        const providerCode = safeParseJsonRecord(error.body)?.error;
        const oauthCode = Object.values(OAuthErrorCode).find((value) => value === providerCode);
        return fail(
          `OAuth server rejected dynamic client registration for "${name}" (HTTP ${error.status})${oauthCode ? `: ${oauthCode}` : ""}. Check the provider's client registration settings before retrying.`,
        );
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
    defaultRuntime.log(`Open this URL to authorize "${name}":`);
    defaultRuntime.log(session.authorizationUrl);
    // A terminal can take the address the browser ended on, racing the local callback; a
    // script without one completes with a second command.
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
