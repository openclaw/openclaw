import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { isPromptCacheRecoveryCandidate } from "../../sessions/prompt-cache-recovery.js";
import { createApplyPatchTool } from "../apply-patch.js";
import { prepareModelProfilePrompt } from "../model-profile-prompt.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import { convertToLlm } from "../sessions/messages.js";
import { SessionManager } from "../sessions/session-manager.js";
import { createEditTool } from "../sessions/tools/edit.js";
import { createWriteTool } from "../sessions/tools/write.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { normalizeMessagesForLlmBoundary } from "./run/attempt-llm-boundary.js";
import {
  buildSystemPromptRouteKey,
  clearEmbeddedSessionPromptStates,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
} from "./session-prompt-state.js";

const parent = "agent:main:prefix";
const child = "agent:main:subagent:prefix";
const initialModel = "gpt-5.4";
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

afterEach(() => clearEmbeddedSessionPromptStates([parent, child]));

function conversation(sessionId = parent) {
  const manager = SessionManager.inMemory();
  async function turn(
    text: string,
    options: {
      selected?: string;
      wire?: string;
      effort?: "low" | "high";
      review?: boolean;
      editor?: "apply_patch" | "edit_write";
      instructions?: string;
    } = {},
  ) {
    const {
      selected = initialModel,
      wire = selected,
      effort = "low",
      editor = "apply_patch",
      instructions = "Answer concisely.",
    } = options;
    const model = makeProviderModelFixture<"openai-responses">({
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      id: wire,
      reasoning: true,
    });
    using lease = retainEmbeddedSessionPromptState(sessionId);
    const scope = {
      state: lease.state,
      entries: manager.getBranch(),
      routeKey: buildSystemPromptRouteKey({
        provider: model.provider,
        api: model.api,
        baseUrl: model.baseUrl,
        model: selected,
        wireModel: wire,
      }),
    };
    const tools = prepareSessionToolSurface({
      ...scope,
      toolPolicy: editor,
      tools:
        editor === "apply_patch"
          ? [createApplyPatchTool()]
          : [createEditTool(process.cwd()), createWriteTool(process.cwd())],
    });
    const profile = options.review
      ? resolveProfile({
          providerId: model.provider,
          canonicalModelId: selected,
          wireModelId: wire,
          runtime: "embedded",
          task: "chat",
        })
      : undefined;
    const guidance =
      profile && prepareModelProfilePrompt(profile.resolved).contribution?.stablePrefix;
    const prompt = prepareSessionSystemPrompt({
      ...scope,
      systemPrompt: guidance ? `${instructions}\n\n${guidance}` : instructions,
    });
    const entry = await manager.appendMessageAsync({
      role: "user",
      content: text,
      timestamp: 1000,
    });
    if (prompt.update) {
      await manager.appendMessageAsync(prompt.update);
    }
    const messages = normalizeMessagesForLlmBoundary(manager.buildSessionContext().messages, {
      includeTimestamp: false,
    });
    const request = buildOpenAIResponsesParams(
      model,
      { systemPrompt: prompt.systemPrompt, tools, messages: convertToLlm(messages) },
      { sessionId, cacheRetention: "short", reasoningEffort: effort },
    );
    const prefix = snapshotProviderPrefix("openai-responses", request);
    const user = prefix.history.at(prompt.update ? -2 : -1);
    expect(user).toContain('"role":"user"');
    expect(user).toContain(text);
    if (prompt.update) {
      expect(prefix.history.at(-1)).toContain('"role":"developer"');
    }
    prompt.commit();
    await persistSessionSystemPrompt(lease.state, (type, data) =>
      manager.appendCustomEntryAsync(type, data),
    );
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({
        model: wire,
        content: [{ type: "text", text: "Done." }],
        timestamp: 1001,
      }),
    );
    return {
      prefix,
      status: prompt.seriesStatus,
      effort: request.reasoning?.effort,
      entry: expectDefined(entry, "user entry"),
    };
  }
  return { turn, manager };
}

describe("Responses prompt prefix across embedded turns", () => {
  it("reuses every previously sent byte as the transcript grows", async () => {
    const { turn } = conversation();
    let previous = await turn("Review café 🦊");
    expect(previous.prefix.system).toContain("Answer concisely.");
    expect(previous.prefix.tools).toContain("apply_patch");
    expect(previous.prefix.cacheKey).toContain(parent);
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
    const first = await turn("Start", {
      selected: reason === "model" ? initialModel : selected,
      wire: initialModel,
    });
    const route = { selected, wire: "gpt-5.5", instructions: "Use the new route." };
    const switched = await turn("Switch", route);
    expect(switched.status).toBe(`restarted:route:${reason}`);
    expect(switched.prefix.system).toContain(route.instructions);
    expect(switched.prefix.cacheKey).not.toBe(first.prefix.cacheKey);
    const warm = await turn("Continue", route);
    expect(warm.status).toBe("pinned");
    assertStableProviderPrefix(switched.prefix, warm.prefix, { label: reason });
  });

  it("changes effort and appends profile guidance and its withdrawal without rewriting history", async () => {
    const { turn } = conversation();
    const first = await turn("Plan");
    const review = await turn("Inspect the changes", { effort: "high", review: true });
    expect([first.effort, review.effort]).toEqual(["low", "high"]);
    assertStableProviderPrefix(first.prefix, review.prefix, { label: "override" });
    expect(review.prefix.history.at(-1)).toContain("Check the diff.");
    const cleared = await turn("Finish");
    assertStableProviderPrefix(review.prefix, cleared.prefix, { label: "clear" });
    expect(cleared.prefix.history.at(-1)).toContain("## Review\\n(removed)");
    const next = await turn("Continue");
    assertStableProviderPrefix(cleared.prefix, next.prefix, { label: "after clear" });
    expect(next.prefix.history).toHaveLength(cleared.prefix.history.length + 2);
    expect(next.prefix.history.at(-1)).not.toContain("## Review");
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
    const warm = await turn("Write", { editor: "edit_write" });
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

  it("isolates child history and recovery without evicting the parent prefix", async () => {
    const main = conversation();
    const worker = conversation(child);
    const first = await main.turn("Parent task");
    const task = await worker.turn("Child task", { instructions: "Work independently." });
    expect(task.status).toBe("restarted:new");
    expect(task.prefix.system).toContain("Work independently.");
    expect(task.prefix.cacheKey).toContain(child);
    expect(task.prefix.history.join("")).not.toContain("Parent task");
    const entry = { sessionId: "active", updatedAt: 1000, lastActivityAt: 1000 };
    expect(isPromptCacheRecoveryCandidate(parent, entry, 900)).toBe(true);
    expect(isPromptCacheRecoveryCandidate(child, entry, 900)).toBe(false);
    const resumed = await main.turn("Continue");
    assertStableProviderPrefix(first.prefix, resumed.prefix, { label: "parent resumed" });
    expect(resumed.prefix.history.join("")).not.toContain("Child task");
  });
});
