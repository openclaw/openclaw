import { createAssistantMessageEventStream } from "@openclaw/llm-core";
import type { AssistantMessage, Model, StreamFn } from "@openclaw/llm-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import { createOperatorAuthorityInactiveError } from "../../infra/operator-authority-error.js";
import { createAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { createUsageFixture } from "../test-helpers/usage-fixtures.js";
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
    const message = makeAgentAssistantMessage({
      content: [{ type: "text", text: validCheckpointText }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: createUsageFixture(100, 80, 180),
      ...reply,
    });
    stream.push(
      message.stopReason === "error" || message.stopReason === "aborted"
        ? { type: "error", reason: message.stopReason, error: message }
        : { type: "done", reason: message.stopReason, message },
    );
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
  function routeInput(history: AgentMessage[]) {
    return {
      sourceRoute: "anthropic/claude-fable-5-2",
      cacheOnly: false,
      recordAttempt: vi.fn(),
      branch: makeBranch(history),
    };
  }
  function switchInput(history = makeOversizedHistory(8, 30_000)) {
    return {
      sessionKey: "switch-test",
      ...routeInput(history),
      destinationModel: makeModel("anthropic", "claude-sonnet-5-5", 200_000),
      destinationContextTokens: 200_000,
      handoffMaxBytes: 64_000,
      settingsManager: makeSettingsManager(),
      convertToLlm: () => [],
      systemPrompt: "System",
      toolNames: new Set(["sessions_history", "sessions_search"]),
    };
  }

  it("skips forbidden routes before lookup and stops on cancellation", async () => {
    const operatorAuthority = createAdmittedRunOperatorAuthority({
      canonicalIdentity: null,
      profileId: "operator",
      scopes: ["operator.write"],
      grant: decideTurnGrant(["operator.write"]),
      modelPolicy: {
        models: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
        allows: ({ model }) => model === "claude-sonnet-5-5",
      },
    });
    const controller = new AbortController();
    const reason = new Error("cancel switch");
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => {
      if (candidate.role === "destination") {
        controller.abort(reason);
      }
      return undefined;
    });
    await expect(
      resolveSwitchCompactionCheckpoint({
        ...switchInput(),
        operatorAuthority,
        auxiliaryCandidates: [{ provider: "test", modelId: "aux", contextWindow: 500_000 }],
        signal: controller.signal,
        resolveTarget,
      }),
    ).rejects.toBe(reason);
    expect(resolveTarget.mock.calls.map(([candidate]) => candidate.role)).toEqual(["destination"]);
  });

  it.each(["superseded", "revoked"])(
    "stops a %s source without retrying or caching a fallback",
    async (kind) => {
      const input = switchInput();
      const signal = new AbortController().signal;
      const failure =
        kind === "superseded"
          ? new Error("run is no longer active")
          : createOperatorAuthorityInactiveError(
              "closure-revoked",
              "source-current",
              performance.now(),
            );
      let active = true;
      const assertActive = () => {
        if (!active) {
          throw failure;
        }
      };
      const streamFn = vi.fn<StreamFn>(() => {
        active = kind !== "superseded";
        throw failure;
      });
      const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => ({
        model: makeModel(candidate.provider, candidate.modelId, 500_000),
        streamFn,
        options: {},
      }));
      await expect(
        resolveSwitchCompactionCheckpoint({ ...input, signal, assertActive, resolveTarget }),
      ).rejects.toBe(failure);
      expect(signal.aborted).toBe(false);
      expect(streamFn).toHaveBeenCalledTimes(1);
      expect(resolveTarget.mock.calls.map(([candidate]) => candidate.role)).toEqual(["source"]);
      expect(
        await resolveSwitchCompactionCheckpoint({ ...input, cacheOnly: true, resolveTarget }),
      ).toBeUndefined();
    },
  );

  it("leaves an unretainable newest answer to bounded handoff before summarization", async () => {
    const history = makeOversizedHistory(2, 200_000);
    const resolveTarget = vi.fn();
    const input = switchInput(history);
    expect(
      await resolveSwitchCompactionCheckpoint({
        ...input,
        destinationContextTokens: 32_000,
        resolveTarget,
      }),
    ).toBeUndefined();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("recovers inside the candidate catch when no history fits the cold request", async () => {
    const streamFn = vi.fn<StreamFn>();
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => ({
      model: makeModel(candidate.provider, candidate.modelId, 1024),
      streamFn,
      options: {},
    }));
    const checkpoint = await resolveSwitchCompactionCheckpoint({ ...switchInput(), resolveTarget });
    expect(resolveTarget).toHaveBeenCalledTimes(2);
    expect(streamFn).not.toHaveBeenCalled();
    expect(checkpoint?.source).toBe("deterministic-fallback");
  });

  it("skips compaction when history is below the 50% destination threshold", async () => {
    const history = makeOversizedHistory(3, 15_000);
    const resolveTarget = vi.fn();
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      ...switchInput(history),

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
    const resolveTarget = vi.fn();
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      ...switchInput(history),

      resolveTarget,
    });
    expect(checkpoint).toBeUndefined();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("compacts with source model first and reuses the cached checkpoint on subsequent destination turns", async () => {
    const history = makeOversizedHistory(8, 30_000);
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
      ...switchInput(history),

      resolveTarget,
    });
    expect(first?.source).toBe("source");
    expect(first?.modelRoute).toBe("anthropic/claude-fable-5-2");
    expect(first?.summary).toContain("## Goal");
    expect(attempted).toEqual(["source:anthropic/claude-fable-5-2"]);

    const second = await resolveSwitchCompactionCheckpoint({
      ...switchInput(history),
      cacheOnly: true,
      resolveTarget,
    });
    expect(second).toEqual(first);
    for (const changed of [
      { toolNames: new Set(["sessions_history"]) },
      { previousSummary: "Changed summary" },
    ]) {
      expect(
        await resolveSwitchCompactionCheckpoint({
          ...switchInput(history),
          cacheOnly: true,
          resolveTarget,
          ...changed,
        }),
      ).toBeUndefined();
    }
    expect(resolveTarget).toHaveBeenCalledTimes(1);
  });

  it("falls back to destination model when source is out of quota, surviving overflow via shrink ladder", async () => {
    const history = makeOversizedHistory(8, 30_000);
    const attempted: string[] = [];
    let sourceCalls = 0;
    let destCalls = 0;
    const recordAttempt = vi.fn();
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => {
      attempted.push(`${candidate.role}:${candidate.route}`);
      if (candidate.role === "source") {
        return {
          model: makeModel(candidate.provider, candidate.modelId, 1_000_000),
          streamFn: ((...args) =>
            makeStream({
              stopReason: "error",
              errorMessage: "429 rate limit exceeded",
              usage: createUsageFixture(++sourceCalls, 0, sourceCalls),
            })(...args)) satisfies StreamFn,
          options: { maxTokens: 4_096 },
        };
      }
      return {
        model: makeModel(candidate.provider, candidate.modelId, 200_000),
        streamFn: ((...args) =>
          makeStream({
            usage: createUsageFixture(++destCalls, 0, destCalls),
            ...(destCalls === 1
              ? { stopReason: "error", errorMessage: "maximum context length exceeded" }
              : destCalls === 2
                ? { content: [{ type: "text", text: "not a checkpoint" }] }
                : {}),
          })(...args)) satisfies StreamFn,
        options: { maxTokens: 4_096 },
      };
    });
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      ...switchInput(history),
      recordAttempt,
      resolveTarget,
    });
    expect(attempted).toEqual([
      "source:anthropic/claude-fable-5-2",
      "destination:anthropic/claude-sonnet-5-5",
    ]);
    expect(destCalls).toBe(3);
    expect(
      recordAttempt.mock.calls.map(([receipt]) => [
        receipt.provider,
        receipt.model,
        receipt.usage.totalTokens,
      ]),
    ).toEqual([
      ["anthropic", "claude-fable-5-2", 1],
      ["anthropic", "claude-fable-5-2", 2],
      ["anthropic", "claude-sonnet-5-5", 1],
      ["anthropic", "claude-sonnet-5-5", 2],
      ["anthropic", "claude-sonnet-5-5", 3],
    ]);
    expect(checkpoint?.source).toBe("destination");
    expect(checkpoint?.modelRoute).toBe("anthropic/claude-sonnet-5-5");
  });

  it("synthesizes a local deterministic fallback checkpoint when every model fails", async () => {
    const history = makeOversizedHistory(8, 30_000);
    const resolveTarget = vi.fn(async (candidate: SwitchCompactionCandidate) => ({
      model: makeModel(candidate.provider, candidate.modelId, 200_000),
      streamFn: makeStream({ stopReason: "error", errorMessage: "503 service unavailable" }),
      options: { maxTokens: 4_096 },
    }));
    const checkpoint = await resolveSwitchCompactionCheckpoint({
      ...switchInput(history),

      resolveTarget,
    });
    expect(checkpoint?.source).toBe("deterministic-fallback");
    expect(checkpoint?.summary).toContain("## Goal");
    expect(checkpoint?.summary).toContain("Deterministic fallback checkpoint");
    expect(checkpoint?.summary).toContain("sessions_search");
  });
});
