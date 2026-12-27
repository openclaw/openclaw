import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createMcpOAuthSessionOverrides } from "../gateway/mcp-oauth-live-readers.js";
import { runOutsidePluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolveOperatorMcpOAuthConfig } from "../plugins/mcp-auth-status.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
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
import { getInProcessGatewayToolContext } from "./tools/in-process-gateway.js";

export type OperatorMcpConnectContext = {
  cfg: OpenClawConfig;
  metadata?: PluginMetadataSnapshot;
  senderIsOwner?: boolean;
  chatType?: string;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
};

function canOfferOperatorMcpSignIn(
  context: OperatorMcpConnectContext | undefined,
): context is OperatorMcpConnectContext {
  return context?.senderIsOwner === true && context.chatType === "direct";
}

async function createOperatorMcpConnect(
  runtime: SessionMcpRuntime,
  context: OperatorMcpConnectContext | undefined,
  agentId: string | undefined,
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
  const gatewayContext = getInProcessGatewayToolContext();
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
      const link = { cfg: context.cfg, serverName };
      return async (_toolCallId, input, signal) => {
        signal?.throwIfAborted();
        const callbackUrl = isRecord(input) ? input.callbackUrl : undefined;
        if (callbackUrl !== undefined) {
          if (typeof callbackUrl !== "string") {
            throw new Error("callbackUrl is required");
          }
          const status = await completeOperatorMcpOAuthLink(
            {
              ...link,
              callbackUrl,
              readMetadata: (config) =>
                runOutsidePluginMetadataSnapshotScope(() =>
                  resolvePluginMetadataSnapshot({
                    config,
                    workspaceDir: runtime.workspaceDir,
                    allowWorkspaceScopedCurrent: true,
                  }),
                ),
              sessionOverrides: createMcpOAuthSessionOverrides(
                () => getInProcessGatewayToolContext() ?? gatewayContext,
              ),
            },
            connection,
          );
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
        return formatOperatorMcpOAuthLinkResult(
          await startOperatorMcpOAuthLink(
            {
              ...link,
              metadata: context.metadata,
              serverEnabled: context.toolOverrides?.mcpServers?.[serverName],
              session: runtime.sessionKey ? { agentId, sessionKey: runtime.sessionKey } : undefined,
            },
            connection,
          ),
        );
      };
    },
  };
}

export async function resolveMcpConnectSurface(
  runtime: SessionMcpRuntime,
  catalog: McpToolCatalog,
  context: OperatorMcpConnectContext | undefined,
  agentId?: string,
) {
  const operator = await createOperatorMcpConnect(runtime, context, agentId);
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
