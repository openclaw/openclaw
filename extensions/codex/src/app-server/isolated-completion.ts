import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveCodexAppServerPreparedAuthHandoff } from "./auth-bridge.js";
import type { CodexAppServerPreparedAuth } from "./auth-types.js";
import { resolveCodexBoundedTurnLaunch } from "./bounded-turn-isolation.js";
import { runBoundedCodexAppServerTurn, type CodexBoundedTurnOptions } from "./bounded-turn.js";
import { resolveCodexAppServerHomeScope } from "./config.js";
import { createAttributedCodexAssistantMessage } from "./event-projector-assistant-message.js";
import { assertCodexPassiveTurnItems } from "./protocol-validators.js";
import { isJsonObject } from "./protocol.js";
import { readCodexSupportedReasoningEfforts } from "./reasoning-effort.js";
import { isCodexResponsesOAuth } from "./responses-oauth.js";

type CodexIsolatedCompletionParams = Parameters<
  NonNullable<AgentHarnessV2["runIsolatedCompletionV2"]>
>[0];
type AgentHarnessIsolatedCompletionResult = Awaited<
  ReturnType<NonNullable<AgentHarnessV2["runIsolatedCompletionV2"]>>
>;

export async function runCodexIsolatedCompletion(
  params: CodexIsolatedCompletionParams,
  options: CodexBoundedTurnOptions,
): Promise<AgentHarnessIsolatedCompletionResult> {
  params.assertCurrent?.();
  const authorization = params.authorization;
  const pluginConfig = options.pluginConfig ?? {};
  const homeScope = resolveCodexAppServerHomeScope({ appServer: pluginConfig.appServer });
  let preparedAuth: CodexAppServerPreparedAuth | undefined;
  let profile: string | undefined;
  let baseUrl: string | undefined;
  let authRequirement: "api-key" | "subscription" | undefined;
  let modelId = params.modelId;
  let supportedReasoningEfforts: readonly string[] | undefined;
  if (authorization.owner === "host") {
    const { model, auth } = authorization;
    if (model.api !== "openai-responses" || auth.mode !== "api-key" || !auth.apiKey) {
      throw new Error(
        "Codex native isolated completion requires prepared Responses API-key auth or a harness-owned OAuth profile.",
      );
    }
    if (Object.keys(model.headers ?? {}).length > 0) {
      throw new Error("Codex native isolated completion cannot preserve prepared custom headers.");
    }
    baseUrl = model.baseUrl;
    if (!baseUrl) {
      throw new Error("Codex native isolated completion requires its prepared Responses endpoint.");
    }
    modelId = model.id;
    authRequirement = "api-key";
    preparedAuth = { kind: "api-key", apiKey: auth.apiKey };
    supportedReasoningEfforts = readCodexSupportedReasoningEfforts(model.compat);
  } else {
    authRequirement = authorization.plan.modelRoute?.authRequirement;
    const handoff = await resolveCodexAppServerPreparedAuthHandoff({
      authRequirement,
      authProfileId: authorization.plan.forwardedAuthProfileId,
      authProfileStore: authorization.authProfileStore,
      agentDir: params.agentDir,
      homeScope,
      config: params.config,
      subscriptionProfileRequiredError:
        "Prepared Codex subscription route requires a scoped native OAuth or token profile.",
      subscriptionProfileUnusableError: `Prepared Codex auth profile "${authorization.plan.forwardedAuthProfileId}" is unusable.`,
    });
    preparedAuth = handoff.preparedAuth;
    profile = preparedAuth ? undefined : handoff.authProfileId;
    if (homeScope === "agent") {
      baseUrl = authorization.plan.modelRoute?.baseUrl;
    }
  }
  params.assertCurrent?.();
  const outputSchema = isJsonObject(params.outputSchema) ? params.outputSchema : undefined;
  const { isolation, commandSource } = resolveCodexBoundedTurnLaunch(options);
  // Operator commands cannot own the managed sampling relay. Native subscription turns
  // can run without those defaults; explicit limits and API routes still require it.
  const nativeSubscriptionCommand =
    authRequirement === "subscription" &&
    isolation === "private-stdio" &&
    (commandSource === "config" || commandSource === "env");
  const streamParams =
    params.streamParamsMode === "preferred" &&
    (isCodexResponsesOAuth(preparedAuth) || nativeSubscriptionCommand)
      ? undefined
      : params.streamParams;
  const hasStreamParams =
    streamParams?.maxTokens !== undefined || streamParams?.temperature !== undefined;
  if (hasStreamParams && isCodexResponsesOAuth(preparedAuth)) {
    throw new Error(
      "ChatGPT token sharing does not support explicit token or temperature limits; select an API-key model.",
    );
  }
  if (authRequirement === "api-key" && !baseUrl) {
    throw new Error("Codex native isolated completion requires its prepared Responses endpoint.");
  }
  if (authRequirement === "api-key" && isolation !== "private-stdio") {
    throw new Error(
      "Prepared Codex API routes require a private stdio app-server; no direct fallback was attempted.",
    );
  }
  const launchAdmission =
    params.allowProcessReuse === undefined
      ? undefined
      : params.allowProcessReuse
        ? "no-operator-authority"
        : "operator";
  const result = await runBoundedCodexAppServerTurn({
    config: params.config,
    model: {
      mode: "required",
      id: modelId,
    },
    ...(preparedAuth ? { preparedAuth } : { profile }),
    ...(baseUrl
      ? {
          modelProvider: "openai",
          threadConfig: { openai_base_url: baseUrl },
        }
      : {}),
    authRequirement,
    requireInferenceRoute: authRequirement === "api-key" || hasStreamParams,
    timeoutMs: params.timeoutMs,
    thinkLevel: params.thinkLevel,
    supportedReasoningEfforts,
    streamParams,
    signal: params.abortSignal,
    assertCurrent: params.assertCurrent,
    agentDir: params.agentDir,
    authProfileStore:
      authorization.owner === "harness" ? authorization.authProfileStore : undefined,
    options,
    taskLabel: "isolated completion",
    launchReason: params.purpose,
    launchAdmission,
    privateClientScope: params.allowProcessReuse
      ? [
          params.agentId,
          authorization.owner,
          authorization.owner === "host" ? authorization.auth.profileId : undefined,
          baseUrl,
        ]
      : undefined,
    developerInstructions: params.systemPrompt,
    input: [{ type: "text", text: params.prompt, text_elements: [] }],
    ...(outputSchema ? { outputSchema } : {}),
    requiredModalities: ["text"],
    isolation,
    requireNoExternalCapabilities: true,
    allowEmptyText: params.outputTextPolicy === "strict-visible",
  });
  params.assertCurrent?.();
  assertCodexPassiveTurnItems(result.items, result.submittedInput, "isolated completion", {
    allowManagedHookPrompts: result.managedHooksEnabled,
  });
  return {
    assistant: createAttributedCodexAssistantMessage(
      {
        api: authRequirement === "api-key" ? "openai-responses" : "openai-chatgpt-responses",
        provider: params.provider,
        modelId: result.model,
      },
      result.text,
      { tokenUsage: result.usage, aborted: false, promptError: null },
    ),
  };
}
