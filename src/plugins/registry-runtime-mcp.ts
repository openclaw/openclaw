import { runWithSessionMcpRequestSignal } from "../agents/agent-bundle-mcp-request-context.js";
import type { SessionMcpRuntime } from "../agents/agent-bundle-mcp-types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { resolvePluginOwnedMcpConnection } from "./mcp-auth-status.js";
import { getPluginRegistryGatewayOwner } from "./registry-lifecycle.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "./runtime/load-context.js";
import type { PluginRuntime } from "./runtime/types.js";

/** Each operation receives one filtered host transport. No session, credentials or handles escape. */
export function createPluginOwnedMcpRuntime(
  record: PluginRecord,
  currentRegistry: () => PluginRegistry,
): NonNullable<PluginRuntime["mcp"]> {
  const withServer = async <T>(
    serverName: string,
    callerSignal: AbortSignal | undefined,
    run: (
      runtime: SessionMcpRuntime | undefined,
      tools: readonly string[],
      assertCurrent: () => void,
    ) => Promise<T> | T,
  ): Promise<T> => {
    const scope = getPluginRuntimeGatewayRequestScope();
    const authority = scope?.readRequestAuthority?.(scope.client);
    if (
      !scope?.context ||
      scope.adminMcpMethodOwner?.deref() !== record ||
      !authority?.scopes.includes("operator.admin")
    ) {
      throw new Error("MCP tools require this plugin's authenticated administrator method.");
    }
    const signal =
      scope.signal && callerSignal
        ? AbortSignal.any([scope.signal, callerSignal])
        : (callerSignal ?? scope.signal);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      authority.assertCurrent();
    };
    assertCurrent();
    const config = scope.context.getRuntimeConfig();
    const registry = currentRegistry();
    // Only the Gateway's complete publication can settle name collisions.
    const metadata = getPluginRuntimeLoadContext(
      getPluginRegistryGatewayOwner(registry)?.current() ?? registry,
    )?.metadataSnapshot;
    const connection =
      metadata &&
      !metadata.pluginIds &&
      resolvePluginOwnedMcpConnection({ config, metadata, record, serverName });
    if (!connection) {
      throw new Error("This plugin has no active shared OAuth MCP server with that name.");
    }
    const { readMcpOAuthCredentialsStatuses } = await import("../agents/mcp-oauth.js");
    const [auth] = await readMcpOAuthCredentialsStatuses([connection.identity]);
    assertCurrent();
    if (auth?.state !== "authorized") {
      return await run(undefined, [], assertCurrent);
    }
    const { createSessionMcpRuntime } = await import("../agents/agent-bundle-mcp-runtime.js");
    const runtime = createSessionMcpRuntime({
      sessionId: `plugin-mcp:${record.id}`,
      workspaceDir: metadata.workspaceDir ?? "",
      cfg: { mcp: { servers: { [serverName]: connection.server } } },
      manifestRegistry: { plugins: [] },
    });
    try {
      return await withGuardedFetchRequestAuthority(assertCurrent, () =>
        runWithSessionMcpRequestSignal(signal, async () => {
          const catalog = await racePromiseWithAbortSignal(runtime.getCatalog(), signal);
          if (catalog.diagnostics?.length || !Object.hasOwn(catalog.servers, serverName)) {
            throw new Error("The plugin's MCP server is unavailable.");
          }
          assertCurrent();
          const tools = catalog.tools
            .filter((tool) => tool.serverName === serverName)
            .map((tool) => tool.toolName);
          const result = await run(runtime, tools, assertCurrent);
          assertCurrent();
          return result;
        }),
      );
    } finally {
      await runtime.dispose();
      await runtime.joinCleanup?.();
    }
  };
  return {
    listTools: (serverName, options) =>
      withServer(serverName, options?.signal, (_runtime, tools) => tools),
    callTool: (serverName, toolName, args, options) =>
      withServer(serverName, options?.signal, async (runtime, tools, assertCurrent) => {
        if (!runtime || !tools.includes(toolName)) {
          throw new Error("The plugin MCP tool is not available.");
        }
        const { content, structuredContent, isError } = await runtime.callTool(
          serverName,
          toolName,
          args,
          { assertCurrent },
        );
        return {
          content,
          ...(structuredContent ? { structuredContent } : {}),
          ...(isError !== undefined ? { isError } : {}),
        };
      }),
  };
}
