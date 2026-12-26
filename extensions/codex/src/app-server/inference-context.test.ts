import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CODEX_INFERENCE_GENERATION_KEY,
  createCodexInferenceContext,
} from "./inference-context.js";
import { createCodexInferenceDispatch } from "./inference-dispatch.js";
import { readCodexInferenceMetadata } from "./inference-metadata.js";
import { CodexInferenceReplayError } from "./inference-transport.js";
import type { JsonObject } from "./protocol.js";

const nativeCatalog = { role: "developer", content: "native catalog collaboration" };

function wire(nested: JsonObject, flat: JsonObject = {}, body: JsonObject = {}): JsonObject {
  return {
    instructions: "native base",
    input: [nativeCatalog],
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

const contextMessage = (text: string) => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }],
});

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
  it.each(["", "private"])("does not parse or serialize retained history (%j)", async (text) => {
    const { context, controller, register } = fixture();
    const parent = await register(text);
    const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
    const input = [
      { role: "user", content: 'Synthetic text }, "model": "nested" \\ 🦞\n'.repeat(20_000) },
    ];
    const tools = [{ name: "inspect", description: "Synthetic schema." }];
    const source = { ...request("root", parent.generation), input, tools };
    const requestBytes = Buffer.from(JSON.stringify(source));
    const parse = vi.spyOn(JSON, "parse");
    const stringify = vi.spyOn(JSON, "stringify");
    let prepared: Awaited<ReturnType<typeof dispatch.prepare>>;
    try {
      prepared = await dispatch.prepare(
        requestBytes,
        "/responses",
        {},
        controller.signal,
        "websocket",
      );
      const parsedBytes = parse.mock.calls.reduce(
        (total, [value]) => total + Buffer.byteLength(value),
        0,
      );
      const serializedBytes = stringify.mock.results.reduce(
        (total, result) =>
          total + (typeof result.value === "string" ? Buffer.byteLength(result.value) : 0),
        0,
      );
      expect(parsedBytes).toBeLessThan(1024);
      expect(serializedBytes).toBeLessThan(1024);
      prepared.release();
    } finally {
      parse.mockRestore();
      stringify.mockRestore();
    }
    if (text) {
      expect(JSON.parse(prepared.bytes.toString())).toEqual({
        ...source,
        input: [...input, contextMessage("private")],
      });
    } else {
      expect(prepared.bytes).toBe(requestBytes);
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

  it.each([
    ["none", 0],
    ["medium", undefined],
  ] as const)(
    "sends temperature with %s reasoning only when the API accepts it",
    async (effort, temperature) => {
      const { context, controller, prepare } = fixture();
      const bounded = await context.register({
        threadId: "bounded",
        text: "",
        signal: controller.signal,
        assertCurrent: () => {},
        retainPrefix: false,
        streamParams: { maxTokens: 37, temperature: 0 },
      });
      const { body } = prepare({
        ...request("bounded", bounded.generation),
        reasoning: { effort },
      });
      expect(body.max_output_tokens).toBe(37);
      expect(body.temperature).toBe(temperature);
    },
  );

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
    const { context, controller, register, prepare } = fixture();
    const parent = await register("private");
    const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
    const send = async (body: JsonObject) => {
      const prepared = await dispatch.prepare(
        Buffer.from(JSON.stringify(body)),
        "/responses",
        {},
        controller.signal,
        "websocket",
      );
      prepared.release();
    };
    const declarations = {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "custom", name: "exec", description: "Synthetic catalog. ".repeat(20_000) }],
    };
    await send({
      ...request("root", parent.generation),
      input: [declarations, { role: "user", content: "parent task" }],
      tools: declarations.tools,
    });
    const parse = vi.spyOn(JSON, "parse");
    try {
      await send({
        ...request("root", parent.generation),
        previous_response_id: "parent-response",
        input: [{ type: "function_call_output", call_id: "call", output: "one" }],
      });
      expect(
        parse.mock.calls.reduce((total, [value]) => total + Buffer.byteLength(value), 0),
      ).toBeLessThan(1024);
    } finally {
      parse.mockRestore();
    }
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
    expect(prepared.input).toEqual([
      declarations,
      history[0],
      contextMessage("private"),
      ...history.slice(1),
    ]);
    expect(prepared.tools).toEqual(declarations.tools);
    expect(prepared.tool_choice).toBe("none");
    expect(prepared).not.toHaveProperty("previous_response_id");
  });

  it("evicts fork snapshots when retained buffers and decoded instructions exceed the budget", async () => {
    const contexts = [fixture(), fixture(), fixture()] as const;
    const text = "\u0001".repeat(4096);
    const perSnapshot = Math.floor((32 * 1024 * 1024) / 3);
    const payload = "x".repeat(perSnapshot - Buffer.byteLength(JSON.stringify(text)) - 4096);
    const prepareParent = async (index: 0 | 1 | 2) => {
      const { context, controller, register } = contexts[index];
      const parent = await register("private", "parent");
      const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
      const requestBytes = Buffer.from(
        JSON.stringify({
          ...request("parent", parent.generation),
          instructions: text,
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
      expect(prepared.bytes.length).toBeLessThan(perSnapshot);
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
      expect(prepared.instructions === (index === 1 ? "rebuilt" : text)).toBe(true);
      expect(prepared.input).toHaveLength(3);
      child.release();
    }
  });

  it("charges the sampled context to the snapshot budget after a continuation", async () => {
    const context = createCodexInferenceContext(() => {});
    onTestFinished(() => context.close());
    const { signal } = new AbortController();
    const assertCurrent = () => {};
    const dispatch = createCodexInferenceDispatch({ context, assertCurrent });
    const text = "x".repeat(256 * 1024);
    for (let index = 0; index < 65; index += 1) {
      const threadId = `thread-${index}`;
      const parent = await context.register({ threadId, text, signal, assertCurrent });
      for (const extra of [{}, { previous_response_id: "r1" }]) {
        const bytes = Buffer.from(
          JSON.stringify({ ...request(threadId, parent.generation), ...extra }),
        );
        (await dispatch.prepare(bytes, "/responses", {}, signal, "websocket")).release();
      }
      (await context.register({ threadId, text: "newer", signal, assertCurrent })).release();
    }
    const forkedText = async (sourceThreadId: string) => {
      const fork = await forkContext(context, { sourceThreadId });
      const { body } = context.prepare({ ...request("fork", fork.generation), input: [] });
      fork.release();
      return body.input;
    };
    expect(await forkedText("thread-64")).toEqual([contextMessage(text)]);
    expect(await forkedText("thread-0")).toEqual([contextMessage("newer")]);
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
    expect(prepare(request("fork", fork.generation)).body.instructions).toBe("native base");
    fork.release();

    const other = await register("", "other");
    prepare({
      ...request("other", other.generation),
      input: [{ role: "user", content: "x".repeat(19 * 1024 * 1024) }],
    });
    const rebuilt = await forkContext(context);
    expect(
      prepare({ ...request("fork", rebuilt.generation), instructions: "rebuilt" }).body
        .instructions,
    ).toBe("rebuilt");
  });

  it("refreshes and removes parent instructions without rewriting native history or affecting children", async () => {
    const { context, register, prepare, rejects } = fixture();
    const first = await register("persona A");
    const source = request("root", first.generation);
    const original = structuredClone(source);
    const prepared = prepare(source);
    expect(prepared.body).toEqual({
      ...source,
      input: [nativeCatalog, contextMessage("persona A")],
    });
    expect(source).toEqual(original);
    const second = await register("persona B");
    first.release();
    expect(prepared.signal?.aborted).toBe(true);
    expect(() => prepared.assertCurrent()).toThrow();
    rejects(source, "current admitted");
    expect(prepare(request("root", second.generation)).body.input).toEqual([
      nativeCatalog,
      contextMessage("persona B"),
    ]);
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

  describe("on the wire", () => {
    const item = (content: string): JsonObject => ({ type: "message", role: "user", content });
    const base = item("native base");
    const added = (text: string): JsonObject => contextMessage(text);
    const prewarm = { request_kind: "prewarm", [CODEX_INFERENCE_GENERATION_KEY]: null };
    const wireFixture = async (text: string, unregistered = false) => {
      const { context, register } = fixture();
      const dispatch = createCodexInferenceDispatch({ context, assertCurrent: () => {} });
      let registration = await register(text, unregistered ? "other" : "root");
      const send = async (
        input: JsonObject[] | string,
        extra: JsonObject = {},
        metadata: JsonObject = {},
        threadId = "root",
        generation: string | undefined = registration.generation,
      ) => {
        const {
          instructions: _instructions,
          input: _input,
          ...body
        } = request(threadId, generation, metadata);
        const encoded = typeof input === "string" ? input : JSON.stringify(input);
        const source = Buffer.from(
          `${JSON.stringify({ ...body, ...extra }).slice(0, -1)},"input":${encoded}}`,
        );
        const signal = new AbortController().signal;
        const prepared = await dispatch.prepare(source, "/responses", {}, signal, "websocket");
        prepared.release();
        const sent = JSON.parse(prepared.bytes.toString());
        expect(sent).not.toHaveProperty("instructions");
        return sent.input as JsonObject[];
      };
      const nextTurn = async (next: string) => {
        registration.release();
        registration = await register(next);
      };
      return { context, send, nextTurn };
    };

    it("keeps unchanged context in place and moves only changed or compacted context", async () => {
      const { send, nextTurn } = await wireFixture("A");
      const history = [base, item("one 🦞")];
      expect(await send(history)).toEqual([...history, added("A")]);
      expect(await send([item("tool")], { previous_response_id: "r1" })).toEqual([item("tool")]);

      await nextTurn("A");
      const second = [...history, item("tool"), item("two")];
      const kept = [...history, added("A"), item("tool"), item("two")];
      expect(await send(second)).toEqual(kept);

      await nextTurn("B");
      await expect(send([item("x")], { previous_response_id: "r2" })).rejects.toThrow("in full");
      expect(await send(second)).toEqual([...second, added("B")]);

      expect(await send([base], {}, { request_kind: "compaction" })).toEqual([base]);
      const compacted = [base, item("summary")];
      expect(await send(compacted)).toEqual([...compacted, added("B")]);

      await nextTurn("");
      await expect(send([item("x")], { previous_response_id: "r3" })).rejects.toThrow("in full");
      expect(await send(compacted)).toEqual(compacted);
      expect(await send([item("x")], { previous_response_id: "r4" })).toEqual([item("x")]);
    });

    it.each(["before", "after"])(
      "replays the first request in full when prewarm runs %s registration",
      async (order) => {
        const { context, send, nextTurn } = await wireFixture("A", order === "before");
        const history = [base, item("old")];
        await send(history, { generate: false }, prewarm);
        if (order === "before") {
          await nextTurn("A");
        }
        await expect(send([item("new")], { previous_response_id: "warm" })).rejects.toBeInstanceOf(
          CodexInferenceReplayError,
        );
        const first = [...history, item("new")];
        expect(await send(first)).toEqual([...first, added("A")]);
        await send([item("tool")], { previous_response_id: "r1" });
        const next = [...first, added("A"), item("tool"), item("later")];
        expect(await send([...first, item("tool"), item("later")])).toEqual(next);
        const fork = await forkContext(context);
        const question = [...first, item("tool"), item("later"), item("side question")];
        expect(await send(question, {}, {}, "fork", fork.generation)).toEqual([
          ...next,
          item("side question"),
        ]);
      },
    );

    it("does not mistake an earlier turn's chain for a resumed thread's prewarm", async () => {
      const { send, nextTurn } = await wireFixture("A");
      const history = [base, item("old")];
      await send(history);
      await send(history, { generate: false }, prewarm);
      await nextTurn("A");
      await expect(send([item("new")], { previous_response_id: "warm" })).rejects.toBeInstanceOf(
        CodexInferenceReplayError,
      );
    });

    it("reuses the parent's sent prefix in a fork, also after a continuation", async () => {
      const { context, send } = await wireFixture("A");
      const history = [base, item("one")];
      const sent = await send(history);
      const question = item("side question");
      const forked = async () => {
        const fork = await forkContext(context);
        const input = [...history, question];
        const result = await send(input, {}, {}, "fork", fork.generation);
        fork.release();
        return result;
      };
      expect(await forked()).toEqual([...sent, question]);
      await send([item("tool")], { previous_response_id: "r1" });
      expect(await forked()).toEqual([...sent, question]);
    });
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
    const expectedInput = [nativeCatalog, contextMessage("persona B")];
    expect(prepare(rootWithClassifierHint).body.input).toEqual(expectedInput);
    const startup = { ...request("root", undefined, { request_kind: "prewarm" }), generate: false };
    expect(prepare(startup).body).toEqual(startup);
    expect(prepare(request("root", registration.generation)).body.input).toEqual(expectedInput);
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
    expect(context.prepare(request("side", fork.generation)).body.input).toEqual([
      nativeCatalog,
      contextMessage("prepared"),
    ]);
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
