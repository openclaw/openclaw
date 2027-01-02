import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../../plugins/hook-agent-context.js";
import type { PluginHookAgentContext } from "../../plugins/hook-agent-context.types.js";
import type { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { MemoryAudience } from "../../plugins/memory-provider-types.js";
import type { ProjectMemoryBudget } from "../../plugins/project-memory-budget.js";
import { buildPromptBuildDropResult } from "../../plugins/prompt-build-drop.js";
import { resolveAdmittedRunActiveAssertion } from "../admitted-run-context.js";
import { buildAgentHookMemoryAudienceFields } from "../harness/hook-context.js";
import { cliBackendLog } from "./log.js";
import { resolveCliMcpMemoryAudience } from "./mcp-memory-audience.js";
import { admitCliRunParams } from "./run-admission.js";
import { startCliPromptHook } from "./turn-admission.js";
import type { RunCliAgentParams } from "./types.js";

type HookRunner = NonNullable<ReturnType<typeof getGlobalHookRunner>>;

type CliTurnMemoryAudience = {
  memoryAudience?: MemoryAudience;
  forGrant: (sessionKey: string) => Promise<{ memoryAudience?: MemoryAudience }>;
};

export async function prepareCliTurnHookContext(
  run: RunCliAgentParams,
  facts: {
    agentId: string;
    workspaceDir: string;
    modelId: string;
    contextTokenBudget: number;
    skip: boolean;
    resources: DisposableStack;
  },
) {
  const turnAudience = await resolveCliTurnMemoryAudience(run, facts);
  const { requesterDeviceId, execRequestOwners } = buildAgentHookContextIdentityFields(run);
  return {
    turnAudience,
    promptBuildHookContext: {
      runId: run.runId,
      agentId: facts.agentId,
      sessionKey: run.sessionKey,
      sessionId: run.sessionId,
      workspaceDir: facts.workspaceDir,
      modelProviderId: run.provider,
      modelId: facts.modelId,
      contextTokenBudget: facts.contextTokenBudget,
      trigger: run.trigger,
      inputProvenance: run.inputProvenance,
      ...buildAgentHookMemoryAudienceFields(turnAudience.memoryAudience, run.sessionKey),
      ...buildAgentHookContextChannelFields(run),
      ...(requesterDeviceId ? { requesterDeviceId } : {}),
      ...(execRequestOwners ? { execRequestOwners } : {}),
    },
  };
}

async function resolveCliTurnMemoryAudience(
  run: RunCliAgentParams,
  options: { agentId: string; skip: boolean; resources: DisposableStack },
): Promise<CliTurnMemoryAudience> {
  const resolve = async (sessionKey: string) => {
    const admitted = await admitCliRunParams(run, options.agentId);
    const { memoryAudience, release } = await resolveCliMcpMemoryAudience(admitted, {
      agentId: options.agentId,
      sessionKey,
    });
    options.resources.defer(release);
    return { memoryAudience };
  };
  const sessionKey = run.sessionKey;
  const own = options.skip || !sessionKey ? undefined : await resolve(sessionKey);
  return {
    memoryAudience: own?.memoryAudience,
    forGrant: async (grantSessionKey) =>
      own && grantSessionKey === sessionKey ? own : await resolve(grantSessionKey),
  };
}

export async function runCliAuthorizedPromptBuild(params: {
  hookRunner: HookRunner | null | undefined;
  admitted: Awaited<ReturnType<typeof admitCliRunParams>>;
  toolAuthorityFingerprint: string | undefined;
  hookCtx: PluginHookAgentContext;
  projectMemoryBudget?: ProjectMemoryBudget;
  messages: () => Promise<unknown[]>;
  activeToolNames: readonly string[];
  invalidatedReason?: string;
  nativeSessionId?: string;
  history: { replayed: boolean; gapNotice: boolean };
}) {
  const { hookRunner, toolAuthorityFingerprint, admitted } = params;
  const assertHostActive =
    hookRunner && toolAuthorityFingerprint
      ? resolveAdmittedRunActiveAssertion(admitted.admittedRunContext, admitted.abortSignal)
      : undefined;
  if (!hookRunner || !toolAuthorityFingerprint || !assertHostActive) {
    return undefined;
  }
  const { invalidatedReason } = params;
  const messages = await params.messages().catch((error: unknown) => {
    cliBackendLog.warn(`authorized cli prompt-build hook preparation failed: ${String(error)}`);
    return undefined;
  });
  if (!messages) {
    return undefined;
  }
  if (
    (admitted.beforePrompt || admitted.onCommandStart || admitted.replyOperation) &&
    hookRunner.hasAuthorizedPromptBuildHooks(params.hookCtx)
  ) {
    await startCliPromptHook(admitted);
    assertHostActive();
  }
  try {
    return await hookRunner.runAuthorizedPromptBuild(
      {
        prompt: admitted.prompt,
        messages,
        continuity: {
          state: invalidatedReason ? "invalidated" : params.nativeSessionId ? "resumed" : "fresh",
          ...(invalidatedReason ? { invalidatedReason } : {}),
          history: params.history.replayed
            ? "included"
            : params.history.gapNotice
              ? "withheld"
              : "none",
        },
      },
      params.hookCtx,
      {
        toolAuthorityFingerprint,
        activeToolNames: params.activeToolNames,
        assertHostActive,
        projectMemoryBudget: params.projectMemoryBudget,
      },
    );
  } catch (error) {
    cliBackendLog.warn(`authorized CLI prompt-build hook failed: ${String(error)}`);
    // This prepared run continues, so the lost contribution has to be visible in the prompt it
    // continues with. A rejection here is dispatch-level and never reaches
    // runAuthorizedPromptBuild's per-handler drop collector.
    return buildPromptBuildDropResult([{ reason: "dispatch-failed" }]);
  }
}
