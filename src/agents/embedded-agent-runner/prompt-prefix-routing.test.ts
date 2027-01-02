import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import { prepareModelProfilePrompt } from "../model-profile-prompt.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { AuthStorage } from "../sessions/auth-storage.js";
import { ModelRegistry } from "../sessions/model-registry.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { installAttemptPermissionPrompt } from "./run/attempt-permission-prompt.js";
import { prepareEmbeddedAttemptSessionManager } from "./run/attempt-session-prepare.js";
import { resolveAttemptTranscriptPolicy } from "./run/attempt-transcript-policy.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import {
  buildSystemPromptRouteKey,
  clearEmbeddedSessionPromptStates,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  retainEmbeddedSessionPromptState,
} from "./session-prompt-state.js";
import { resolveEmbeddedAgentStream } from "./stream-resolution.js";

const sessionId = "prefix-routing";
const alias = "review-route";
const resolveProfile = prepareOpenClawModelProfiles(
  {
    schemaVersion: 2,
    profiles: [
      {
        apiVersion: "agentprofiles.io/v2",
        kind: "AgentProfile",
        metadata: { namespace: "fixture", name: "review" },
        spec: {
          common: {
            behavior: {
              chat: { prompt: { instructions: { text: "## Review\nCheck the diff." } } },
            },
          },
        },
      },
    ],
    bindings: [],
  },
  { fallbackProfileId: "fixture/review" },
);

registerAgentSessionLoopTestLifecycle();
afterEach(() => clearEmbeddedSessionPromptStates([sessionId]));

async function prepareTurn(
  manager: SessionManager,
  model: EmbeddedRunAttemptParams["model"],
  prompt: string,
  thinkLevel: EmbeddedRunAttemptParams["thinkLevel"],
) {
  const workspaceDir = "/workspace";
  const sessionTarget = {
    agentId: "main",
    sessionId,
    sessionKey: "agent:main:prefix-routing",
    storePath: "",
  };
  const runId = `prefix-turn-${manager.getBranch().length}`;
  const authStorage = AuthStorage.inMemory();
  const attempt: EmbeddedRunAttemptParams = {
    admittedRunContext: createTestAdmittedRunContext(runId),
    runId,
    sessionId,
    sessionKey: sessionTarget.sessionKey,
    sessionFile: "",
    sessionTarget,
    sessionManager: manager,
    workspaceDir,
    prompt,
    thinkLevel,
    timeoutMs: 60_000,
    model,
    modelId: alias,
    provider: model.provider,
    authStorage,
    authProfileStore: { version: 1, profiles: {} },
    modelRegistry: ModelRegistry.inMemory(authStorage),
  };
  const { sessionManager } = await prepareEmbeddedAttemptSessionManager({
    attempt,
    transcriptPolicy: resolveAttemptTranscriptPolicy({
      provider: model.provider,
      modelId: alias,
      runtimePlanModelContext: { workspaceDir, modelApi: model.api, model },
    }),
    agentDir: workspaceDir,
    effectiveCwd: workspaceDir,
    effectiveWorkspace: workspaceDir,
    sessionAgentId: sessionTarget.agentId,
    sessionTarget,
    runAbortSignal: new AbortController().signal,
    assertCurrent: () => {},
    onSessionManagerCreated: () => {},
    resolveActiveContextEnginePluginId: () => undefined,
    withOwnedTranscriptWrite: async (operation) => await operation(),
  });
  return { sessionManager, promptCacheKey: attempt.promptCacheKey };
}

function conversation() {
  const manager = SessionManager.inMemory();
  return async function turn(text: string, wireModel: string, review = false) {
    const model = makeProviderModelFixture<"openai-responses">({
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      id: wireModel,
      reasoning: true,
    });
    const { provider, api, baseUrl } = model;
    const thinkingLevel = review ? "high" : "low";
    const { sessionManager, promptCacheKey } = await prepareTurn(
      manager,
      model,
      text,
      thinkingLevel,
    );
    const guidance =
      review &&
      prepareModelProfilePrompt(
        resolveProfile({
          providerId: provider,
          canonicalModelId: alias,
          wireModelId: model.id,
          runtime: "embedded",
          task: "chat",
        }).resolved,
      ).contribution?.stablePrefix;
    const systemPrompt = guidance ? `Answer concisely.\n\n${guidance}` : "Answer concisely.";
    const { session } = await createTestSession({
      sessionManager,
      model,
      systemPrompt,
      thinkingLevel,
    });
    using lease = retainEmbeddedSessionPromptState(sessionId);
    installAttemptPermissionPrompt({
      activeSession: session,
      attempt: {},
      runAbortSignal: new AbortController().signal,
      setActiveSessionSystemPrompt: (prompt) => {
        session.setBaseSystemPrompt(prompt);
        return prompt;
      },
      prepareSystemPromptUpdate: (fresh) =>
        prepareSessionSystemPrompt({
          state: lease.state,
          entries: manager.getBranch(),
          routeKey: buildSystemPromptRouteKey({
            provider,
            api,
            baseUrl,
            model: alias,
            wireModel: model.id,
          }),
          systemPrompt: fresh,
        }),
    });
    const requests: ReturnType<typeof buildOpenAIResponsesParams>[] = [];
    session.agent.streamFn = resolveEmbeddedAgentStream({
      sessionId,
      model,
      promptCacheKey,
      llmRuntime: defaultLlmRuntime,
      currentStreamFn: session.agent.streamFn,
      providerStreamFn: (activeModel, context, options) => {
        const effort = options?.reasoning;
        if (effort !== "low" && effort !== "high") {
          throw new Error(`Unexpected reasoning: ${effort}`);
        }
        requests.push(
          buildOpenAIResponsesParams(activeModel, context, {
            ...options,
            cacheRetention: "short",
            reasoningEffort: effort,
          }),
        );
        return createAssistantResultStream(createAssistant(activeModel, "Done."));
      },
    }).streamFn;
    await session.prompt(text);
    await persistSessionSystemPrompt(lease.state, (type, data) =>
      manager.appendCustomEntryAsync(type, data),
    );
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests[0], "Responses request");
    expect(request.model).toBe(wireModel);
    expect(request.prompt_cache_key).toMatch(/^openclaw-[0-9a-f]{32}$/);
    return {
      key: request.prompt_cache_key,
      effort: request.reasoning?.effort,
      prefix: snapshotProviderPrefix("openai-responses", request),
    };
  };
}

it("changes the outgoing key once when a fixed alias retargets", async () => {
  const turn = conversation();
  const first = await turn("Start", "gpt-5.4");
  const switched = await turn("Switch", "gpt-5.5");
  expect(switched.key).not.toBe(first.key);
  const warm = await turn("Plan", "gpt-5.5");
  expect(warm.key).toBe(switched.key);
  assertStableProviderPrefix(switched.prefix, warm.prefix, { label: "retargeted alias" });
});

it("admits a profile update and its withdrawal after the corresponding user input", async () => {
  const turn = conversation();
  const model = "gpt-5.5";
  const warm = await turn("Plan", model);
  const review = await turn("Inspect the changes", model, true);
  expect([warm.effort, review.effort]).toEqual(["low", "high"]);
  assertStableProviderPrefix(warm.prefix, review.prefix, { label: "override" });
  expect(review.prefix.history.at(-2)).toContain('"role":"user"');
  expect(review.prefix.history.at(-2)).toContain("Inspect the changes");
  expect(review.prefix.history.at(-1)).toContain('"role":"developer"');
  expect(review.prefix.history.at(-1)).toContain("Check the diff.");
  const cleared = await turn("Finish", model);
  assertStableProviderPrefix(review.prefix, cleared.prefix, { label: "withdrawal" });
  expect(cleared.prefix.history.at(-2)).toContain('"role":"user"');
  expect(cleared.prefix.history.at(-2)).toContain("Finish");
  expect(cleared.prefix.history.at(-1)).toContain('"role":"developer"');
  expect(cleared.prefix.history.at(-1)).toContain("## Review\\n(removed)");
  const next = await turn("Continue", model);
  assertStableProviderPrefix(cleared.prefix, next.prefix, { label: "after withdrawal" });
  expect(next.prefix.history).toHaveLength(cleared.prefix.history.length + 2);
});
