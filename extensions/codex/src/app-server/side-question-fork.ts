import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import type {
  AgentHarnessSideQuestionParamsV2,
  NativeHookRelayEvent,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { buildAgentHookContextChannelFields } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  registerNativeHookRelayForBundledRuntime,
  type NativeHookRelayCommandPlan,
} from "openclaw/plugin-sdk/native-hook-relay-runtime";
import {
  CODEX_SIDE_QUESTION_NEEDS_TURN,
  requireCodexThreadForkSettings,
} from "./client-fork-settings.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import {
  getCodexInferenceThread,
  getCodexInferenceThreadQualification,
} from "./inference-routing.js";
import {
  buildCodexNativeHookRelayConfig,
  buildCodexNativeHookRelayDisabledConfig,
  resolveCodexNativeHookRelayTtlMs,
} from "./native-hook-relay.js";
import type { CodexNativeToolNames } from "./native-model-input-tools.js";
import type { ParentRegistrationHandle } from "./native-subagent-monitor-types.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import {
  isJsonObject,
  type CodexThreadForkParams,
  type JsonObject,
  type JsonValue,
} from "./protocol.js";
import { isMissingCodexParentThreadError } from "./rpc-error.js";
import type { CodexRunAttemptOptions } from "./run-attempt-types.js";
import {
  getLeasedSharedCodexAppServerClient,
  retainSharedCodexAppServerClientByInstanceId,
  type CodexAppServerClientOptions,
} from "./shared-client.js";
import {
  assertCodexManagedRequirementsDoNotOverrideToolPolicy,
  CodexManagedPolicyConflictError,
  attestCodexRestrictedToolSurfaceMcpServersDisabled,
  buildCodexRestrictedToolConfigPatch,
  readCodexInheritedMcpServerNames,
} from "./thread-requests.js";
import { buildCodexUserInput } from "./user-input.js";

export const DENIED_DYNAMIC_TOOL_RESPONSE: JsonValue = {
  success: false,
  contentItems: [{ type: "inputText", text: "Tool calls are denied for this side question." }],
};

type SideQuestionRelayPreparation = NativeHookRelayCommandPlan & {
  prepareInvocation: () => Promise<void>;
};

export async function prepareCodexSideQuestionRelay(params: {
  relay: SideQuestionRelayPreparation | undefined;
  nativeToolNames: CodexNativeToolNames;
  events: readonly NativeHookRelayEvent[];
  options: CodexRunAttemptOptions["nativeHookRelay"];
  assertCurrent: () => void;
}) {
  await params.relay?.prepareInvocation();
  params.assertCurrent();
  return params.relay
    ? buildCodexNativeHookRelayConfig({
        relay: params.relay,
        nativeToolNames: params.nativeToolNames,
        events: params.events,
        hookTimeoutSec: params.options?.hookTimeoutSec,
        clearOmittedEvents: true,
      })
    : params.options?.enabled === false
      ? buildCodexNativeHookRelayDisabledConfig()
      : undefined;
}

export function registerCodexSideQuestionRelay(
  params: {
    denyToolCalls: boolean;
    appServer: CodexAppServerRuntimeOptions;
    options: CodexRunAttemptOptions["nativeHookRelay"];
    sideParams: AgentHarnessSideQuestionParamsV2;
    agentId: string | undefined;
    completionTimeoutMs: number;
  },
  registration: Omit<
    Parameters<typeof registerNativeHookRelayForBundledRuntime>[0],
    | "provider"
    | "requirePreToolUse"
    | "ttlMs"
    | "command"
    | "agentId"
    | "sessionId"
    | "sessionKey"
    | "config"
    | "channelId"
  >,
) {
  if (params.denyToolCalls || !params.options || params.options.enabled === false) {
    return undefined;
  }
  const sideParams = params.sideParams;
  const channelId = buildAgentHookContextChannelFields({
    sessionKey: sideParams.sessionKey,
    messageChannel: sideParams.messageChannel,
    messageProvider: sideParams.messageProvider,
    currentChannelId: sideParams.currentChannelId,
  }).channelId;
  return registerNativeHookRelayForBundledRuntime({
    ...registration,
    provider: "codex",
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionId: sideParams.sessionId,
    ...(sideParams.sessionKey ? { sessionKey: sideParams.sessionKey } : {}),
    ...(sideParams.cfg ? { config: sideParams.cfg } : {}),
    ...(channelId ? { channelId } : {}),
    requirePreToolUse: false,
    ttlMs: resolveCodexNativeHookRelayTtlMs({
      explicitTtlMs: params.options.ttlMs,
      attemptTimeoutMs: params.completionTimeoutMs,
      startupTimeoutMs: params.appServer.requestTimeoutMs * 2,
      turnStartTimeoutMs: params.appServer.requestTimeoutMs,
    }),
    command: { timeoutMs: params.options.gatewayTimeoutMs },
  });
}

/** Advisor recognizes this wording and records a skipped review. */
export const CODEX_SIDE_QUESTION_TOOL_POLICY_REFUSAL =
  "Codex-native /btw side-question mode is unavailable because the effective tool policy restricts Codex native tools for this session.";

/** A policy or setup refusal, which callers report as a skip instead of a failure. */
export class CodexSideQuestionUnavailableError extends AgentHarnessPreflightError {
  override readonly code = "SIDE_QUESTION_UNAVAILABLE";
}

export class CodexSideQuestionSourceError extends Error {
  constructor(
    readonly code: "CODEX_SIDE_QUESTION_NO_CONTEXT" | "CODEX_SIDE_QUESTION_SOURCE_CHANGED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  static missing(cause?: unknown): CodexSideQuestionSourceError {
    return new CodexSideQuestionSourceError(
      "CODEX_SIDE_QUESTION_NO_CONTEXT",
      "Codex /btw needs an active Codex thread. Send a normal message first, then try /btw again.",
      { cause },
    );
  }
}

export async function acquireCodexSideQuestionClient(
  denyToolCalls: boolean,
  parentClientId: string | undefined,
  clientOptions: CodexAppServerClientOptions,
) {
  const parentLease = denyToolCalls
    ? await retainSharedCodexAppServerClientByInstanceId(parentClientId, {
        signal: clientOptions.abandonSignal,
      })
    : undefined;
  if (denyToolCalls && !parentLease) {
    throw new AgentHarnessPreflightError(
      "Cache-parity session fork requires the parent's live Codex client. Send a normal message first.",
      { userMessage: CODEX_SIDE_QUESTION_NEEDS_TURN },
    );
  }
  const client = parentLease?.client ?? (await getLeasedSharedCodexAppServerClient(clientOptions));
  return { client, parentLease };
}

export class CodexSideQuestionFork {
  private readonly settings;
  private inferenceContext: { generation: string; release: () => void } | undefined;
  private modelRegistration: ParentRegistrationHandle | undefined;

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly parentThreadId: string,
  ) {
    this.settings = requireCodexThreadForkSettings(client, parentThreadId);
  }

  async threadParams(fallbackCwd: string, signal?: AbortSignal): Promise<CodexThreadForkParams> {
    const parentConfig = this.settings.thread.config ?? undefined;
    const parentMcpServers = parentConfig?.mcp_servers;
    if (parentMcpServers !== undefined && !isJsonObject(parentMcpServers)) {
      throw new Error("Codex parent thread config has invalid mcp_servers");
    }
    let inheritedMcpServerNames: string[];
    try {
      inheritedMcpServerNames = await readCodexInheritedMcpServerNames(
        this.client,
        this.settings.thread.cwd ?? fallbackCwd,
        signal,
      );
      await assertCodexManagedRequirementsDoNotOverrideToolPolicy(
        this.client,
        { restrictedToolSurface: true, additionalDeniedFeatures: ["sleep_tool"] },
        signal,
      );
    } catch (error) {
      if (!(error instanceof CodexManagedPolicyConflictError)) {
        throw error;
      }
      throw new CodexSideQuestionUnavailableError(
        `${CODEX_SIDE_QUESTION_TOOL_POLICY_REFUSAL} ${error.message}`,
        {
          cause: error,
          userMessage:
            "Codex can't answer side questions here because your administrator's settings conflict with turning tools off. Ask in the chat instead.",
        },
      );
    }
    const config = {
      ...mergeCodexThreadConfigs(
        parentConfig,
        buildCodexRestrictedToolConfigPatch([
          ...Object.keys(parentMcpServers ?? {}),
          ...inheritedMcpServerNames,
        ]),
        // Restricted chats keep this tool; only a tool-free fork turns it off.
        { "features.sleep_tool": false },
      ),
    };
    return {
      ...this.settings.thread,
      config,
      ephemeral: true,
      excludeTurns: true,
    };
  }

  turnParams(threadId: string, params: AgentHarnessSideQuestionParamsV2) {
    return {
      ...this.settings.turn,
      threadId,
      input: buildCodexUserInput(params.question.trim(), params.images),
      environments: [],
      ...(this.inferenceContext
        ? {
            responsesapiClientMetadata: {
              [CODEX_INFERENCE_GENERATION_KEY]: this.inferenceContext.generation,
            },
          }
        : {}),
    };
  }

  async registerChild(
    client: CodexAppServerClient,
    threadId: string,
    threadConfig: JsonObject | undefined,
    hostCapabilities: AgentHarnessSideQuestionParamsV2["hostCapabilities"],
    runAbortController: AbortController,
    assertCurrent: () => void,
    assertCurrentBinding: () => void,
  ) {
    await attestCodexRestrictedToolSurfaceMcpServersDisabled(
      client,
      threadId,
      threadConfig,
      runAbortController.signal,
    );
    const inference = getCodexInferenceThread(client, this.parentThreadId);
    if (inference) {
      this.inferenceContext = await inference.context.fork({
        sourceThreadId: this.parentThreadId,
        threadId,
        signal: runAbortController.signal,
        assertCurrent,
      });
    }
    const modelSource = hostCapabilities.retainSourceAuthority?.();
    try {
      const configurationQualification = getCodexInferenceThreadQualification(
        client,
        this.parentThreadId,
      );
      this.modelRegistration = await codexNativeSubagentMonitorRuntime.register({
        client,
        parentThreadId: threadId,
        modelSource,
        configurationQualification,
        unqualifiedModelExecution: modelSource && !configurationQualification ? true : undefined,
        onUnqualifiedModelCancelled: (reason) => runAbortController.abort(reason),
        assertCurrent,
      });
      await this.modelRegistration.ready;
      assertCurrentBinding();
    } catch (error) {
      modelSource?.release();
      throw error;
    }
  }

  bindTurn(turnId: string, params: AgentHarnessSideQuestionParamsV2, fallbackModel: string) {
    this.modelRegistration?.bindTurn(turnId, {
      nativeModel: {
        provider: this.settings.thread.modelProvider ?? params.provider,
        model: this.settings.turn.model ?? this.settings.thread.model ?? fallbackModel,
      },
      authorizedModel: { provider: params.provider, model: params.model },
    });
  }

  releaseInferenceContext() {
    this.inferenceContext?.release();
  }

  unregisterModel() {
    return this.modelRegistration?.unregister();
  }
}

export async function forkCodexSideThread(
  client: CodexAppServerClient,
  params: CodexThreadForkParams,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  try {
    return await client.request("thread/fork", params, options);
  } catch (error) {
    if (isMissingCodexParentThreadError(error)) {
      throw CodexSideQuestionSourceError.missing(error);
    }
    throw error;
  }
}
