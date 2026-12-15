/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { createApplicationGateway } from "../../test-helpers/solid-application-context.tsx";
import { modelFitTier, modelSearchOperations, type ModelSearchRow } from "./model-search.ts";

const MODEL_SEARCH_DEBOUNCE_MS = 300;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

function connect(request: GatewayRequestHandler) {
  const application = createApplicationGateway();
  application.publish({
    ...application.gateway.snapshot,
    client: createTestGatewayClient(request),
    phase: "connected",
  });
  return application;
}

const ok = (...names: string[]) => ({
  status: "ok",
  models: names.map((name) => ({ name })),
});

const names = (rows: readonly ModelSearchRow[]) => rows.map((row) => row.name);

const settle = () => vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS);

const callsTo = (request: ReturnType<typeof vi.fn<GatewayRequestHandler>>, method: string) =>
  request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const searchCalls = (request: ReturnType<typeof vi.fn<GatewayRequestHandler>>) =>
  callsTo(request, "llmman.search");
const cancelCalls = (request: ReturnType<typeof vi.fn<GatewayRequestHandler>>) =>
  callsTo(request, "llmman.search.cancel");

it("sends one request for a burst of typing, after the pause", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ok("docker.io/ai/qwen3"));
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);

  search.setQuery("q");
  search.setQuery("qw");
  await vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS - 1);
  search.setQuery("  qwen ");
  await vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS - 1);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![0]).toBe("llmman.search");
  expect(request.mock.calls[0]![1]).toEqual({ query: "qwen", searchId: expect.any(String) });
  expect(search.state.phase).toBe("ready");
  expect(search.state.loadedQuery).toBe("qwen");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
});

it("asks for the popular models at once when the box is focused empty, and only once", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ok("docker.io/ai/smollm2"));
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);

  search.open();
  await vi.advanceTimersByTimeAsync(0);
  search.open();
  await vi.advanceTimersByTimeAsync(0);

  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![1]).toEqual({ query: "", searchId: expect.any(String) });
  expect(search.state.loadedQuery).toBe("");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/smollm2"]);
});

it("shows the popular models again when the query is cleared, without waiting", async () => {
  const request = vi.fn<GatewayRequestHandler>(async (_method, params) =>
    (params as { query: string }).query ? ok("docker.io/ai/qwen3") : ok("docker.io/ai/smollm2"),
  );
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();

  search.setQuery("");
  await vi.advanceTimersByTimeAsync(0);

  expect(searchCalls(request)).toHaveLength(2);
  expect(names(search.state.rows)).toEqual(["docker.io/ai/smollm2"]);
});

it("ignores a late reply to an older query and cancels its request", async () => {
  const first = createDeferred<unknown>();
  const second = createDeferred<unknown>();
  const replies = [first, second];
  const signals: AbortSignal[] = [];
  const request = vi.fn<GatewayRequestHandler>(async (_method, _params, options) => {
    signals.push(options!.signal!);
    return replies.shift()!.promise;
  });
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qw");
  await settle();
  search.setQuery("qwen3");
  await settle();
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

  second.resolve(ok("docker.io/ai/qwen3"));
  await vi.advanceTimersByTimeAsync(0);
  first.resolve(ok("docker.io/ai/qwen2"));
  await vi.advanceTimersByTimeAsync(0);

  expect(search.state.phase).toBe("ready");
  expect(search.state.loadedQuery).toBe("qwen3");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
});

it("ignores an older failure that arrives after a newer success", async () => {
  const first = createDeferred<unknown>();
  const replies = [first.promise, Promise.resolve(ok("docker.io/ai/qwen3"))];
  const { gateway } = connect(async (method) =>
    method === "llmman.search" ? replies.shift() : { cancelled: true },
  );
  const search = modelSearchOperations(gateway);
  search.setQuery("qw");
  await settle();
  search.setQuery("qwen3");
  await settle();

  first.reject(new Error("socket closed"));
  await vi.advanceTimersByTimeAsync(0);

  expect(search.state.phase).toBe("ready");
  expect(search.state.failure).toBeNull();
});

it("keeps showing the previous rows while a newer search runs", async () => {
  const pending = createDeferred<unknown>();
  const replies = [Promise.resolve(ok("docker.io/ai/qwen2")), pending.promise];
  const { gateway } = connect(async () => replies.shift());
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();

  search.setQuery("qwen3");
  await settle();

  expect(search.state.phase).toBe("loading");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen2"]);
  pending.resolve(ok("docker.io/ai/qwen3"));
  await vi.advanceTimersByTimeAsync(0);
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
});

it("returns to the loaded results without a request when the query goes back to them", async () => {
  const pending = createDeferred<unknown>();
  const replies = [Promise.resolve(ok("docker.io/ai/qwen2")), pending.promise];
  const request = vi.fn<GatewayRequestHandler>(async () => replies.shift());
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();
  search.setQuery("qwen3");
  await settle();

  search.setQuery("qwen");
  pending.resolve(ok("docker.io/ai/qwen3"));
  await vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS);

  expect(searchCalls(request)).toHaveLength(2);
  expect(search.state.phase).toBe("ready");
  expect(search.state.loadedQuery).toBe("qwen");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen2"]);
});

it("drops a pending search, a late reply and the typed query when closed", async () => {
  const pending = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? pending.promise : { cancelled: true },
  );
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();
  search.setQuery("qwen3");

  search.close();
  await settle();
  pending.resolve(ok("docker.io/ai/qwen3"));
  await vi.advanceTimersByTimeAsync(0);

  expect(searchCalls(request)).toHaveLength(1);
  expect(search.state.phase).toBe("idle");
  expect(search.state.query).toBe("");
  expect(search.state.rows).toEqual([]);
});

it("reports a failed search and succeeds on retry for the same query", async () => {
  const replies: Array<() => unknown> = [
    () => ({ status: "failed", reason: "unreachable", message: "x" }),
    () => ok("docker.io/ai/qwen3"),
  ];
  const request = vi.fn<GatewayRequestHandler>(async () => replies.shift()!());
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();
  expect(search.state.phase).toBe("error");
  expect(search.state.failure).toEqual({ kind: "unreachable" });
  expect(search.state.rows).toEqual([]);

  search.retry();
  await vi.advanceTimersByTimeAsync(0);

  expect(searchCalls(request)).toEqual([
    { query: "qwen", searchId: expect.any(String) },
    { query: "qwen", searchId: expect.any(String) },
  ]);
  expect(search.state.phase).toBe("ready");
  expect(search.state.failure).toBeNull();
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
});

it.each([
  ["unsupported", { kind: "unsupported" }],
  ["keyRequired", { kind: "keyRequired" }],
  ["keyRejected", { kind: "keyRejected" }],
  ["timeout", { kind: "timeout" }],
  ["registry", { kind: "registry" }],
  ["failed", { kind: "message", message: "llmman could not search models (HTTP 500)." }],
])("maps a %s failure from the Gateway", async (reason, failure) => {
  const { gateway } = connect(async () => ({
    status: "failed",
    reason,
    message: "llmman could not search models (HTTP 500).",
  }));
  const search = modelSearchOperations(gateway);

  search.setQuery("qwen");
  await settle();

  expect(search.state.failure).toEqual(failure);
});

it("reports a request that throws with its message", async () => {
  const { gateway } = connect(async () => {
    throw new Error("socket closed");
  });
  const search = modelSearchOperations(gateway);

  search.setQuery("qwen");
  await settle();

  expect(search.state.phase).toBe("error");
  expect(search.state.failure).toEqual({ kind: "message", message: "socket closed" });
});

it.each([
  ["no reply", undefined],
  ["a reply of the wrong type", "ok"],
  ["a reply without rows", { status: "ok" }],
  ["a failure without a known reason or message", { status: "failed" }],
])("treats %s as an unexpected reply", async (_name, reply) => {
  const { gateway } = connect(async () => reply);
  const search = modelSearchOperations(gateway);

  search.setQuery("qwen");
  await settle();

  expect(search.state.phase).toBe("error");
  expect(search.state.failure).toEqual({ kind: "unexpected" });
});

it("keeps only well-formed rows from a reply", async () => {
  const { gateway } = connect(async () => ({
    status: "ok",
    models: [
      null,
      { name: 3 },
      { name: "" },
      {
        name: "hf.co/o/r",
        registry: "huggingface",
        pulls: 10,
        likes: -1,
        updated: "2026-01-01T00:00:00Z",
        size: "big",
        fit: 55,
      },
      { name: "docker.io/ai/x", registry: "other" },
    ],
  }));
  const search = modelSearchOperations(gateway);

  search.setQuery("x");
  await settle();

  expect(search.state.rows).toEqual([
    {
      name: "hf.co/o/r",
      registry: "huggingface",
      pulls: 10,
      updated: "2026-01-01T00:00:00Z",
      fit: 55,
    },
    { name: "docker.io/ai/x" },
  ]);
});

it("drops everything, including a reply still in flight, when the connection changes", async () => {
  const pending = createDeferred<unknown>();
  const signals: AbortSignal[] = [];
  const application = connect(async (_method, _params, options) => {
    signals.push(options!.signal!);
    return pending.promise;
  });
  const search = modelSearchOperations(application.gateway);
  search.setQuery("qwen");
  await settle();
  expect(search.state.phase).toBe("loading");
  expect(signals[0]!.aborted).toBe(false);

  (application.gateway as { connectionRevision: number }).connectionRevision = 1;
  application.publish({ ...application.gateway.snapshot });
  expect(signals[0]!.aborted).toBe(true);
  pending.resolve(ok("docker.io/ai/qwen3"));
  await vi.advanceTimersByTimeAsync(0);

  expect(search.state.phase).toBe("idle");
  expect(search.state.query).toBe("");
  expect(search.state.rows).toEqual([]);
});

it("sends nothing while no Gateway client is connected", async () => {
  const application = createApplicationGateway();
  const search = modelSearchOperations(application.gateway);

  search.setQuery("qwen");
  await settle();
  search.open();

  expect(search.state.phase).toBe("idle");
});

it.each([
  [0, "comfortable"],
  [60, "comfortable"],
  [61, "tight"],
  [90, "tight"],
  [91, "high"],
  [400, "high"],
  [undefined, null],
])("classifies a fit of %s as %s", (fit, tier) => {
  expect(modelFitTier(fit)).toBe(tier);
});

it("retires the older query as soon as the input changes, before the pause ends", async () => {
  const first = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? first.promise : { cancelled: true },
  );
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qw");
  await settle();
  expect(search.state.phase).toBe("loading");

  search.setQuery("qwen");
  first.resolve(ok("docker.io/ai/qwen2"));
  await vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS - 1);

  expect(search.state.rows).toEqual([]);
  expect(search.state.loadedQuery).toBe("");
  expect(search.state.phase).toBe("loading");
  expect(searchCalls(request)).toHaveLength(1);
});

it("does not publish an older failure under a newer input either", async () => {
  const first = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? first.promise : { cancelled: true },
  );
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qw");
  await settle();

  search.setQuery("qwen");
  first.resolve({ status: "failed", reason: "unreachable", message: "x" });
  await vi.advanceTimersByTimeAsync(MODEL_SEARCH_DEBOUNCE_MS - 1);

  expect(search.state.phase).toBe("loading");
  expect(search.state.failure).toBeNull();
});

it("keeps accepted rows as interim content while the next query waits and runs", async () => {
  const replies = [Promise.resolve(ok("docker.io/ai/qwen2")), createDeferred<unknown>().promise];
  const { gateway } = connect(async (method) =>
    method === "llmman.search" ? replies.shift() : { cancelled: true },
  );
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");
  await settle();

  search.setQuery("qwen3");

  expect(search.state.phase).toBe("loading");
  expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen2"]);
});

it("searches again when reopened after closing with a pause still pending", async () => {
  const request = vi.fn<GatewayRequestHandler>(async (_method, params) =>
    (params as { query?: string }).query ? ok("docker.io/ai/qwen3") : ok("docker.io/ai/smollm2"),
  );
  const { gateway } = connect(request);
  const search = modelSearchOperations(gateway);
  search.setQuery("qwen");

  search.close();
  await settle();
  expect(searchCalls(request)).toEqual([]);
  expect(search.state.query).toBe("");
  search.open();
  await vi.advanceTimersByTimeAsync(0);

  expect(searchCalls(request)).toEqual([{ query: "", searchId: expect.any(String) }]);
  expect(names(search.state.rows)).toEqual(["docker.io/ai/smollm2"]);
});

describe("cancelling the Gateway search", () => {
  const holding = () => {
    const request = vi.fn<GatewayRequestHandler>(async (method) =>
      method === "llmman.search" ? createDeferred<unknown>().promise : { cancelled: true },
    );
    const application = connect(request);
    return { request, application, search: modelSearchOperations(application.gateway) };
  };
  const sentId = (request: ReturnType<typeof vi.fn<GatewayRequestHandler>>, index: number) =>
    (searchCalls(request)[index] as { searchId: string }).searchId;

  it("cancels the search that was in flight when a newer query is typed", async () => {
    const { request, search } = holding();
    search.setQuery("a");
    await settle();

    search.setQuery("ab");
    await settle();

    expect(cancelCalls(request)).toEqual([{ searchId: sentId(request, 0) }]);
    expect(searchCalls(request)).toHaveLength(2);
    expect(sentId(request, 1)).not.toBe(sentId(request, 0));
  });

  it("cancels the in-flight search when the input is cleared", async () => {
    const { request, search } = holding();
    search.setQuery("a");
    await settle();

    search.setQuery("");

    expect(cancelCalls(request)).toEqual([{ searchId: sentId(request, 0) }]);
  });

  it("cancels the in-flight search when the panel closes", async () => {
    const { request, search } = holding();
    search.setQuery("a");
    await settle();

    search.close();

    expect(cancelCalls(request)).toEqual([{ searchId: sentId(request, 0) }]);
  });

  it("cancels the in-flight search when the connection changes", async () => {
    const { request, search, application } = holding();
    search.setQuery("a");
    await settle();

    (application.gateway as { connectionRevision: number }).connectionRevision = 1;
    application.publish({ ...application.gateway.snapshot });

    expect(cancelCalls(request)).toEqual([{ searchId: sentId(request, 0) }]);
  });

  it("sends no cancel once the search has been answered, or before anything was sent", async () => {
    const request = vi.fn<GatewayRequestHandler>(async () => ok("docker.io/ai/qwen3"));
    const { gateway } = connect(request);
    const search = modelSearchOperations(gateway);
    search.setQuery("qw");
    search.setQuery("qwe");
    await settle();

    search.setQuery("qwen");
    search.close();

    expect(cancelCalls(request)).toEqual([]);
  });

  it("ignores a cancel request that fails", async () => {
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "llmman.search.cancel") {
        throw new Error("socket closed");
      }
      return createDeferred<unknown>().promise;
    });
    const { gateway } = connect(request);
    const search = modelSearchOperations(gateway);
    search.setQuery("a");
    await settle();

    search.close();
    await vi.advanceTimersByTimeAsync(0);

    expect(search.state.phase).toBe("idle");
  });
});

describe("selected agent", () => {
  it("sends the agent id with typed and popular searches, and none when no agent is selected", async () => {
    const request = vi.fn<GatewayRequestHandler>(async () => ok("docker.io/ai/qwen3"));
    const { gateway } = connect(request);
    const search = modelSearchOperations(gateway);

    search.useAgent(() => "writer");
    search.open();
    await vi.advanceTimersByTimeAsync(0);
    search.setQuery("qwen");
    await settle();
    search.close();
    search.useAgent(() => "");
    search.open();
    await vi.advanceTimersByTimeAsync(0);

    expect(searchCalls(request)).toEqual([
      { query: "", searchId: expect.any(String), agentId: "writer" },
      { query: "qwen", searchId: expect.any(String), agentId: "writer" },
      { query: "", searchId: expect.any(String) },
    ]);
  });

  it("sends the newly announced agent with the next search and ignores a late reply for the previous agent after close", async () => {
    const pending = createDeferred<unknown>();
    const request = vi.fn<GatewayRequestHandler>(async (method, params) => {
      if (method === "llmman.search") {
        return (params as { agentId?: string }).agentId === "writer"
          ? pending.promise
          : ok("docker.io/ai/qwen3");
      }
      return { cancelled: true };
    });
    const { gateway } = connect(request);
    const search = modelSearchOperations(gateway);
    search.useAgent(() => "writer");
    search.setQuery("llama");
    await settle();
    const writerSearch = searchCalls(request)[0] as { searchId: string };

    search.close();
    search.useAgent(() => "main");
    pending.resolve(ok("hf.co/writer/only"));
    await vi.advanceTimersByTimeAsync(0);

    expect(cancelCalls(request)).toEqual([{ searchId: writerSearch.searchId }]);
    expect(search.state).toMatchObject({ phase: "idle", query: "", rows: [], loadedQuery: "" });
    search.setQuery("qwen");
    await settle();
    expect(searchCalls(request)[1]).toMatchObject({ query: "qwen", agentId: "main" });
    expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
  });

  it("does not clear what the person typed or the results when an agent is announced", async () => {
    const request = vi.fn<GatewayRequestHandler>(async () => ok("docker.io/ai/qwen3"));
    const { gateway } = connect(request);
    const search = modelSearchOperations(gateway);
    search.setQuery("qwen");
    await settle();
    search.setQuery("qwen3");

    search.useAgent(() => "writer");

    expect(search.state.query).toBe("qwen3");
    expect(names(search.state.rows)).toEqual(["docker.io/ai/qwen3"]);
    expect(cancelCalls(request)).toEqual([]);
  });
});
