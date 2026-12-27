import { createHash } from "node:crypto";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { AgentsApiBinding, LegacyAgentsApiBinding } from "./agentsapi-binding-record.js";
import { AgentsApiClient } from "./agentsapi-client.js";
import { resolveAgentsApiSessionAccessError } from "./agentsapi-errors.js";
import { buildAgentsApiMcpTools } from "./agentsapi-mcp.js";
import {
  agentsApiConfigSchema,
  requireAgentsApiSessionFingerprint,
  resolveAgentsApiEnvironment,
  resolveAgentsApiNativeToolPolicy,
} from "./config.js";

export async function migrateAgentsApiBinding(
  binding: LegacyAgentsApiBinding,
  params: AgentHarnessAttemptParamsV2,
  readPluginConfig: () => unknown,
  assertCurrent: () => void,
): Promise<AgentsApiBinding> {
  const assertMigrationCurrent = () => {
    assertCurrent();
    params.abortSignal?.throwIfAborted();
  };
  assertMigrationCurrent();
  const config = agentsApiConfigSchema.parse(readPluginConfig() ?? {});
  if (!config.forwarding.gatewayTools || !config.forwarding.mcpServers) {
    throw new Error(
      "Agents API legacy binding cannot adopt forwarding restrictions; restore the original configuration and API key and retry, or reset the OpenClaw session to settle the saved native session with a currently authorized key. The saved binding has been retained.",
    );
  }
  const environment = resolveAgentsApiEnvironment(config, params.workspaceDir);
  const { webSearchEnabled } = resolveAgentsApiNativeToolPolicy(params, config);
  const mcpTools = await buildAgentsApiMcpTools(params);
  assertMigrationCurrent();
  const identity = [
    params.model.id,
    params.resolvedApiKey,
    ...(environment.type === "self_hosted" || environment.network != null ? [environment] : []),
    ...(mcpTools.length ? [mcpTools] : []),
  ];
  const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (binding.authFingerprint !== fingerprint || !webSearchEnabled) {
    throw new Error(
      "Agents API legacy binding cannot verify the original model, API key, environment, MCP, or web-search policy; restore the original configuration and API key and retry, or reset the OpenClaw session to settle the saved native session with a currently authorized key. The saved binding has been retained.",
    );
  }
  try {
    const deadline = AbortSignal.timeout(
      resolveTimeoutMs("plugin.agentsapi.binding-access", 30_000, params.config),
    );
    const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, deadline]) : deadline;
    await new AgentsApiClient(
      params.resolvedApiKey!,
      assertMigrationCurrent,
      params.config,
    ).session(binding.sessionId, signal);
    assertMigrationCurrent();
  } catch (error) {
    throw resolveAgentsApiSessionAccessError(error, binding.sessionId);
  }
  return {
    sessionId: binding.sessionId,
    configFingerprint: requireAgentsApiSessionFingerprint({
      model: params.model.id,
      environment,
      mcpTools,
      webSearchEnabled,
      forwarding: config.forwarding,
    }),
  };
}
