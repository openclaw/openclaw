import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { isPromptCacheRecoveryCandidate } from "../../sessions/prompt-cache-recovery.js";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import { toToolDefinitions } from "../agent-tool-definition-adapter.js";
import { createApplyPatchTool } from "../apply-patch.js";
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
import { createEditTool } from "../sessions/tools/edit.js";
import { createWriteTool } from "../sessions/tools/write.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { installAttemptPermissionPrompt } from "./run/attempt-permission-prompt.js";
import {
  prepareEmbeddedAttemptSessionBoundary,
  prepareEmbeddedAttemptSessionManager,
} from "./run/attempt-session-prepare.js";
import { resolveAttemptTranscriptPolicy } from "./run/attempt-transcript-policy.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import {
  buildSystemPromptRouteKey,
  clearEmbeddedSessionPromptStates,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
  type SystemPromptSeriesStatus,
} from "./session-prompt-state.js";
import { resolveEmbeddedAgentStream } from "./stream-resolution.js";

const parent = "agent:main:prefix";
const child = "agent:main:subagent:prefix";
const initialModel = "gpt-5.4";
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
afterEach(() => clearEmbeddedSessionPromptStates([parent, child]));

async function prepareTurn(
  manager: SessionManager,
  model: EmbeddedRunAttemptParams["model"],
  sessionId: string,
  modelId: string,
  prompt: string,
  thinkLevel: EmbeddedRunAttemptParams["thinkLevel"],
) {
  const workspaceDir = "/workspace";
  const sessionTarget = {
    agentId: "main",
    sessionId,
    sessionKey: sessionId,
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
    modelId,
    provider: model.provider,
    authStorage,
    authProfileStore: { version: 1, profiles: {} },
    modelRegistry: ModelRegistry.inMemory(authStorage),
  };
  const prepared = await prepareEmbeddedAttemptSessionManager({
    attempt,
    transcriptPolicy: resolveAttemptTranscriptPolicy({
      provider: model.provider,
      modelId,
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
  return { ...prepared, attempt };
}

function conversation(sessionId = parent) {
  const manager = SessionManager.inMemory();
  async function turn(
    text: string,
    options: {
      selected?: string;
      wire?: string;
      editDescription?: string;
      editor?: "apply_patch" | "edit_write";
      instructions?: string;
      review?: boolean;
    } = {},
  ) {
    const {
      selected = initialModel,
      wire = selected,
      editor = "apply_patch",
      instructions = "Answer concisely.",
      review = false,
    } = options;
    const model = makeProviderModelFixture<"openai-responses">({
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      id: wire,
      promptCacheKeyScope: "session",
      reasoning: true,
    });
    const { provider, api, baseUrl } = model;
    const thinkingLevel = review ? "high" : "low";
    const { sessionManager, attempt, userMessageBoundary } = await prepareTurn(
      manager,
      model,
      sessionId,
      selected,
      text,
      thinkingLevel,
    );
    const guidance =
      review &&
      prepareModelProfilePrompt(
        resolveProfile({
          providerId: provider,
          canonicalModelId: selected,
          wireModelId: model.id,
          runtime: "embedded",
          task: "chat",
        }).resolved,
      ).contribution?.stablePrefix;
    const systemPrompt = guidance ? `${instructions}\n\n${guidance}` : instructions;
    using lease = retainEmbeddedSessionPromptState(sessionId);
    const scope = {
      state: lease.state,
      entries: manager.getBranch(),
      routeKey: buildSystemPromptRouteKey({
        provider,
        api,
        baseUrl,
        model: selected,
        wireModel: wire,
      }),
    };
    const edit = createEditTool(process.cwd());
    const tools = prepareSessionToolSurface({
      ...scope,
      toolPolicy: editor,
      tools:
        editor === "apply_patch"
          ? [createApplyPatchTool()]
          : [
              { ...edit, description: options.editDescription ?? edit.description },
              createWriteTool(process.cwd()),
            ],
    });
    const { session } = await createTestSession({
      sessionManager,
      model,
      systemPrompt,
      thinkingLevel,
      customTools: toToolDefinitions(tools),
    });
    const setActiveSessionSystemPrompt = (prompt: string) => {
      session.setBaseSystemPrompt(prompt);
      return prompt;
    };
    await prepareEmbeddedAttemptSessionBoundary({
      ...userMessageBoundary,
      activeSession: session,
      attempt,
      sessionManager,
      isRawModelRun: false,
      setActiveSessionSystemPrompt,
    });
    let status: SystemPromptSeriesStatus | undefined;
    installAttemptPermissionPrompt({
      activeSession: session,
      attempt,
      runAbortSignal: new AbortController().signal,
      setActiveSessionSystemPrompt,
      prepareSystemPromptUpdate: (fresh) => {
        const prompt = prepareSessionSystemPrompt({ ...scope, systemPrompt: fresh });
        status = prompt.seriesStatus;
        return prompt;
      },
    });
    const requests: ReturnType<typeof buildOpenAIResponsesParams>[] = [];
    session.agent.streamFn = resolveEmbeddedAgentStream({
      sessionId,
      model,
      promptCacheKey: attempt.promptCacheKey,
      llmRuntime: defaultLlmRuntime,
      currentStreamFn: session.agent.streamFn,
      providerStreamFn: (activeModel, context, streamOptions) => {
        const effort = streamOptions?.reasoning;
        if (effort !== "low" && effort !== "high") {
          throw new Error(`Unexpected reasoning: ${effort}`);
        }
        requests.push(
          buildOpenAIResponsesParams(activeModel, context, {
            ...streamOptions,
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
    expect(request.model).toBe(wire);
    expect(request.prompt_cache_key).toMatch(/^openclaw-[0-9a-f]{32}$/);
    const userEntry = manager
      .getBranch()
      .findLast((entry) => entry.type === "message" && entry.message.role === "user");
    return {
      entry: expectDefined(userEntry, "user entry").id,
      status,
      key: request.prompt_cache_key,
      effort: request.reasoning?.effort,
      prefix: snapshotProviderPrefix("openai-responses", request),
    };
  }
  return { manager, turn };
}

it("changes the outgoing key once when a fixed alias retargets", async () => {
  const { turn } = conversation();
  const first = await turn("Start", { selected: alias, wire: "gpt-5.4" });
  const switched = await turn("Switch", { selected: alias, wire: "gpt-5.5" });
  expect(switched.key).not.toBe(first.key);
  const warm = await turn("Plan", { selected: alias, wire: "gpt-5.5" });
  expect(warm.key).toBe(switched.key);
  assertStableProviderPrefix(switched.prefix, warm.prefix, { label: "retargeted alias" });
});

it("admits a profile update and its withdrawal after the corresponding user input", async () => {
  const { turn } = conversation();
  const model = { selected: "gpt-5.5" };
  const warm = await turn("Plan", model);
  const review = await turn("Inspect the changes", { ...model, review: true });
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
describe("Responses prompt prefix across embedded turns", () => {
  it("reuses every previously sent byte as the transcript grows", async () => {
    const { turn } = conversation();
    let previous = await turn("Review café 🦊");
    expect(previous.prefix.system).toContain("Answer concisely.");
    expect(previous.prefix.tools).toContain("apply_patch");
    expect(previous.prefix.history.at(-1)).toContain("Review café 🦊");
    for (const text of ["Explain", "Summarize"]) {
      const next = await turn(text);
      expect(next.status).toBe("pinned");
      assertStableProviderPrefix(previous.prefix, next.prefix, { label: text });
      expect(next.prefix.history).toHaveLength(previous.prefix.history.length + 2);
      previous = next;
    }
  });

  it.each([
    { selected: "gpt-5.5", reason: "model" },
    { selected: "alias", reason: "wireModel" },
  ])("restarts once when the $reason changes", async ({ selected, reason }) => {
    const { turn } = conversation();
    await turn("Start", {
      selected: reason === "model" ? initialModel : selected,
      wire: initialModel,
    });
    const route = { selected, wire: "gpt-5.5", instructions: "Use the new route." };
    const switched = await turn("Switch", route);
    expect(switched.status).toBe(`restarted:route:${reason}`);
    expect(switched.prefix.system).toContain(route.instructions);
    const warm = await turn("Continue", route);
    expect(warm.status).toBe("pinned");
    assertStableProviderPrefix(switched.prefix, warm.prefix, { label: reason });
  });

  it("replaces only the editor schemas when tool policy changes", async () => {
    const { turn } = conversation();
    const patch = await turn("Patch");
    const edit = await turn("Edit", { editor: "edit_write" });
    expect(patch.prefix.tools).toContain('"name":"apply_patch"');
    expect(edit.prefix.tools).not.toContain("apply_patch");
    for (const name of ["edit", "write"]) {
      expect(edit.prefix.tools).toContain(`"name":"${name}"`);
    }
    expect(edit.prefix.system).toBe(patch.prefix.system);
    expect(edit.prefix.cacheKey).toBe(patch.prefix.cacheKey);
    expect(edit.prefix.history.slice(0, patch.prefix.history.length)).toEqual(patch.prefix.history);
    const warm = await turn("Write", {
      editor: "edit_write",
      editDescription: "Changed on the warm turn.",
    });
    assertStableProviderPrefix(edit.prefix, warm.prefix, { label: "new editor" });
  });

  it("re-warms on the summary and retained tail after compaction", async () => {
    const { turn, manager } = conversation();
    await turn("Discard this turn");
    const kept = await turn("Keep this turn");
    await manager.appendCompactionAsync("Summary of earlier work", kept.entry, 8000);
    const compacted = await turn("Resume");
    expect(compacted.status).toBe("restarted:history");
    const history = compacted.prefix.history.join("");
    expect(history).toContain("Summary of earlier work");
    expect(history).toContain("Keep this turn");
    expect(history).not.toContain("Discard this turn");
    const warm = await turn("Next");
    expect(warm.status).toBe("pinned");
    assertStableProviderPrefix(compacted.prefix, warm.prefix, { label: "post-compaction" });
  });

  it("starts a separate session-scoped child prefix without evicting the parent", async () => {
    const main = conversation();
    const worker = conversation(child);
    const first = await main.turn("Parent task");
    const task = await worker.turn("Child task", { instructions: "Work independently." });
    expect(task.status).toBe("restarted:new");
    expect(task.prefix.system).toContain("Work independently.");
    expect(task.key).not.toBe(first.key);
    expect(task.prefix.history.join("")).not.toContain("Parent task");
    const resumed = await main.turn("Continue");
    assertStableProviderPrefix(first.prefix, resumed.prefix, { label: "parent resumed" });
    expect(resumed.prefix.history.join("")).not.toContain("Child task");
  });
});

it("excludes a recently active child from recovery while keeping its parent eligible", () => {
  const entry = { sessionId: "active", updatedAt: 1000, lastActivityAt: 1000 };
  expect(isPromptCacheRecoveryCandidate(parent, entry, 1001)).toBe(false);
  expect(isPromptCacheRecoveryCandidate(parent, entry, 900)).toBe(true);
  expect(isPromptCacheRecoveryCandidate(child, entry, 900)).toBe(false);
});
