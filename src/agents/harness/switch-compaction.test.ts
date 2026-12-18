import { createAssistantMessageEventStream } from "@openclaw/llm-core";
import type { AssistantMessage, Model, StreamFn } from "@openclaw/llm-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import {
  clearSwitchCompactionCheckpoints,
  resolveSwitchCompactionCheckpoint,
  selectSwitchCompactionCandidates,
  type SwitchCompactionCandidate,
} from "./switch-compaction.js";

const validCheckpointText = [
  "## Goal",
  "- Ship the smart switch compaction flow. [m:1]",
  "## Pending asks",
  "- Verify fallback behavior. [m:7]",
  "## In progress",
  "(none)",
  "## Next",
  "- Run verification suite.",
  "## Done",
  "- Implemented initial threshold gate.",
  "## Decisions",
  "(none)",
  "## Constraints",
  "(none)",
  "## Exact identifiers",
  "- src/agents/harness/switch-compaction.ts",
  "## Unverified",
  "(none)",
].join("\n");

function makeModel(provider: string, id: string, contextWindow: number): Model {
  return {
    api: "anthropic-messages",
    provider,
    id,
    name: id,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8_192,
  };
}

function makeReply(route: string, text: string, timestamp: number): AgentMessage {
  const [provider, model] = route.split("/");
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: provider!,
    model: model!,
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

function makeBranch(messages: readonly AgentMessage[]): SessionEntry[] {
  return messages.map((message, index) => ({
    type: "message",
    id: `e${index}`,
    parentId: index > 0 ? `e${index - 1}` : null,
    timestamp: new Date(index * 1_000 + 1_000).toISOString(),
    message,
  }));
}

function makeStream(reply: Partial<AssistantMessage>): StreamFn {
  return (model) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant",
      content: [{ type: "text", text: validCheckpointText }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 180 },
      stopReason: "stop",
      timestamp: Date.now(),
      ...reply,
    } as AssistantMessage;
    stream.push({
      type: "done",
      reason: message.stopReason === "stop" ? "stop" : "error",
      message,
    });
    stream.end(message);
    return stream;
  };
}

function makeSettingsManager() {
  return {
    getCompactionSettings: () => ({
      enabled: true,
      reserveTokens: 8_192,
      keepRecentTokens: 4_000,
    }),
    getProviderRetrySettings: () => ({
      timeoutMs: 30_000,
      maxRetryDelayMs: 5_000,
    }),
  };
}

function makeOversizedHistory(turnCount: number, charSize: number): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    messages.push(
      {
        role: "user",
        content: `User ask ${i}: ${"u".repeat(charSize)}`,
        timestamp: i * 2 + 1,
      },
      makeReply(
        "anthropic/claude-fable-5-2",
        `Source reply ${i}: ${"r".repeat(charSize)}`,
        i * 2 + 2,
      ),
    );
  }
  return messages;
}

beforeEach(() => {
  clearSwitchCompactionCheckpoints();
});

describe("selectSwitchCompactionCandidates", () => {
  it("orders source first, screens undersized auxiliaries out, and falls back to destination", () => {
    const candidates = selectSwitchCompactionCandidates({
      sourceRoute: "anthropic/claude-fable-5-2",
      destination: { provider: "anthropic", modelId: "claude-sonnet-5-5", contextWindow: 200_000 },
      auxiliaryCandidates: [
        { provider: "local", modelId: "tiny-32k", contextWindow: 32_000 },
        { provider: "google", modelId: "gemini-4-neon", contextWindow: 1_000_000 },
      ],
      minAuxiliaryContextTokens: 120_000,
    });
    expect(candidates.map((c) => `${c.role}:${c.route}`)).toEqual([
      "source:anthropic/claude-fable-5-2",
      "auxiliary:google/gemini-4-neon",
      "destination:anthropic/claude-sonnet-5-5",
    ]);
  });
});

describe("resolveSwitchCompactionCheckpoint", () => {
  it("skips compaction when history is below the 50% destination threshold", async () => {
    const history = makeOversizedHistory(3, 8_000);
    const messages: AgentMessage[] = [
      ...history,
      { role: "user", content: "continue", timestamp: 99 },
    ];
    const resolveTarget = vi.fn();
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:below-threshold",
      messages,
      pendingStart: history.length,
      branch: makeBranch(messages),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(checkpoint).toBeUndefined();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("skips LLM compaction when free mechanical pruning drops history below the 50% threshold", async () => {
    const history: AgentMessage[] = [
      { role: "user", content: "Read logs", timestamp: 1 },
      makeReply("anthropic/claude-fable-5-2", "Checking logs.", 2),
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(450_000) }],
        isError: false,
        timestamp: 3,
      },
      { role: "user", content: "Next step", timestamp: 4 },
      makeReply("anthropic/claude-fable-5-2", "Done reading.", 5),
    ];
    const messages: AgentMessage[] = [
      ...history,
      { role: "user", content: "switch now", timestamp: 6 },
    ];
    const resolveTarget = vi.fn();
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:pruned-fit",
      messages,
      pendingStart: history.length,
      branch: makeBranch(messages),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(checkpoint).toBeUndefined();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("compacts with source model first and reuses the cached checkpoint on subsequent destination turns", async () => {
    const history = makeOversizedHistory(8, 30_000);
    const messages: AgentMessage[] = [
      ...history,
      { role: "user", content: "continue on sonnet", timestamp: 100 },
    ];
    const branch = makeBranch(messages);
    const attempted: string[] = [];
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => {
      attempted.push(`${candidate.role}:${candidate.route}`);
      return {
        model: makeModel(
          candidate.provider,
          candidate.modelId,
          candidate.role === "source" ? 1_000_000 : 200_000,
        ),
        streamFn: makeStream({}),
        options: { maxTokens: 4_096 },
      };
    });
    const first = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:source-first",
      messages,
      pendingStart: history.length,
      branch,
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(first?.source).toBe("source");
    expect(first?.modelRoute).toBe("anthropic/claude-fable-5-2");
    expect(first?.summary).toContain("## Goal");
    expect(attempted).toEqual(["source:anthropic/claude-fable-5-2"]);

    const turn2Messages: AgentMessage[] = [
      ...messages,
      makeReply("anthropic/claude-sonnet-5-5", "Sonnet turn 1 reply", 101),
      { role: "user", content: "turn 2 on sonnet", timestamp: 102 },
    ];
    const second = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:source-first",
      messages: turn2Messages,
      pendingStart: turn2Messages.length - 1,
      branch: makeBranch(turn2Messages),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(second).toEqual(first);
    expect(resolveTarget).toHaveBeenCalledTimes(1);
  });

  it("falls back to destination model when source is out of quota, surviving overflow via shrink ladder", async () => {
    const history = makeOversizedHistory(8, 30_000);
    const messages: AgentMessage[] = [
      ...history,
      { role: "user", content: "continue on sonnet", timestamp: 100 },
    ];
    const attempted: string[] = [];
    let destCalls = 0;
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => {
      attempted.push(`${candidate.role}:${candidate.route}`);
      if (candidate.role === "source") {
        return {
          model: makeModel(candidate.provider, candidate.modelId, 1_000_000),
          streamFn: makeStream({ stopReason: "error", errorMessage: "429 rate limit exceeded" }),
          options: { maxTokens: 4_096 },
        };
      }
      return {
        model: makeModel(candidate.provider, candidate.modelId, 200_000),
        streamFn: (model) => {
          destCalls += 1;
          const stream = createAssistantMessageEventStream();
          const message = (
            destCalls === 1
              ? {
                  role: "assistant",
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
                  stopReason: "error",
                  errorMessage: "maximum context length exceeded",
                  timestamp: Date.now(),
                }
              : {
                  role: "assistant",
                  content: [{ type: "text", text: validCheckpointText }],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 180 },
                  stopReason: "stop",
                  timestamp: Date.now(),
                }
          ) as AssistantMessage;
          stream.push({
            type: "done",
            reason: message.stopReason === "stop" ? "stop" : "error",
            message,
          });
          stream.end(message);
          return stream;
        },
        options: { maxTokens: 4_096 },
      };
    });
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:dest-fallback",
      messages,
      pendingStart: history.length,
      branch: makeBranch(messages),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(attempted).toEqual([
      "source:anthropic/claude-fable-5-2",
      "destination:anthropic/claude-sonnet-5-5",
    ]);
    expect(destCalls).toBe(2);
    expect(checkpoint?.source).toBe("destination");
    expect(checkpoint?.modelRoute).toBe("anthropic/claude-sonnet-5-5");
  });

  it("synthesizes a local deterministic fallback checkpoint when every model fails", async () => {
    const history = makeOversizedHistory(8, 30_000);
    const messages: AgentMessage[] = [
      ...history,
      { role: "user", content: "continue anyway", timestamp: 100 },
    ];
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => ({
      model: makeModel(candidate.provider, candidate.modelId, 200_000),
      streamFn: makeStream({ stopReason: "error", errorMessage: "503 service unavailable" }),
      options: { maxTokens: 4_096 },
    }));
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      sessionKey: "agent:main:all-fail",
      messages,
      pendingStart: history.length,
      branch: makeBranch(messages),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: (msgs) => msgs as never,
      systemPrompt: "System",
      toolNames: new Set(["sessions_search", "sessions_history"]),
      resolveTarget,
    });
    expect(checkpoint?.source).toBe("deterministic-fallback");
    expect(checkpoint?.summary).toContain("## Goal");
    expect(checkpoint?.summary).toContain("Deterministic fallback checkpoint");
    expect(checkpoint?.summary).toContain("sessions_search");
  });
});
