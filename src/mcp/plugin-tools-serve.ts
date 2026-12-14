import { pathToFileURL } from "node:url";
import type { Server } from "@modelcontextprotocol/server";
import { resolveEffectiveToolPolicy } from "../agents/agent-tools.policy.js";
import { pickSandboxToolPolicy } from "../agents/sandbox-tool-policy.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../agents/tool-policy-pipeline.js";
import {
  collectExplicitAllowlist,
  collectExplicitDenylist,
  mergeAlsoAllowPolicy,
  resolveToolProfilePolicy,
} from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { routeLogsToStderr } from "../logging/console.js";
import type { LegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  acquireStandalonePluginToolRegistry,
  resolvePluginToolsSteps,
  type PluginToolRegistryAcquisition,
} from "../plugins/tools.js";
import { resolveToolsMcpAgentId, resolveToolsMcpSessionContext } from "./agent-session-env.js";
import { createToolsMcpServer, serveRegisteredToolsMcpServer } from "./tools-stdio-server.js";

function resolvePluginToolsMcpPolicy(params: {
  config: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
}) {
  const { config } = params;
  const context = {
    config,
    ...resolveToolsMcpSessionContext({
      agentSessionKey: params.sessionKey,
      agentId: params.agentId,
    }),
  };
  const effective = context.agentId
    ? resolveEffectiveToolPolicy({
        config,
        agentId: context.agentId,
        sessionKey: context.sessionKey,
      })
    : undefined;
  const profilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective?.profile ?? config.tools?.profile),
    effective?.profileAlsoAllow ?? config.tools?.alsoAllow,
  );
  const globalPolicy = effective?.globalPolicy ?? pickSandboxToolPolicy(config.tools);
  const steps = effective
    ? buildDefaultToolPolicyPipelineSteps({
        profilePolicy,
        profile: effective.profile,
        globalPolicy,
        agentPolicy: effective.agentPolicy,
        agentId: effective.agentId,
      }).map((step) =>
        Object.assign({}, step, {
          suppressUnavailableCoreToolWarning: true,
        }),
      )
    : undefined;
  const policies = steps?.map((step) => step.policy) ?? [profilePolicy, globalPolicy];
  const toolAllowlist = collectExplicitAllowlist(policies);
  const toolDenylist = collectExplicitDenylist(policies);
  return {
    resolution: {
      context,
      ...(toolAllowlist.length > 0 ? { toolAllowlist } : {}),
      ...(toolDenylist.length > 0 ? { toolDenylist } : {}),
      suppressNameConflicts: true,
    },
    applyPolicy: (tools: AnyAgentTool[]) =>
      steps
        ? applyToolPolicyPipeline({ tools, toolMeta: getPluginToolMeta, warn: logWarn, steps })
        : tools,
  };
}

export async function acquirePluginToolsForMcp(params: {
  config: OpenClawConfig;
  agentId?: string;
}): Promise<PluginToolRegistryAcquisition> {
  const policy = resolvePluginToolsMcpPolicy(params);
  const acquisition = await acquireStandalonePluginToolRegistry(policy.resolution);
  return {
    ...acquisition,
    resolveTools: () => policy.applyPolicy(acquisition.resolveTools()),
  };
}

export async function resolveSessionPluginToolsForMcp(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
}): Promise<AnyAgentTool[]> {
  const policy = resolvePluginToolsMcpPolicy(params);
  const steps = resolvePluginToolsSteps(policy.resolution);
  let step = steps.next();
  while (!step.done) {
    await step.value;
    step = steps.next();
  }
  return policy.applyPolicy(step.value.filter((tool) => !tool.requiredClientCaps?.length));
}

export function createPluginToolsMcpServer(params: {
  tools: AnyAgentTool[];
  sdkResourceHost?: LegacyPluginSdkResourceHost;
}): Server {
  return createToolsMcpServer({ name: "openclaw-plugin-tools", ...params });
}

export async function servePluginToolsMcp(): Promise<void> {
  routeLogsToStderr();
  const { selectStandaloneProcessDatabaseEngine } =
    await import("../commands/config-preflight-snapshot.js");
  await selectStandaloneProcessDatabaseEngine();

  await serveRegisteredToolsMcpServer({
    acquireRegistry: async () =>
      acquirePluginToolsForMcp({
        config: await captureRuntimeConfigAsyncReader()(),
        agentId: resolveToolsMcpAgentId(),
      }),
    createServer: (tools, sdkResourceHost) => {
      if (tools.length === 0) {
        process.stderr.write("plugin-tools-serve: no plugin tools found\n");
      }
      return createPluginToolsMcpServer({ tools, sdkResourceHost });
    },
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  servePluginToolsMcp().catch((err: unknown) => {
    process.stderr.write(`plugin-tools-serve: ${formatErrorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
