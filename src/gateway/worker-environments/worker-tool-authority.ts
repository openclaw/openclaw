import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { prepareConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import {
  prepareExecDefaults,
  resolvePreparedExecDefaultsAsync,
} from "../../agents/exec-defaults.js";
import { prepareInstalledSkillCatalog } from "../../agents/installed-skill-runtime.js";
import { resolveExecToolConfig, resolveModelExecCeilings } from "../../agents/lazy-exec-tool.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import { supportsModelTools } from "../../agents/model-tool-support.js";
import { prepareCoreToolPolicy } from "../../agents/prepared-tool-surface.js";
import { withSandboxRuntimeStatusInWorker } from "../../agents/sandbox/runtime-status.js";
import { resolveSandboxToolPolicyForAgent } from "../../agents/sandbox/tool-policy.js";
import { projectEffectiveExecPolicy } from "../../agents/session-permission-exec-mode.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import { prepareAgentToolSurfacePresentation } from "../../agents/tool-surface-model-plan.js";
import type { AgentToolSurfacePlanParams } from "../../agents/tool-surface-plan.js";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { loadExecApprovalsReadOnlyAsync } from "../../infra/exec-approvals-store.js";
import { normalizePathPrepend } from "../../infra/path-prepend.js";
import type { Model } from "../../llm/types.js";
import { logWarn } from "../../logger.js";
import { resolvePluginCodeModeExecutor } from "../../plugins/code-mode-executor.js";
import { getModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { isExactToolGrant, toolGrantNames } from "../../shared/tool-grant.js";
import type { WorkerToolAuthority } from "../../worker/launch-descriptor.js";
import type { WorkerSessionPlacementIdentity } from "./placement-record.js";

export async function resolveWorkerToolAuthority(params: {
  modelRef: { provider: string; model: string };
  turn: SessionPlacementTurnParams;
  model?: AgentToolSurfacePlanParams["model"] & Pick<Model, "params" | "parameterCount">;
  placement: Pick<WorkerSessionPlacementIdentity, "agentId" | "sessionKey">;
  assertCurrent(this: void): void;
  computerAvailable?: boolean;
}) {
  const turn = params.turn;
  const { provider, model: modelId } = params.modelRef;
  params.assertCurrent();
  turn.abortSignal?.throwIfAborted();
  const sandboxSessionKey =
    turn.sandboxSessionKey?.trim() || turn.sessionKey?.trim() || turn.sessionId;
  return withSandboxRuntimeStatusInWorker(
    { cfg: turn.config, sessionKey: sandboxSessionKey, agentId: turn.agentId },
    { env: process.env, cwd: process.cwd(), assertCurrent: params.assertCurrent },
    async (sandbox) => {
      const capabilityProfile = await prepareConversationCapabilityProfile({
        ...turn,
        sandboxSessionKey,
        sessionKey: sandboxSessionKey,
        runSessionKey: turn.sessionKey,
        agentId: turn.sandboxAgentId ?? turn.agentId,
        modelProvider: provider,
        modelId,
        sandboxToolPolicy: sandbox.sandboxed
          ? resolveSandboxToolPolicyForAgent(turn.config, sandbox.classificationAgentId, {
              containedToolNames: params.computerAvailable ? ["computer"] : [],
            })
          : undefined,
        runtimeToolAllowlist: toolGrantNames(turn.toolsAllow),
        inheritRuntimeToolAllowlist: true,
      });
      if (capabilityProfile.policy.delegatedToolPolicy) {
        throw new Error(
          "Worker execution cannot enforce a delegated tool grant. Run this session locally.",
        );
      }
      const contextWindow =
        resolveContextTokensForModel({
          cfg: turn.config ?? {},
          provider,
          model: modelId,
          allowAsyncLoad: false,
        }) ?? DEFAULT_CONTEXT_TOKENS;
      const corePolicy = prepareCoreToolPolicy({
        ...turn,
        agentId: capabilityProfile.policy.agentId,
        sessionPermissionPolicy: turn.permissionMode
          ? { mode: turn.permissionMode, root: turn.workspaceDir }
          : undefined,
        modelProvider: provider,
        modelId,
        modelContextWindowTokens: Math.min(contextWindow, turn.contextTokenBudget ?? contextWindow),
      });
      const defaults = await resolvePreparedExecDefaultsAsync(
        prepareExecDefaults(
          {
            ...turn,
            cfg: turn.config,
            sessionEntry: turn.execSession,
            sessionKey: sandboxSessionKey,
          },
          sandbox,
        ),
        loadExecApprovalsReadOnlyAsync,
      );
      const policy = projectEffectiveExecPolicy({
        base: { ...defaults, host: defaults.effectiveHost },
        permissionPolicy: turn.permissionMode ? { mode: turn.permissionMode } : undefined,
        scheduledExecTarget: turn.scheduledToolPolicy?.execTarget,
        modelExecCeilings: resolveModelExecCeilings({
          cfg: turn.config,
          agentId: capabilityProfile.policy.agentId,
          modelProvider: provider,
          modelId,
        }),
      });
      const execUnavailable = defaults.effectiveHost !== "gateway";
      const { effectiveHost: host, security, node: configuredNode } = defaults;
      const node = configuredNode?.trim();
      const { strictInlineEval, backgroundMs, timeoutSec, cleanupMs, configuredPathPrepend } =
        resolveExecToolConfig({
          cfg: turn.config,
          agentId: params.placement.agentId,
        });
      const pathPrepend = normalizePathPrepend(configuredPathPrepend);
      const execDefaults = {
        ...(backgroundMs !== undefined ? { backgroundMs } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        ...(cleanupMs !== undefined ? { cleanupMs } : {}),
        ...(pathPrepend.length ? { pathPrepend } : {}),
      };
      const exec: NonNullable<WorkerToolAuthority["exec"]> = {
        ...(policy.mode !== undefined ? { mode: policy.mode } : {}),
        ...(strictInlineEval !== undefined ? { strictInlineEval } : {}),
        security: policy.security ?? security,
        ask: policy.ask ?? defaults.ask,
        safeBins: [],
        ...(host === "node" ? { host, ...(node ? { node } : {}) } : { host }),
      };
      if (execUnavailable) {
        const hostSource =
          sandbox.sandboxRequired || turn.execSession?.sandbox === "required"
            ? "required session sandbox"
            : turn.execOverrides?.host
              ? "turn override"
              : turn.execSession?.execHost
                ? "session override"
                : turn.config?.agents?.entries?.[turn.agentId ?? params.placement.agentId]?.tools
                      ?.exec?.host
                  ? "agent tools.exec.host"
                  : turn.config?.tools?.exec?.host
                    ? "global tools.exec.host"
                    : "default tools.exec.host=auto";
        logWarn(
          `Worker exec/process withheld: effective exec host "${host}" from ${hostSource} is unavailable in hosted sessions. ` +
            'If this session doesn’t require sandboxing, set tools.exec.host="gateway" for this agent, use "auto" without sandboxing, or send /exec host=gateway in this hosted session. ' +
            "Move sessions that require sandboxing back to the Gateway.",
        );
      }
      const { modelProfile } = prepareCandidateModelProfile({
        config: turn.config,
        agentId: params.placement.agentId,
        provider,
        modelId,
        wireModelId: params.model?.id,
        selectedModel: params.model,
        modelParams: params.model?.params,
        runtime: OPENCLAW_AGENT_RUNTIME_ID,
        policy: resolveProviderModelProfilePolicy({
          provider,
          runtimeHandle: getModelProviderRuntimePluginHandle(params.model),
        }),
        previous: turn.preparedModelProfile,
      });
      const presentation = prepareAgentToolSurfacePresentation({
        ...turn,
        toolsAllow: toolGrantNames(turn.toolsAllow),
        ...(isExactToolGrant(turn.toolsAllow) && {
          codeModeOverride: false,
          disableToolSearch: true,
        }),
        runtimePlan: { modelProfile },
        agentId: params.placement.agentId,
        sessionKey: turn.sandboxSessionKey ?? params.placement.sessionKey,
        model: params.model,
        modelProvider: provider,
        modelId,
        toolsEnabled: supportsModelTools(params.model ?? {}),
        forceDirectMessageTool: messageToolOwnsVisibleReply(turn),
        isRawModelRun: turn.modelRun === true || turn.promptMode === "none",
      });
      if (presentation.codeMode.enabled && presentation.codeMode.executor !== "node") {
        resolvePluginCodeModeExecutor(presentation.codeMode.executor, turn.config, {
          portableWorker: true,
        });
      }
      const installedSkills = prepareInstalledSkillCatalog({
        snapshot: turn.skillsSnapshot,
        workspaceDir: turn.bootstrapWorkspaceDir ?? turn.workspaceDir,
        assertCurrent: params.assertCurrent,
        instructionDelivery: "forwarded",
      });
      presentation.skills = installedSkills.map(({ name, description, location }) => ({
        name,
        description,
        location,
      }));
      return {
        modelProfile,
        capabilityProfile,
        policy: Object.keys(execDefaults).length ? { ...corePolicy, execDefaults } : corePolicy,
        exec,
        execUnavailable,
        presentation,
        installedSkills,
      };
    },
  );
}
