import {
  resolveAmbientOwnerAgentId,
  resolveConfiguredAgentId,
} from "../agents/agent-scope-config.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { resolveAgentHarnessPolicy } from "../agents/harness/policy.js";
import { resolveModelAuthLabelAsync } from "../agents/model-auth-label.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import type { OpenClawConfig } from "../config/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  buildCodexSyntheticUsageAuth,
  mergeUsageSummaries,
  shouldUseCodexSyntheticUsageForRuntime,
  resolveUsageCredentialType,
} from "../status/codex-synthetic-usage.js";
import { resolveStatusGatewayProbeTimeoutMs } from "./status.gateway-probe-budget.js";

export type StatusUsageSummaryOptions = {
  config: OpenClawConfig;
  timeoutMs?: number;
  gatewayProbeDeadlineMs: number;
  agentId?: string;
  agentDir?: string;
};

export async function resolveStatusUsageSummary(params: StatusUsageSummaryOptions) {
  const { loadProviderUsageSummary } = await import("../infra/provider-usage.js");
  const rawAgentId = params.agentId?.trim();
  if (params.agentId !== undefined && !rawAgentId) {
    throw new Error("--agent must not be blank");
  }
  const agentId = rawAgentId ? normalizeAgentId(rawAgentId) : undefined;
  if (agentId) {
    resolveConfiguredAgentId(params.config, agentId);
  }
  let resolvedAgentId = agentId;
  let agentDir = params.agentDir;
  if (!agentDir) {
    resolvedAgentId ??= resolveAmbientOwnerAgentId(params.config, undefined, {
      surface: "status usage credentials",
      hint: "Set agents.defaults.systemAgent.agentId.",
    });
    agentDir = resolveAgentDir(params.config, resolvedAgentId);
  }
  const usage = await loadProviderUsageSummary({
    timeoutMs: resolveStatusGatewayProbeTimeoutMs(params),
    config: params.config,
    agentDir,
  });
  const config = params.config;
  const configuredDefault = resolveDefaultModelForAgent({
    cfg: config,
    agentId: resolvedAgentId,
    allowPluginNormalization: false,
  });
  if (!configuredDefault) {
    return usage;
  }
  const policy = resolveAgentHarnessPolicy({
    config,
    agentId: resolvedAgentId,
    provider: configuredDefault.provider,
    modelId: configuredDefault.model,
  });
  if (
    !shouldUseCodexSyntheticUsageForRuntime({
      provider: configuredDefault.provider,
      effectiveHarness: policy.runtime,
    })
  ) {
    return usage;
  }
  const authLabel = await resolveModelAuthLabelAsync({
    provider: configuredDefault.provider,
    cfg: config,
    agentDir,
    includeExternalProfiles: false,
  });
  if (resolveUsageCredentialType(authLabel) === "api_key") {
    return usage;
  }
  const codexAppServer = (
    config.plugins?.entries?.codex?.config as
      | { appServer?: { homeScope?: string; transport?: string } }
      | undefined
  )?.appServer;
  const usesExternalCodexAuth =
    codexAppServer?.homeScope === "user" ||
    codexAppServer?.transport === "unix" ||
    codexAppServer?.transport === "websocket";
  const existingOpenAiProfileId = usesExternalCodexAuth
    ? undefined
    : usage.providers.find((provider) => provider.provider === "openai")?.authProfileId?.trim();
  const codexUsage = await loadProviderUsageSummary({
    timeoutMs: resolveStatusGatewayProbeTimeoutMs(params),
    providers: ["openai"],
    auth: [
      buildCodexSyntheticUsageAuth(
        existingOpenAiProfileId ? { authProfileId: existingOpenAiProfileId } : {},
      ),
    ],
    config: params.config,
    agentDir,
  });
  return mergeUsageSummaries(usage, codexUsage);
}
