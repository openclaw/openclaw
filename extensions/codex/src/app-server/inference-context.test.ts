import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CODEX_INFERENCE_GENERATION_KEY,
  createCodexInferenceContext,
} from "./inference-context.js";
import { createCodexInferenceDispatch } from "./inference-dispatch.js";
import { readCodexInferenceMetadata } from "./inference-metadata.js";
import type { JsonObject } from "./protocol.js";

function wire(nested: JsonObject, flat: JsonObject = {}, body: JsonObject = {}): JsonObject {
  return {
    instructions: "native base",
    input: [{ role: "developer", content: "native catalog collaboration" }],
    ...body,
    client_metadata: { ...flat, "x-codex-turn-metadata": JSON.stringify(nested) },
  };
}

function request(
  threadId: string,
  generation?: string,
  extra: JsonObject = {},
  flat: JsonObject = {},
): JsonObject {
  return wire(
    {
      thread_id: threadId,
      request_kind: "turn",
      ...(generation ? { [CODEX_INFERENCE_GENERATION_KEY]: generation } : {}),
      ...extra,
    },
    { thread_id: threadId, ...flat },
  );
}

function relay(text: string): JsonObject {
  return { type: "message", role: "developer", content: [{ type: "input_text", text }] };
}

function relayIndexes(body: JsonObject): number[] {
  const input = Array.isArray(body.input) ? body.input : [];
  return input.flatMap((item, index) =>
    JSON.stringify(item).includes('"type":"input_text"') ? [index] : [],
  );
}

function fixture(assertCurrent = () => {}) {
  const context = createCodexInferenceContext(() => {});
  onTestFinished(() => context.close());
  const controller = new AbortController();
  const register = (text: string, threadId = "root") =>
    context.register({ threadId, text, signal: controller.signal, assertCurrent });
  const prepare = (...args: Parameters<typeof context.prepare>) => {
    const prepared = context.prepare(...args);
    prepared.retain?.(Buffer.byteLength(JSON.stringify(prepared.body)));
    return prepared;
  };
  const rejects = (body: JsonObject, message: string) =>
    expect(() => prepare(body)).toThrow(message);
  return { context, controller, register, prepare, rejects };
}

function forkContext(
  context: ReturnType<typeof createCodexInferenceContext>,
  overrides: Partial<Parameters<typeof context.fork>[0]> = {},
) {
  return context.fork({
    sourceThreadId: "root",
    threadId: "fork",
    signal: new AbortController().signal,
    assertCurrent: () => {},
    ...overrides,
  });
}

const identity = {
  session_id: "session",
  thread_id: "child",
  turn_id: "turn",
  parent_thread_id: "parent",
  parent_turn_id: "parent-turn",
  root_turn_id: "root-turn",
};
const expectedIdentity = {
  sessionId: "session",
  threadId: "child",
  turnId: "turn",
  parentThreadId: "parent",
  parentTurnId: "parent-turn",
  rootTurnId: "root-turn",
};
const rejectsMetadata = (...args: Parameters<typeof readCodexInferenceMetadata>) =>
  expect(() => readCodexInferenceMetadata(...args)).toThrow("metadata disagrees");

describe("native inference context", () => {
  it.each(["", "private"])("does not serialize a snapshot to retain a turn (%j)", async (text) => {
    const { context, controller, register } = fixture();
    const parent = await register(text);
    const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
    const requestBytes = Buffer.from(JSON.stringify(request("root", parent.generation)));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const prepared = await dispatch.prepare(
        requestBytes,
        "/responses",
        {},
        controller.signal,
        "websocket",
      );
      expect(stringify).toHaveBeenCalledTimes(text ? 2 : 0);
      if (text) {
        const sent = JSON.parse(prepared.bytes.toString()) as JsonObject;
        expect(sent.instructions).toBe("native base");
        expect(relayIndexes(sent)).toEqual([1]);
      } else {
        expect(prepared.bytes).toBe(requestBytes);
      }
      prepared.release();
    } finally {
      stringify.mockRestore();
    }
  });

  it("keeps sampling settings within their admitted generation", async () => {
    const { context, controller, register, prepare } = fixture();
    const bounded = await context.register({
      threadId: "bounded",
      text: "",
      signal: controller.signal,
      assertCurrent: () => {},
      retainPrefix: false,
      streamParams: { maxTokens: 37, temperature: 0 },
    });
    const ordinary = await register("", "ordinary");
    expect(prepare(request("bounded", bounded.generation)).body).toMatchObject({
      max_output_tokens: 37,
      temperature: 0,
    });
    const untouched = request("ordinary", ordinary.generation);
    expect(prepare(untouched).body).toBe(untouched);
    const replacement = await register("", "bounded");
    expect(() => prepare(request("bounded", bounded.generation))).toThrow("current admitted");
    expect(prepare(request("bounded", replacement.generation)).body).not.toHaveProperty(
      "max_output_tokens",
    );
  });

  it("reconciles native body and HTTP metadata and rejects conflicting attribution", () => {
    const nested = {
      ...identity,
      request_kind: "turn",
      thread_source: "subagent",
      subagent_kind: "thread_spawn",
      auto_review_enabled: true,
      node_repl_auto_review_required: false,
      [CODEX_INFERENCE_GENERATION_KEY]: "generation",
    };
    const flat = {
      session_id: "session",
      turn_id: "turn",
      parent_turn_id: "parent-turn",
      root_turn_id: "root-turn",
      "x-codex-parent-thread-id": "parent",
      "x-openai-subagent": "collab_spawn",
    };
    const source = request("child", "generation", nested, flat);
    const headers = {
      "session-id": "session",
      "thread-id": "child",
      "x-codex-parent-thread-id": "parent",
      "x-openai-subagent": "collab_spawn",
      "x-codex-turn-metadata": JSON.stringify(nested),
    };
    expect(readCodexInferenceMetadata(source, headers)).toMatchObject({
      ...expectedIdentity,
      requestKind: "turn",
      threadSource: "subagent",
      subagent: "collab_spawn",
      subagentKind: "thread_spawn",
      autoReviewEnabled: true,
      nodeReplAutoReviewRequired: false,
      generation: "generation",
    });
    for (const key of ["thread-id", "x-codex-parent-thread-id", "x-openai-subagent"]) {
      rejectsMetadata(source, { ...headers, [key]: "other" });
    }
    for (const key of ["session_id", "turn_id", "parent_turn_id", "root_turn_id"]) {
      rejectsMetadata(request("child", "generation", nested, { ...flat, [key]: "other" }));
    }
    rejectsMetadata(source, {
      ...headers,
      "x-codex-turn-metadata": JSON.stringify({ ...nested, auto_review_enabled: false }),
    });
  });

  it("uses current WS frame identities and checks only the session-stable handshake source", () => {
    const source = request("child", "current-generation", identity);
    const headers = {
      "session-id": "previous-session",
      "thread-id": "previous-thread",
      "x-codex-parent-thread-id": "previous-parent",
      "x-openai-subagent": "guardian",
      "x-codex-turn-metadata": JSON.stringify({
        thread_id: "previous-thread",
        turn_id: "previous-turn",
        parent_turn_id: "previous-parent-turn",
        root_turn_id: "previous-root-turn",
        [CODEX_INFERENCE_GENERATION_KEY]: "previous-generation",
      }),
    };
    expect(readCodexInferenceMetadata(source, headers, "websocket")).toMatchObject({
      ...expectedIdentity,
      generation: "current-generation",
      subagent: "guardian",
    });
    rejectsMetadata(source, headers, "http");
    expect(() =>
      readCodexInferenceMetadata(
        request("current-thread", undefined, {}, { "x-openai-subagent": "review" }),
        headers,
        "websocket",
      ),
    ).toThrow("subagent metadata disagrees");
  });
  it("forks the retained prepared prefix after parent cleanup under only the new root's authority", async () => {
    const parentAuthority = new AbortController();
    const { context, controller, register, prepare, rejects } = fixture(() =>
      parentAuthority.signal.throwIfAborted(),
    );
    const parent = await register("private persona\n\nskills\n\nmemory");
    const expectedInput = prepare(request("root", parent.generation)).body.input;
    expect(expectedInput).toEqual([
      ...(request("root").input as JsonObject[]),
      relay("private persona\n\nskills\n\nmemory"),
    ]);
    parent.release();
    controller.abort();
    parentAuthority.abort(new Error("parent authority ended"));
    rejects(request("root", parent.generation), "current admitted");
    let forkActive = true;
    const forkController = new AbortController();
    const fork = await forkContext(context, {
      signal: forkController.signal,
      assertCurrent: () => {
        if (!forkActive) {
          throw new Error("fork authority ended");
        }
      },
    });
    const source = request("fork", fork.generation);
    const prepared = prepare(source);
    expect(prepared.body.input).toEqual(expectedInput);
    expect(prepared.body.instructions).toBe("native base");
    parent.release();
    expect(prepare(source).body.input).toEqual(expectedInput);
    rejects(request("fork", parent.generation), "current admitted");
    await expect(
      forkContext(context, { sourceThreadId: "missing", threadId: "another" }),
    ).rejects.toThrow("prepared parent");
    context.forget("root");
    await expect(forkContext(context, { threadId: "later" })).rejects.toThrow("prepared parent");
    expect(prepare(source).body.input).toEqual(expectedInput);
    forkActive = false;
    rejects(source, "fork authority ended");
    forkActive = true;
    forkController.abort();
    expect(() => prepared.assertCurrent()).toThrow();
    rejects(source, "current admitted");
  });

  it("preserves parent tool declarations but uses native history after a WebSocket continuation", async () => {
    const { context, register, prepare } = fixture();
    const parent = await register("private");
    const declarations = {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "custom", name: "exec", description: "exact catalog including web.run" }],
    };
    prepare({
      ...request("root", parent.generation),
      input: [declarations, { role: "user", content: "parent task" }],
    });
    prepare({
      ...request("root", parent.generation),
      previous_response_id: "parent-response",
      input: [{ type: "function_call_output", call_id: "call", output: "one" }],
    });
    parent.release();
    const fork = await forkContext(context);
    const history = [
      { role: "user", content: "native reconstructed parent task" },
      { role: "assistant", content: "native reconstructed answer" },
      { role: "user", content: "side question" },
    ];
    const prepared = prepare({
      ...request("fork", fork.generation),
      input: [{ ...declarations, tools: [] }, ...history],
    }).body;
    expect(prepared.input).toEqual([declarations, ...history, relay("private")]);
    expect(prepared.tool_choice).toBe("none");
    expect(prepared).not.toHaveProperty("previous_response_id");
  });

  it("falls back to native reconstruction when the global wire-prefix LRU evicts a session", async () => {
    const contexts = [fixture(), fixture(), fixture()] as const;
    // Three incoming frames fit. After instruction injection the prepared frames exceed 32 MiB.
    const payload = "x".repeat(Math.floor((32 * 1024 * 1024) / 3) - 4096);
    const text = "\u0001".repeat(4096);
    const prepareParent = async (index: 0 | 1 | 2) => {
      const { context, controller, register } = contexts[index];
      const parent = await register(text, "parent");
      const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
      const requestBytes = Buffer.from(
        JSON.stringify({
          ...request("parent", parent.generation),
          input: [{ role: "user", content: payload }],
        }),
      );
      const prepared = await dispatch.prepare(
        requestBytes,
        "/responses",
        {},
        controller.signal,
        "websocket",
      );
      prepared.release();
      parent.release();
    };
    const fork = (index: 0 | 1 | 2) =>
      forkContext(contexts[index].context, { sourceThreadId: "parent" });
    await prepareParent(0);
    await prepareParent(1);
    (await fork(0)).release();
    await prepareParent(2);
    for (const index of [0, 1, 2] as const) {
      const child = await fork(index);
      const rebuilt = {
        ...request("fork", child.generation),
        instructions: "rebuilt",
        input: [
          { role: "user", content: payload },
          { role: "user", content: "side question" },
        ],
      };
      const prepared = contexts[index].prepare(rebuilt).body;
      expect(prepared.instructions).toBe(index === 1 ? "rebuilt" : "native base");
      expect(relayIndexes(prepared)).toEqual([index === 1 ? 2 : 1]);
      expect(prepared.input).toHaveLength(3);
      child.release();
    }
  });

  it("keeps inherited declarations charged across successive continuations", async () => {
    const { context, register, prepare } = fixture();
    const parent = await register("private");
    const schema = "é".repeat((7 * 1024 * 1024) / 2);
    prepare({
      ...request("root", parent.generation),
      tools: [{ type: "function", name: "fixture", description: schema }],
      input: [{ type: "additional_tools", tools: [{ type: "custom", description: schema }] }],
    });
    for (const response of ["first", "second", "third"]) {
      prepare({
        ...request("root", parent.generation),
        previous_response_id: response,
        input: [],
      });
    }
    const fork = await forkContext(context);
    const forked = prepare(request("fork", fork.generation)).body;
    expect(forked.instructions).toBe("native base");
    expect(relayIndexes(forked)).toHaveLength(1);
    fork.release();

    const other = await register("", "other");
    prepare({
      ...request("other", other.generation),
      input: [{ role: "user", content: "x".repeat(19 * 1024 * 1024) }],
    });
    const rebuilt = await forkContext(context);
    const rebuiltBody = prepare({
      ...request("fork", rebuilt.generation),
      instructions: "rebuilt",
    }).body;
    expect(rebuiltBody.instructions).toBe("rebuilt");
    expect(relayIndexes(rebuiltBody)).toHaveLength(1);
  });

  it("drops a released fork's relay placement but keeps an ordinary thread's", async () => {
    const { context, register, prepare } = fixture();
    const parent = await register("context A");
    prepare(request("root", parent.generation));
    const first = await forkContext(context);
    prepare(request("fork", first.generation));
    first.release();
    parent.release();

    const changed = await register("context B");
    prepare(request("root", changed.generation));
    const second = await forkContext(context);
    const question = { role: "user", content: "second side question" };
    expect(
      prepare({
        ...request("fork", second.generation),
        previous_response_id: "fork-response",
        input: [question],
      }).body.input,
    ).toEqual([question]);
    second.release();

    changed.release();
    const next = await register("context B");
    const continued = prepare({
      ...request("root", next.generation),
      previous_response_id: "root-response",
      input: [{ role: "user", content: "next turn" }],
    }).body;
    expect(relayIndexes(continued)).toEqual([]);
  });

  it("refreshes and removes parent instructions without rewriting native history or affecting children", async () => {
    const { context, register, prepare, rejects } = fixture();
    const first = await register("persona A");
    const source = request("root", first.generation);
    const original = structuredClone(source);
    const prepared = prepare(source);
    expect(prepared.body).toEqual({
      ...source,
      input: [...(source.input as JsonObject[]), relay("persona A")],
    });
    expect(source).toEqual(original);
    const second = await register("persona B");
    first.release();
    expect(prepared.signal?.aborted).toBe(true);
    expect(() => prepared.assertCurrent()).toThrow();
    rejects(source, "current admitted");
    expect(prepare(request("root", second.generation)).body).toEqual({
      ...request("root", second.generation),
      input: [...(source.input as JsonObject[]), relay("persona A"), relay("persona B")],
    });
    const child = request("child", second.generation, {
      parent_thread_id: "root",
      subagent_kind: "collab_spawn",
    });
    expect(prepare(child).body).toEqual(child);
    const removed = await register("");
    const after = request("root", removed.generation);
    expect(prepare(after).body).toEqual(after);
    context.close();
    rejects(after, "closed");
  });

  it("keeps parent-local text at one input position so warm requests reuse the cached prefix", async () => {
    const { register, prepare } = fixture();
    const first = await register("turn context");
    const user = { role: "user", content: "first task" };
    const firstInput = [...(request("root").input as JsonObject[]), user];
    const opened = prepare({ ...request("root", first.generation), input: firstInput }).body;
    expect(opened.instructions).toBe("native base");
    expect(opened.input).toEqual([...firstInput, relay("turn context")]);
    const delta = { ...request("root", first.generation), previous_response_id: "r1", input: [] };
    expect(prepare(delta).body).toEqual(delta);
    const answer = { role: "assistant", content: "first answer" };
    const nextTurn = [...firstInput, answer, { role: "user", content: "second task" }];
    const second = await register("turn context");
    first.release();
    const warm = prepare({ ...request("root", second.generation), input: nextTurn }).body;
    expect(warm.input).toEqual([...firstInput, relay("turn context"), ...nextTurn.slice(2)]);
    const compacted = [
      ...(request("root").input as JsonObject[]),
      { role: "user", content: "summary" },
    ];
    expect(prepare({ ...request("root", second.generation), input: compacted }).body.input).toEqual(
      [...compacted, relay("turn context")],
    );
    const changed = await register("changed context");
    second.release();
    expect(prepare({ ...request("root", changed.generation), input: nextTurn }).body.input).toEqual(
      [...nextTurn, relay("changed context")],
    );
    const startup = { ...request("root", undefined, { request_kind: "prewarm" }), generate: false };
    expect(prepare(startup).body).toEqual(startup);
    const unprimed = {
      ...request("root", changed.generation),
      previous_response_id: "r2",
      input: [],
    };
    expect(prepare(unprimed).body.input).toEqual([relay("changed context")]);
    const withdrawn = await register("");
    changed.release();
    const withdrawnRequest = { ...request("root", withdrawn.generation), input: nextTurn };
    expect(prepare(withdrawnRequest).body).toEqual(withdrawnRequest);
    const restored = await register("changed context");
    withdrawn.release();
    expect(
      prepare({ ...request("root", restored.generation), input: nextTurn }).body.input,
    ).toEqual([...nextTurn, relay("changed context")]);
  });

  it("replays earlier relay copies in place when the text changes, keeping each request a prefix of the next", async () => {
    const { register, prepare } = fixture();
    const native = [...(request("root").input as JsonObject[])];
    let previous: unknown[] = [];
    let registration: Awaited<ReturnType<typeof register>> | undefined;
    const turn = async (text: string, index: number) => {
      const next = await register(text);
      registration?.release();
      registration = next;
      native.push({ role: "user", content: `task ${index}` });
      const sent = prepare({ ...request("root", next.generation), input: [...native] }).body
        .input as unknown[];
      expect(sent.slice(0, previous.length)).toEqual(previous);
      previous = sent;
      native.push({ role: "assistant", content: `answer ${index}` });
      return sent;
    };
    await turn("text A", 1);
    await turn("text A", 2);
    await turn("text B", 3);
    const last = await turn("text A", 4);
    expect(last).toEqual([
      native[0],
      native[1],
      relay("text A"),
      ...native.slice(2, 6),
      relay("text B"),
      ...native.slice(6, 8),
      relay("text A"),
    ]);
    const compacted = [...native.slice(0, 1), { role: "user", content: "summary" }];
    const summary = await register("text B");
    registration?.release();
    expect(
      prepare({ ...request("root", summary.generation), input: compacted }).body.input,
    ).toEqual([...compacted, relay("text B")]);
  });

  it("requires exact physical owner, root identity and admitted generation", async () => {
    const authority = new AbortController();
    const { register, prepare, rejects } = fixture(() => authority.signal.throwIfAborted());
    const registration = await register("private");
    const source = request("root", registration.generation);
    const prepared = prepare(source);
    rejects(request("other", registration.generation), "current admitted");
    expect(() => createCodexInferenceContext(() => {}).prepare(source)).toThrow("current admitted");
    rejects(request("root"), "current admitted");
    rejects(
      wire(
        { request_kind: "turn", [CODEX_INFERENCE_GENERATION_KEY]: registration.generation },
        { thread_id: "root" },
      ),
      "native thread metadata",
    );
    rejects(
      request("root", registration.generation, {}, { thread_id: "conflicting-root" }),
      "metadata disagrees",
    );
    authority.abort(new Error("owner retired"));
    expect(() => prepared.assertCurrent()).toThrow("owner retired");
    rejects(source, "owner retired");
  });

  it("does not contaminate local compaction, memory, review or unadmitted startup prewarm", async () => {
    const { prepare, register } = fixture();
    const registration = await register("persona B");
    const exclusions: JsonObject[] = [
      { request_kind: "compaction" },
      { request_kind: "memory" },
      { subagent_kind: "review" },
    ];
    for (const extra of exclusions) {
      const source = request("root", registration.generation, extra);
      expect(prepare(source).body).toEqual(source);
    }
    const memory = wire(
      { request_kind: "memory" },
      { thread_id: "memory-thread" },
      { instructions: "native memory instructions", input: [] },
    );
    expect(prepare(memory).body).toEqual(memory);
    expect(readCodexInferenceMetadata(memory)).toMatchObject({
      threadId: "memory-thread",
      requestKind: "memory",
    });
    const classifierIdentity = {
      thread_id: "classifier-connection",
      parent_turn_id: "parent-turn",
    };
    const classifier = wire(
      {
        ...classifierIdentity,
        root_turn_id: "root-turn",
        guardian_classifier_source_thread_id: "root",
        thread_source: "guardian_classifier",
      },
      { ...classifierIdentity, "x-openai-subagent": "guardian" },
      { instructions: "native classifier instructions", input: [] },
    );
    const classifierMetadata = readCodexInferenceMetadata(classifier);
    expect(classifierMetadata).toMatchObject({
      threadId: "classifier-connection",
      parentTurnId: "parent-turn",
      rootTurnId: "root-turn",
      guardianClassifierSourceThreadId: "root",
      subagent: "guardian",
    });
    expect(classifierMetadata.requestKind).toBeUndefined();
    expect(prepare(classifier, classifierMetadata).body).toBe(classifier);
    const rootWithClassifierHint = request("root", registration.generation, {
      guardian_classifier_source_thread_id: "root",
    });
    expect(prepare(rootWithClassifierHint).body.input).toContainEqual(relay("persona B"));
    const startup = { ...request("root", undefined, { request_kind: "prewarm" }), generate: false };
    expect(prepare(startup).body).toEqual(startup);
    expect(prepare(request("root", registration.generation)).body.input).toContainEqual(
      relay("persona B"),
    );
  });

  it("bounds retained prefixes independently of completed turn registrations", async () => {
    const { context, controller, register: registerRoot } = fixture();
    const register = (threadId: string) => registerRoot("prepared", threadId);
    for (let index = 0; index < 256; index += 1) {
      (await register(`thread-${index}`)).release();
    }
    await expect(register("overflow")).rejects.toThrow("prepared inference prefix limit");
    context.forget("thread-0");
    const replacement = await register("replacement");
    replacement.release();
    const fork = await forkContext(context, {
      sourceThreadId: "replacement",
      threadId: "side",
      signal: controller.signal,
    });
    expect(context.prepare(request("side", fork.generation)).body.input).toContainEqual(
      relay("prepared"),
    );
    context.close();
    await expect(
      forkContext(context, { sourceThreadId: "replacement", threadId: "after-close" }),
    ).rejects.toThrow("closed");
  });

  it("bounds context and rejects invalid requests or aborted registrations", async () => {
    const { controller, register, prepare, rejects } = fixture();
    await expect(register("x".repeat(256 * 1024 + 1))).rejects.toThrow("limit");
    const registered = await register("private");
    const source = request("root", registered.generation);
    rejects({ ...source, instructions: null }, "instructions");
    rejects({ instructions: "base" }, "metadata");
    const invalidMetadata: JsonObject[] = [
      { thread_id: "x".repeat(257) },
      { auto_review_enabled: "true" },
    ];
    for (const extra of invalidMetadata) {
      rejects(request("root", registered.generation, extra), "metadata");
    }
    rejects(
      { client_metadata: { "x-codex-turn-metadata": "x".repeat(1024 * 1024 + 1) } },
      "bounded native metadata",
    );
    rejects(request("root", registered.generation, { request_kind: "other" }), "purpose");
    const prepared = prepare(source);
    controller.abort();
    expect(prepared.signal?.aborted).toBe(true);
    rejects(source, "current admitted");
  });
});
