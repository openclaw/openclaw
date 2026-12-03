import { describe, expect, it } from "vitest";
import { fitCompactionSummary } from "../../../../packages/agent-core/src/harness/compaction/compaction-summary-budget.js";
import {
  assertCompactionRequestCanFitFromTokens,
  createCompactionRequestBudget,
  estimateCompactedRequestTokens,
  replayTokenBudget,
  resolveCompactionRetentionBudgetFromTokens,
  withCompactionQueuedContext,
} from "./request-budget.js";

it("reads history pressure only at the public budget's original estimation points", () => {
  let reads = 0;
  const tokens = () => {
    reads += 1;
    return 50;
  };
  const budget = { contextWindow: 100, reserveTokens: 10, fixedTokens: 20, pendingTokens: 5 };
  assertCompactionRequestCanFitFromTokens(tokens, undefined, false);
  assertCompactionRequestCanFitFromTokens(tokens, budget, true);
  expect(resolveCompactionRetentionBudgetFromTokens(budget, tokens).replacementLimit(35)).toBe(90);
  expect(reads).toBe(0);
  expect(
    resolveCompactionRetentionBudgetFromTokens({ ...budget, reserveTokens: 100 }, tokens).maxTokens,
  ).toBe(49);
  assertCompactionRequestCanFitFromTokens(tokens, budget, false);
  expect(reads).toBe(2);
  assertCompactionRequestCanFitFromTokens(95, budget, false);
  expect(() => assertCompactionRequestCanFitFromTokens(96, budget, false)).toThrow(
    "retained history: 96",
  );
});

describe("createCompactionRequestBudget", () => {
  it.each([
    { pendingPrompt: undefined, pendingImageCount: 0, pendingTokens: 0 },
    { pendingPrompt: "𠀀", pendingImageCount: 0, pendingTokens: 5 },
    { pendingPrompt: "", pendingImageCount: 1, pendingTokens: 2_400 },
    { pendingPrompt: "a", pendingImageCount: 1, pendingTokens: 2_401 },
  ])(
    "serializes fixed tools once for prompt=$pendingPrompt and images=$pendingImageCount",
    ({ pendingPrompt, pendingImageCount, pendingTokens }) => {
      let serializations = 0;
      const toJSON = () => {
        serializations += 1;
        return {};
      };
      const budget = createCompactionRequestBudget({
        contextWindow: 4_096,
        reserveTokens: 512,
        tools: [{ name: "a", description: "b", parameters: { toJSON } }],
        pendingPrompt,
        pendingImageCount,
        pendingUserIdempotencyKey: "pending-user",
      });

      // The 48-character tool JSON, including 11 delimiters, adds 21 tokens beside the 12-token boundary.
      expect(budget).toEqual({
        contextWindow: 4_096,
        reserveTokens: 512,
        fixedTokens: 40,
        pendingTokens,
        pendingQueuedContextTokens: 0,
        pendingUserIdempotencyKey: "pending-user",
      });
      expect(serializations).toBe(1);
    },
  );

  it.each([
    { systemPrompt: " \n ", fixedTokens: 15, pendingTokens: 1 },
    { systemPrompt: "a", fixedTokens: 30, pendingTokens: 2 },
    { systemPrompt: "aaaaa", fixedTokens: 32, pendingTokens: 1 },
  ])(
    "retains joint-margin rounding for system prompt $systemPrompt",
    ({ systemPrompt, fixedTokens, pendingTokens }) => {
      expect(
        createCompactionRequestBudget({
          contextWindow: 100,
          reserveTokens: 10,
          systemPrompt,
          pendingPrompt: "a",
        }),
      ).toMatchObject({ fixedTokens, pendingTokens });
    },
  );

  it("keeps additive context and queued history outside the pending-user overlap credit", () => {
    const pendingUser = {
      role: "user" as const,
      content: "hello",
      timestamp: 1,
      idempotencyKey: "pending-user",
    };
    const budget = createCompactionRequestBudget({
      contextWindow: 100,
      reserveTokens: 10,
      systemPrompt: "a",
      pendingPrompt: pendingUser.content,
      pendingUserIdempotencyKey: pendingUser.idempotencyKey,
      pendingAdditivePrompt: "a",
      pendingContextMessages: [{ role: "user", content: "a", timestamp: 2 }],
      pendingQueuedContextMessages: [{ role: "user", content: "aaaaa", timestamp: 3 }],
    });

    expect(budget).toEqual({
      contextWindow: 100,
      reserveTokens: 10,
      fixedTokens: 30,
      pendingTokens: 35,
      pendingQueuedContextTokens: 17,
      pendingUserTokens: 2,
      pendingUserIdempotencyKey: "pending-user",
    });
    expect(estimateCompactedRequestTokens([pendingUser], budget)).toBe(80);
    expect(withCompactionQueuedContext(budget, [])).toEqual({
      ...budget,
      pendingTokens: 18,
      pendingQueuedContextTokens: 0,
    });
  });
});

it("keeps a replay summary fitted to its budget inside the window", () => {
  const session = {
    agent: { state: { systemPrompt: "Keep the project requirements. ".repeat(250) } },
  };
  const window = { contextWindow: 5_000, reserveTokens: 400 };
  const replay = (summary: string) => [
    { role: "compactionSummary" as const, summary, tokensBefore: 0, timestamp: 0 },
    { role: "user" as const, content: "recent prompt", timestamp: 1 },
  ];
  const budget = replayTokenBudget(session, window, window, replay(""));
  const fitted = fitCompactionSummary(
    budget,
    (chars) => ({ summary: "word ".repeat(chars) }),
    9_000,
  );
  if (!fitted.ok) {
    throw fitted.error;
  }
  const requestBudget = createCompactionRequestBudget({ ...window, ...session.agent.state });
  expect(
    estimateCompactedRequestTokens(replay(fitted.value.summary), requestBudget),
  ).toBeLessThanOrEqual(4_600);
  expect(replayTokenBudget(session, {}, window, replay(""))).toBeUndefined();
});
