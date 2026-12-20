import { pathToFileURL } from "node:url";
import { resolveEffectiveToolPolicy } from "../agents/agent-tools.policy.js";
import { resolveRequesterToolPolicies } from "../agents/requester-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../agents/tool-policy-pipeline.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../agents/tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createCronTool } from "../agents/tools/cron-tool.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../config/config.js";
import { readCurrentConfigForPolicyCheckAsync } from "../config/io.runtime.js";
import { resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { routeLogsToStderr } from "../logging/console.js";
import {
  OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV,
  resolveToolsMcpAgentSessionKey as resolveOpenClawToolsMcpAgentSessionKey,
  resolveToolsMcpAgentId,
  resolveToolsMcpSessionContext,
} from "./agent-session-env.js";
import { connectToolsMcpServerToStdio, createToolsMcpServer } from "./tools-stdio-server.js";

export { OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV } from "./agent-session-env.js";

export async function resolveOpenClawToolsForMcp(
  params: {
    agentId?: string;
    config?: OpenClawConfig;
  } = {},
): Promise<AnyAgentTool[]> {
  const agentSessionKey = resolveOpenClawToolsMcpAgentSessionKey();
  if (!agentSessionKey) {
    throw new Error(`${OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV} is required`);
  }
  const { agentId } = resolveToolsMcpSessionContext({ agentSessionKey, agentId: params.agentId });
  const tools = [
    createCronTool({
      agentSessionKey,
      agentId,
      config: params.config ?? getRuntimeConfig(),
      creatorToolAllowlist: [{ name: AUTOMATIONS_TOOL_NAME }],
    }),
  ];
  const scope = { agentSessionKey, agentId };
  const allowed = await filterToolsByPolicy(tools, {
    ...scope,
    config: params.config ?? getRuntimeConfig(),
  });
  return allowed.map((tool) =>
    Object.assign({}, tool, {
      execute: async (...args: Parameters<AnyAgentTool["execute"]>) => {
        const config = await readCurrentConfigForPolicyCheckAsync({
          configPath: resolveConfigPath(),
          env: process.env,
        });
        if ((await filterToolsByPolicy([tool], { ...scope, config })).length === 0) {
          throw new Error(operatorRefusalText("tool-policy-denies", `call ${tool.name}`));
        }
        return await tool.execute(...args);
      },
    }),
  );
}

async function filterToolsByPolicy(
  tools: AnyAgentTool[],
  params: { agentSessionKey: string; agentId?: string; config: OpenClawConfig },
): Promise<AnyAgentTool[]> {
  const { agentSessionKey, agentId, config } = params;
  const effective = resolveEffectiveToolPolicy({ config, agentId, sessionKey: agentSessionKey });
  const configuredTools = applyToolPolicyPipeline({
    tools,
    toolMeta: () => undefined,
    warn: logWarn,
    steps: buildDefaultToolPolicyPipelineSteps({
      profilePolicy: mergeAlsoAllowPolicy(
        resolveToolProfilePolicy(effective.profile),
        effective.profileAlsoAllow,
      ),
      profile: effective.profile,
      globalPolicy: effective.globalPolicy,
      agentPolicy: effective.agentPolicy,
      agentId: effective.agentId,
    }).map((step) => Object.assign({}, step, { suppressUnavailableCoreToolWarning: true })),
  });
  const requesterPolicies = await withPreparedSessionCapabilityRead(() =>
    resolveRequesterToolPolicies({
      config,
      agentId,
      sessionKey: agentSessionKey,
      senderPolicyMode: "never",
    }),
  );
  return configuredTools.filter((tool) =>
    isToolAllowedByPolicies(tool.name, [
      requesterPolicies.groupPolicy,
      requesterPolicies.senderPolicy,
      requesterPolicies.subagentPolicy,
      requesterPolicies.inheritedToolPolicy,
    ]),
  );
}

async function serveOpenClawToolsMcp(): Promise<void> {
  routeLogsToStderr();
  const { selectStandaloneProcessDatabaseEngine } =
    await import("../commands/config-preflight-snapshot.js");
  await selectStandaloneProcessDatabaseEngine();
  const server = createToolsMcpServer({
    name: "openclaw-tools",
    tools: await resolveOpenClawToolsForMcp({
      agentId: resolveToolsMcpAgentId(),
      config: await captureRuntimeConfigAsyncReader()(),
    }),
  });
  await connectToolsMcpServerToStdio(server);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  serveOpenClawToolsMcp().catch((err: unknown) => {
    process.stderr.write(`openclaw-tools-serve: ${formatErrorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
