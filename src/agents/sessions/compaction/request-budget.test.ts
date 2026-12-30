import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { prepareModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import {
  assertCompactionRequestCanFitFromTokens,
  createCompactionRequestBudget,
  estimateCompactedRequestTokens,
  resolveCompactionRetentionBudgetFromTokens,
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

it("never spends a verified reply allowance to keep one more message", () => {
  const budget = {
    contextWindow: 8_000,
    reserveTokens: 2_000,
    fixedTokens: 20,
    pendingTokens: 5,
    replyTokens: 4_000,
  };
  const retention = resolveCompactionRetentionBudgetFromTokens(budget, 12_000);
  expect(retention.replacementLimit(500)).toBe(4_000);
  expect(retention.replacementLimit(4_000)).toBe(4_000);
  expect(() => retention.replacementLimit(4_001)).toThrow("No complete recent message fits");
  assertCompactionRequestCanFitFromTokens(3_975, budget, false);
  expect(() => assertCompactionRequestCanFitFromTokens(3_976, budget, false)).toThrow(
    "retained history: 3976",
  );
});

it("fits every retained history and reserved reply at the same boundary", async () => {
  const tokens = fc.integer({ min: 1, max: 32_768 });
  await fc.assert(
    fc.property(
      tokens,
      tokens,
      tokens,
      tokens,
      tokens,
      (fixedTokens, pendingTokens, replyTokens, reserveTokens, history) => {
        const contextWindow = fixedTokens + pendingTokens + replyTokens + history;
        const budget = { contextWindow, fixedTokens, pendingTokens, replyTokens, reserveTokens };
        const retention = resolveCompactionRetentionBudgetFromTokens(budget, history + 1);
        expect(retention.maxTokens).toBe(history);
        expect(
          retention.replacementLimit(fixedTokens + pendingTokens) + replyTokens,
        ).toBeLessThanOrEqual(contextWindow);
        assertCompactionRequestCanFitFromTokens(history, budget, false);
        expect(() => assertCompactionRequestCanFitFromTokens(history + 1, budget, false)).toThrow(
          "reserved reply",
        );
      },
    ),
  );
});

describe("createCompactionRequestBudget", () => {
  it("charges hosted tools once without changing the pending turn", () => {
    const params = {
      contextWindow: 8_000,
      reserveTokens: 2_000,
      pendingPrompt: "wait",
      systemPrompt: "answer",
    };
    const base = createCompactionRequestBudget(params);
    expect(createCompactionRequestBudget({ ...params, additionalInputTokens: 53 })).toEqual({
      ...base,
      fixedTokens: base.fixedTokens + 53,
    });
  });

  it("trusts a smaller output only inside the window where the encoder can enforce it", () => {
    const outputClamp = { contextWindow: 9_999, minimumTokens: 1_250 };
    const reserve = (contextWindow: number, replyTokens?: number) =>
      createCompactionRequestBudget({ contextWindow, replyTokens, reserveTokens: 512, outputClamp })
        .replyTokens;
    expect(reserve(9_999, 10_000)).toBe(1_250);
    expect(reserve(9_999, 512)).toBe(512);
    expect(reserve(9_999)).toBeUndefined();
    expect(reserve(8_000, 6_000)).toBe(6_000);
    const fixed = (contextWindow: number) =>
      createCompactionRequestBudget({
        contextWindow,
        replyTokens: 8_000,
        reserveTokens: 512,
        outputClamp: { ...outputClamp, fixedTokens: 512 },
      }).replyTokens;
    expect(fixed(9_999)).toBe(1_250);
    expect(fixed(9_899)).toBe(1_150);
    expect(fixed(8_000)).toBe(512);
  });

  it.each([
    { pendingKey: "document", expectedTokens: 1_229 },
    { pendingKey: "next-document", expectedTokens: 2_429 },
  ])(
    "counts frozen document text with pending overlap for $pendingKey",
    ({ pendingKey, expectedTokens }) => {
      const text = "x".repeat(4_000);
      const message = prepareModelPromptProjection(
        { role: "user", content: "Caption", timestamp: 1, idempotencyKey: "document" },
        text,
      );
      if (!message) {
        throw new Error("Expected a new projection");
      }
      const budget = createCompactionRequestBudget({
        contextWindow: 4_096,
        reserveTokens: 512,
        pendingPrompt: text,
        pendingUserIdempotencyKey: pendingKey,
      });
      // One 1,000-token body plus request/message framing and the safety margin;
      // a different pending input adds its own 1,200-token reservation.
      expect(estimateCompactedRequestTokens([message], budget)).toBe(expectedTokens);
      expect(message.content).toBe("Caption");
    },
  );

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
  });
});
