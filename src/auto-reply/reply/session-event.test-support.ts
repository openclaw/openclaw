import { expectDefined } from "@openclaw/normalization-core/expect";
import type { TestContext } from "vitest";
import { withPreparedEmbeddedGatewayTools } from "../../agents/embedded-agent-runner/run/attempt-gateway-tools.js";
import {
  applyEmbeddedAttemptToolsAllow,
  resolveEmbeddedAttemptToolConstructionPlan,
} from "../../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { buildEmbeddedAttemptToolRunContext } from "../../agents/embedded-agent-runner/run/attempt-tool-run-context.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { createEmbeddedRunProgressController } from "../../agents/embedded-agent-runner/run/progress-controller.js";
import { createAgentHarnessHostCapabilities } from "../../agents/harness/host-capability.js";
import { resolveAttemptWorkspaceSandbox } from "../../agents/workspace-sandbox.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { recordSessionStateEventAsync } from "../../sessions/session-state-events.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createReplyAgentDefaults } from "./get-reply-config.test-support.js";

export async function configureEventState(
  state: OpenClawTestState,
  overrides: Partial<OpenClawConfig> = {},
) {
  const config: OpenClawConfig = {
    agents: {
      entries: { main: { workspace: state.workspaceDir } },
      defaults: createReplyAgentDefaults(state.workspaceDir),
    },
    plugins: { enabled: false },
    skills: { load: { watch: false } },
    ...overrides,
  };
  setRuntimeConfigSnapshot(config);
  await state.writeConfig(config);
  openOpenClawStateDatabase();
  return config;
}

export async function recordWatchEvents(child: string, sessionId: string) {
  const input = {
    sessionKey: child,
    sessionId,
    agentId: "main",
    kind: "human_direct_message" as const,
    actorType: "human" as const,
    summary: "Other actor changed the watched session",
    watcherSessionKeys: [],
  };
  return {
    child,
    frozen: expectDefined(await recordSessionStateEventAsync(input), "frozen event"),
    newer: expectDefined(await recordSessionStateEventAsync(input), "newer event"),
  };
}

export async function startEmbeddedTurn(params: RunEmbeddedAgentParams, label: string) {
  const admission = expectDefined(params.preparedRunAdmission, label);
  const context = await admission.admit("gateway", params.runId);
  params.onExecutionPhase?.({ phase: "model_call_started" });
  await params.onExecutionStarted?.();
  await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
  return context;
}

export function runEventFixture(
  label: string,
  onTestFinished: TestContext["onTestFinished"],
  run: (state: OpenClawTestState) => Promise<void>,
) {
  const work = withOpenClawTestState({ label, env: { OPENCLAW_TEST_FAST: "0" } }, run);
  // Cancellation must settle the state owner even when the test body times out.
  onTestFinished(async () => {
    await Promise.allSettled([work]);
  });
  return work;
}

export function buildEventToolRunContext(params: RunEmbeddedAgentParams) {
  return buildEmbeddedAttemptToolRunContext({
    ...params,
    fastMode: createEmbeddedRunProgressController({
      attempt: params,
      startedAtMs: Date.now(),
      noteLaneTaskProgress: () => {},
    }).resolveAttemptFastModeParam(),
    model:
      params.provider && params.model ? { provider: params.provider, id: params.model } : undefined,
  });
}

/** Admits an event turn and opens its real managed tool host; only the model is synthetic. */
export async function openEventToolHost(
  params: RunEmbeddedAgentParams,
  label: string,
  options: { includeOpenClawTools?: boolean } = {},
) {
  const admittedRunContext = await startEmbeddedTurn(params, label);
  return withPreparedEmbeddedGatewayTools(
    {
      ...params,
      admittedRunContext,
      agentId: expectDefined(params.agentId, "event agent"),
      sessionKey: expectDefined(params.sessionKey, "event session"),
      agentHarnessId: "openclaw",
    },
    async () => {
      const workspace = await resolveAttemptWorkspaceSandbox({ ...params, admittedRunContext });
      const host = createAgentHarnessHostCapabilities({
        attempt: {
          admittedRunContext,
          runId: params.runId,
          abortSignal: params.abortSignal,
          config: params.config,
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionTarget: params.sessionTarget,
          permissionMode: params.permissionMode,
          requireWorkspaceOnly: params.requireWorkspaceOnly,
          sessionRoot: workspace.sessionPermissionRoot,
          workspaceDir: params.workspaceDir,
          bootstrapWorkspaceDir: params.bootstrapWorkspaceDir,
          cwd: params.cwd,
          sandboxAgentId: params.sandboxAgentId,
          skillsSnapshot: params.skillsSnapshot,
          toolExecutionAllow: params.toolExecutionAllow,
          toolsAllow: params.toolsAllow,
          runtimePluginToolGrant: params.runtimePluginToolGrant,
          trigger: params.trigger,
          senderIsOwner: params.senderIsOwner,
          messageChannel: params.messageChannel,
          messageProvider: params.messageProvider,
          agentAccountId: params.agentAccountId,
        },
        pluginId: "openclaw",
      });
      const createToolSurface = expectDefined(
        host.capabilities.createToolSurface,
        "managed tool surface",
      );
      const toolRunContext = buildEventToolRunContext(params);
      const construction = resolveEmbeddedAttemptToolConstructionPlan({
        toolsAllow: toolRunContext.runtimeToolAllowlist,
      });
      const tools = applyEmbeddedAttemptToolsAllow(
        createToolSurface({
          ...toolRunContext,
          runId: params.runId,
          config: params.config,
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          workspaceDir: workspace.effectiveWorkspace,
          cwd: workspace.effectiveCwd,
          sessionPermissionPolicy: workspace.sessionPermissionPolicy,
          toolConstructionPlan: {
            ...construction.codingToolConstructionPlan,
            includeShellTools: false,
            includeChannelTools: false,
            includeOpenClawTools: options.includeOpenClawTools === true,
            includePluginTools: false,
          },
        }),
        construction.runtimeToolAllowlist,
      );
      return { admittedRunContext, tools, close: () => host.close() };
    },
  );
}
