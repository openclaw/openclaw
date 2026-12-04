/** Owner sign-in surface for shared OAuth MCP servers that are not yet authorized. */
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOperatorMcpOAuthConfig } from "../plugins/mcp-auth-status.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import {
  buildRequesterConnectCatalog,
  formatOperatorMcpOAuthLinkResult,
  mergeMcpConnectCatalog,
} from "./agent-bundle-mcp-requester-connect.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import type { RequesterMcpConnect, SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { setMcpCodeModeGuestResultFromAgentResult } from "./mcp-content.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { completeOperatorMcpOAuthLink, startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import { readMcpOAuthCredentialsStatuses } from "./mcp-oauth.js";
import { withMcpSignInCards } from "./mcp-sign-in-elicitation.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";
import type { AnyAgentTool } from "./tools/common.js";

export type OperatorMcpConnectContext = {
  cfg: OpenClawConfig;
  metadata?: PluginMetadataSnapshot;
  senderIsOwner?: boolean;
  chatType?: string;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
};

/** Owner + direct chat, decided once when the run starts. */
function canOfferOperatorMcpSignIn(
  context: OperatorMcpConnectContext | undefined,
): context is OperatorMcpConnectContext {
  return context?.senderIsOwner === true && context.chatType === "direct";
}

/** Shared sign-in is turn-bound; never store its authority on the session runtime. */
async function createOperatorMcpConnect(
  runtime: SessionMcpRuntime,
  context: OperatorMcpConnectContext | undefined,
): Promise<RequesterMcpConnect | undefined> {
  if (!canOfferOperatorMcpSignIn(context)) {
    return undefined;
  }
  const { loaded, fingerprint, safeServerNamesByServer } = loadSessionMcpConfig({
    ...context,
    workspaceDir: runtime.workspaceDir,
    manifestRegistry:
      context.metadata?.pluginIds === undefined ? context.metadata?.manifestRegistry : undefined,
    logDiagnostics: false,
  });
  const configured = Object.keys(loaded.mcpServers)
    .toSorted()
    .flatMap((serverName) => {
      const resolved = resolveOperatorMcpOAuthConfig(
        serverName,
        loaded.mcpServers[serverName],
        context.toolOverrides?.mcpServers?.[serverName],
      );
      return resolved ? [{ serverName, resolved }] : [];
    });
  if (configured.length === 0) {
    return undefined;
  }
  const statuses = await readMcpOAuthCredentialsStatuses(
    configured.map(({ serverName, resolved }) => ({
      ...operatorMcpOAuthIdentity(serverName, resolved.url, context.cfg),
      oauth: resolved.oauth,
    })),
  );
  const missing = new Map<string, { config: ResolvedHttpMcpTransportConfig }>();
  const authorizedServerNames: string[] = [];
  for (const [index, { serverName, resolved }] of configured.entries()) {
    if (expectDefined(statuses[index], "shared MCP OAuth status").state === "authorized") {
      authorizedServerNames.push(serverName);
    } else {
      missing.set(serverName, { config: resolved });
    }
  }
  if (missing.size === 0) {
    return undefined;
  }
  return {
    catalog: buildRequesterConnectCatalog(missing.keys(), safeServerNamesByServer, "operator"),
    authorizedServerNames,
    configFingerprint: JSON.stringify({ config: fingerprint, authorizedServerNames }),
    createExecute: (serverName) => {
      const connection = missing.get(serverName);
      if (!connection) {
        return undefined;
      }
      const link = { cfg: context.cfg, metadata: context.metadata, serverName };
      return async (_toolCallId, input, signal) => {
        signal?.throwIfAborted();
        const callbackUrl = isRecord(input) ? input.callbackUrl : undefined;
        if (callbackUrl !== undefined) {
          if (typeof callbackUrl !== "string") {
            throw new Error("callbackUrl is required");
          }
          const status = await completeOperatorMcpOAuthLink({ ...link, callbackUrl }, connection);
          if (status === "expired") {
            return {
              content: [
                {
                  type: "text",
                  text: `MCP sign-in for "${serverName}" expired. Call this tool without callbackUrl to start a new sign-in.`,
                },
              ],
              details: { status: "error", mcpServer: serverName },
            };
          }
          return formatOperatorMcpOAuthLinkResult({ status, serverName });
        }
        return formatOperatorMcpOAuthLinkResult(await startOperatorMcpOAuthLink(link, connection));
      };
    },
  };
}

/**
 * Connect bootstraps for servers absent from the live catalog: the turn's owner sign-in
 * first, then the session's requester sign-in.
 */
export async function resolveMcpConnectSurface(
  runtime: SessionMcpRuntime,
  catalog: McpToolCatalog,
  context: OperatorMcpConnectContext | undefined,
) {
  const operator = await createOperatorMcpConnect(runtime, context);
  return {
    catalog: mergeMcpConnectCatalog(
      mergeMcpConnectCatalog(catalog, runtime.requesterConnect),
      operator,
    ),
    createExecute: (serverName: string) => {
      const connect =
        operator?.createExecute(serverName) ?? runtime.requesterConnect?.createExecute(serverName);
      return connect
        ? async (toolCallId: string, input: unknown, signal?: AbortSignal) => {
            signal?.throwIfAborted();
            return setMcpCodeModeGuestResultFromAgentResult(
              await connect(toolCallId, input, signal),
            );
          }
        : undefined;
    },
    withSignIn: (tools: AnyAgentTool[]) =>
      withMcpSignInCards(tools, canOfferOperatorMcpSignIn(context)),
  };
}
