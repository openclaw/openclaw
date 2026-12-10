import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { queryObjects } from "node:v8";
import { expect, it, vi } from "vitest";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
} from "../../../../src/shared/immutable-data.js";
import { createAiTransportHost, runWithAiTransportHost } from "../host.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import {
  claimOpenAIResponsesHttpContinuation,
  recordResponsesContinuationState,
  resolveResponsesContinuationRequest,
} from "./openai-responses-continuation.js";

const runDetached = AsyncLocalStorage.snapshot();

it("keeps reusable responses without retaining completed callers or prior baselines", async () => {
  const host = createAiTransportHost({ runInDetachedAsyncContext: runDetached });
  const callers = new AsyncLocalStorage<object>();
  const references: WeakRef<object>[] = [];
  const identity = { apiKey: "test-key", baseUrl: "https://example.test/v1", headers: {} };

  function completeTurn(index: number) {
    const caller = { index };
    const previousRequest = { model: "fixture", input: [] };
    references.push(new WeakRef(caller), new WeakRef(previousRequest));
    runWithAiTransportHost(host, () =>
      callers.run(caller, () => {
        const sessionId = `retention-${index}`;
        const first = claimOpenAIResponsesHttpContinuation({
          ...identity,
          scope: claimConversationProviderState(sessionId),
          request: previousRequest,
        });
        assert.ok(first);
        first.commit(previousRequest, { id: `previous-${index}`, output: [] });
        const request = { model: "fixture", input: [] };
        const next = claimOpenAIResponsesHttpContinuation({
          ...identity,
          scope: claimConversationProviderState(sessionId),
          request,
        });
        assert.ok(next);
        expect(next.request.previous_response_id).toBe(`previous-${index}`);
        next.commit(request, { id: `current-${index}`, output: [] }, `previous-${index}`);
        expect(callers.getStore()).toBe(caller);
      }),
    );
  }

  try {
    for (let index = 0; index < 20; index += 1) {
      completeTurn(index);
    }
    const control = new WeakRef({ unowned: true });
    // End the creation job before GC; leave the real 90-minute timers and ALS enabled.
    await nextTurn();
    queryObjects(WeakRef);
    expect(control.deref()).toBeUndefined();
    expect(references.filter((reference) => reference.deref())).toHaveLength(0);

    runWithAiTransportHost(host, () => {
      for (let index = 0; index < 20; index += 1) {
        const next = claimOpenAIResponsesHttpContinuation({
          ...identity,
          scope: claimConversationProviderState(`retention-${index}`),
          request: { model: "fixture", input: [] },
        });
        assert.ok(next);
        expect(next.request.previous_response_id).toBe(`current-${index}`);
        next.release();
      }
    });
  } finally {
    cleanupSessionResources(undefined, host);
    callers.disable();
  }
});

it("releases comparison projections while idle sessions still own their replay history", async () => {
  const host = createAiTransportHost({
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
  });
  const identity = { apiKey: "test-key", baseUrl: "https://example.test/v1", headers: {} };
  const histories = Array.from({ length: 12 }, (_, session) => {
    const makeHistory = () =>
      Array.from({ length: 6 }, (_entry, turn) =>
        freezeJsonSnapshot({
          role: "user" as const,
          content: `history ${session}:${turn}`,
          retentionProbe: true,
          optional: undefined,
        }),
      );
    return [makeHistory(), makeHistory()] as const;
  });
  const projections: WeakRef<object>[] = [];
  const observed = new WeakSet<object>();
  const hasOwn = Object.hasOwn;
  const spy = vi.spyOn(Object, "hasOwn").mockImplementation((value, key) => {
    const own = hasOwn(value, key);
    if (key === "retentionProbe" && own && !hasOwn(value, "optional") && !observed.has(value)) {
      observed.add(value);
      projections.push(new WeakRef(value));
    }
    return own;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    runWithAiTransportHost(host, () => {
      for (const [session, [firstHistory, secondHistory]] of histories.entries()) {
        const scope = claimConversationProviderState(`comparison-retention-${session}`);
        let previousResponseId: string | undefined;
        for (const turn of firstHistory.keys()) {
          const history = turn % 2 === 0 ? firstHistory : secondHistory;
          const request = {
            model: "fixture",
            input: [{ role: "user" as const, content: "rebuilt" }, ...history.slice(0, turn + 1)],
          };
          const claim = claimOpenAIResponsesHttpContinuation({ ...identity, scope, request });
          assert.ok(claim);
          expect(claim.request.previous_response_id).toBe(previousResponseId);
          const id = `response-${session}-${turn}`;
          claim.commit(request, { id, output: [] }, previousResponseId);
          previousResponseId = id;
        }
      }
    });
    spy.mockRestore();
    expect(projections.length).toBeGreaterThanOrEqual(120);
    vi.runOnlyPendingTimers();
    runWithAiTransportHost(host, () => {
      const idleHistory = histories[0]?.[1];
      assert.ok(idleHistory);
      const scope = claimConversationProviderState("comparison-retention-0");
      const claim = claimOpenAIResponsesHttpContinuation({
        ...identity,
        scope,
        request: {
          model: "fixture",
          input: [
            { role: "user", content: "rebuilt" },
            ...idleHistory,
            { role: "user", content: "after idle" },
          ],
        },
      });
      assert.ok(claim);
      expect(claim.request.previous_response_id).toBeUndefined();
      claim.release();
    });
    await nextTurn();
    queryObjects(WeakRef);

    expect(histories.flat(2)).toHaveLength(144);
    expect(projections.filter((projection) => projection.deref())).toHaveLength(0);
  } finally {
    spy.mockRestore();
    cleanupSessionResources(undefined, host);
    vi.useRealTimers();
  }
});

it("compares frozen history by its enumerable JSON fields", () => {
  const host = createAiTransportHost({
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
  });
  runWithAiTransportHost(host, () => {
    const original = freezeJsonSnapshot(
      Object.defineProperty({ role: "user" as const, content: "question", other: 1 }, "marker", {
        value: 1,
      }),
    );
    const lastRequest = { model: "fixture", input: [original] };
    const previous = recordResponsesContinuationState(undefined, lastRequest, {
      id: "previous",
      output: [],
    });
    const suffix = { role: "user" as const, content: "continue" };
    const replay = { ...lastRequest, input: [{ ...original }, suffix] };
    expect(resolveResponsesContinuationRequest(previous, replay).request).toMatchObject({
      previous_response_id: "previous",
      input: [suffix],
    });
    const edited = {
      ...replay,
      input: [{ role: "user" as const, content: "question", marker: 1 }, suffix],
    };
    expect(resolveResponsesContinuationRequest(previous, edited).continuationStatus).toBe(
      "history_changed",
    );
  });
});

it("reuses retained history byte counts past mutable items without walking their contents again", () => {
  const host = createAiTransportHost({
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
  });
  runWithAiTransportHost(host, () => {
    const request = {
      model: "fixture",
      input: [
        { role: "user" as const, content: "x".repeat(1024 * 1024) },
        ...Array.from({ length: 600 }, (_, index) =>
          freezeJsonSnapshot({
            type: "message" as const,
            role: "user" as const,
            content: [{ type: "input_text" as const, text: `history ${index}` }],
          }),
        ),
      ],
    };
    const claim = claimOpenAIResponsesHttpContinuation({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      headers: {},
      scope: claimConversationProviderState("byte-work"),
      request,
    });
    assert.ok(claim);
    claim.commit(request, { id: "response", output: [] });
    const next = claimOpenAIResponsesHttpContinuation({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      headers: {},
      scope: claimConversationProviderState("byte-work"),
      request: { ...request, previous_response_id: "response" },
    });
    assert.ok(next);
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      next.commit(request, { id: "next-response", output: [] }, "response");
      const serializedCharacters = stringify.mock.results.reduce(
        (total, result) =>
          total +
          (result.type === "return" && typeof result.value === "string" ? result.value.length : 0),
        0,
      );
      expect(serializedCharacters).toBeLessThan(4096);
    } finally {
      stringify.mockRestore();
      cleanupSessionResources("byte-work", host);
    }
  });
});

it("keeps shared tool history out of deep comparison when a user item is rebuilt", () => {
  const host = createAiTransportHost({
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
  });
  runWithAiTransportHost(host, () => {
    const user = { role: "user" as const, content: "prior question" };
    const tools = Array.from({ length: 8 }, (_, index) =>
      freezeJsonSnapshot([
        {
          type: "function_call" as const,
          call_id: `call_${index}`,
          name: "lookup",
          arguments: "{}",
        },
        { type: "function_call_output" as const, call_id: `call_${index}`, output: "result" },
      ]),
    ).flat();
    const original = { model: "fixture", input: [user, ...tools] };
    const previous = recordResponsesContinuationState(undefined, original, {
      id: "prior",
      output: [],
    });
    const suffix = { role: "user" as const, content: "next question" };
    const request = { ...original, input: [{ ...user }, ...tools, suffix] };
    const hasOwn = Object.hasOwn;
    let outputComparisons = 0;
    const spy = vi.spyOn(Object, "hasOwn").mockImplementation((value, key) => {
      if (key === "call_id" && hasOwn(value, "output")) {
        outputComparisons++;
      }
      return hasOwn(value, key);
    });
    let next;
    try {
      next = resolveResponsesContinuationRequest(previous, request);
    } finally {
      spy.mockRestore();
    }
    expect(next.request).toEqual({
      model: "fixture",
      previous_response_id: "prior",
      input: [suffix],
    });
    expect(outputComparisons).toBe(0);
    const changed = { ...request, input: [{ ...user, content: "edited" }, ...tools, suffix] };
    expect(resolveResponsesContinuationRequest(previous, changed).request).toBe(changed);
  });
});

it.each([0, 1])("preserves the exact serialized byte budget (overflow=%s)", (overflow) => {
  const identity = {
    apiKey: "test-key",
    baseUrl: "https://example.test/v1",
    headers: {},
    sessionId: "exact-bytes",
    scope: claimConversationProviderState("exact-bytes"),
  };
  const host = createAiTransportHost({
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
  });
  runWithAiTransportHost(host, () => {
    const input = { role: "user" as const, content: "" };
    const history = Array.from({ length: 150 }, (_, index) => [
      {
        role: "user" as const,
        content: [
          {
            type: "input_image" as const,
            detail: "auto" as const,
            image_url: `https://example.test/${index}.png`,
          },
        ],
      },
      freezeJsonSnapshot({
        type: "reasoning" as const,
        id: `rs_${index}`,
        summary: [],
        encrypted_content: `sealed-${index}`,
      }),
      freezeJsonSnapshot({
        type: "function_call" as const,
        call_id: `call_${index}`,
        name: "lookup",
        arguments: '{"q":"🦞"}',
      }),
      freezeJsonSnapshot({
        type: "function_call_output" as const,
        call_id: `call_${index}`,
        output: `result ${index}`,
      }),
    ]).flat();
    const request = {
      model: "fixture",
      input: [input, ...history],
      options: {
        omitted: undefined,
        array: [undefined, Number.NaN, Infinity],
        toJSONValue: { toJSON: (key: string) => ({ key }) },
      },
    };
    const response = { id: "response", output: [] };
    const overhead = Buffer.byteLength(
      JSON.stringify(recordResponsesContinuationState(undefined, request, response)),
    );
    const escapes = '\0\b\t\n\v\f\r\u001f"\\é漢🦞\ud800x\udfff';
    const escapedBytes = Buffer.byteLength(JSON.stringify(escapes)) - 2;
    input.content = "x".repeat(64 * 1024 * 1024 - overhead - escapedBytes) + escapes;
    const claim = claimOpenAIResponsesHttpContinuation({ ...identity, request });
    assert.ok(claim);
    try {
      claim.commit(request, response);
      // Reorder, truncate and append admitted entries, and mutate an image publication.
      request.input = [
        input,
        ...history.slice(8),
        ...history.slice(0, 4),
        freezeJsonSnapshot({ role: "user" as const, content: "appended 🦞" }),
      ];
      const image = history.find((item) => "content" in item);
      assert.ok(image);
      const imagePart = image.content[0];
      assert.ok(imagePart);
      imagePart.image_url += "/changed";
      input.content = "";
      const resized = Buffer.byteLength(
        JSON.stringify(recordResponsesContinuationState(undefined, request, response)),
      );
      input.content = "x".repeat(64 * 1024 * 1024 - resized - escapedBytes) + escapes;
      if (overflow) {
        input.content += "x";
      }
      const changed = claimOpenAIResponsesHttpContinuation({
        ...identity,
        request: { ...request, previous_response_id: response.id },
      });
      assert.ok(changed);
      changed.commit(request, response, response.id);
      const restoreRequest = vi.fn(() => ({ model: "fixture", input: [] }));
      const next = claimOpenAIResponsesHttpContinuation({
        ...identity,
        request: { model: "fixture", input: [] },
        restoreRequest,
      });
      expect(restoreRequest).toHaveBeenCalledTimes(overflow);
      next?.release();
    } finally {
      cleanupSessionResources(identity.sessionId, host);
    }
  });
});
