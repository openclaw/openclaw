import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveCodexAppServerPreparedAuthHandoff } from "./auth-bridge.js";
import type { CodexAppServerPreparedAuth } from "./auth-types.js";
import { resolveCodexBoundedTurnIsolation } from "./bounded-turn-isolation.js";
import {
  runBoundedCodexAppServerTurn,
  type CodexBoundedSubscriptionRoute,
  type CodexBoundedTurnOptions,
} from "./bounded-turn.js";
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
  let subscriptionRoute: CodexBoundedSubscriptionRoute | undefined;
  const noLimits =
    params.streamParamsMode !== "preferred" &&
    params.streamParams?.maxTokens === undefined &&
    params.streamParams?.temperature === undefined;
  const assertNative = params.assertNativeInferenceAllowedWithoutRelay;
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
    const route = authorization.plan.modelRoute;
    authRequirement = route?.authRequirement;
    modelId = route?.modelId ?? modelId;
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
    if (
      authorization.plan.forwardedAuthProfileId &&
      (handoff.preparedAuth?.kind === "profile"
        ? handoff.preparedAuth.profileId
        : handoff.authProfileId) !== authorization.plan.forwardedAuthProfileId
    ) {
      throw new Error("Codex did not apply the forwarded profile to the current native client.");
    }
    if (route?.authRequirement === "subscription" && route.baseUrl) {
      subscriptionRoute = {
        subscriptionBaseUrl: route.baseUrl,
        ...(noLimits ? { preparedNoLimits: true } : {}),
        forwardedProfileId: authorization.plan.forwardedAuthProfileId,
        assertNativeInferenceAllowedWithoutRelay:
          handoff.nativeAuthProfile &&
          route.provider === "openai" &&
          route.provider === params.provider &&
          route.api === "openai-chatgpt-responses" &&
          route.requestTransportOverrides === "none" &&
          assertNative
            ? () => assertNative(noLimits ? "no-limits" : undefined)
            : undefined,
      };
    }
    preparedAuth = handoff.preparedAuth;
    profile = preparedAuth ? undefined : handoff.authProfileId;
    if (homeScope === "agent") {
      baseUrl = authorization.plan.modelRoute?.baseUrl;
    }
  }
  params.assertCurrent?.();
  const outputSchema = isJsonObject(params.outputSchema) ? params.outputSchema : undefined;
  const streamParams =
    params.streamParamsMode === "preferred" && isCodexResponsesOAuth(preparedAuth)
      ? undefined
      : params.streamParams;
  const hasStreamParams =
    streamParams?.maxTokens !== undefined || streamParams?.temperature !== undefined;
  if (hasStreamParams && isCodexResponsesOAuth(preparedAuth)) {
    throw new Error(
      "ChatGPT token sharing does not support explicit token or temperature limits; select an API-key model.",
    );
  }
  if (subscriptionRoute && hasStreamParams && params.streamParamsMode !== "preferred") {
    subscriptionRoute.assertNativeInferenceAllowedWithoutRelay = undefined;
  }
  const isolation = resolveCodexBoundedTurnIsolation(options);
  if (authRequirement === "api-key" && !baseUrl) {
    throw new Error("Codex native isolated completion requires its prepared Responses endpoint.");
  }
  if (authRequirement === "api-key" && isolation !== "private-stdio") {
    throw new Error(
      "Prepared Codex API routes require a private stdio app-server; no direct fallback was attempted.",
    );
  }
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
    inferenceRoute: subscriptionRoute ?? "required",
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
