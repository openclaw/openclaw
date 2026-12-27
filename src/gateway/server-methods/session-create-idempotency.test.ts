import { afterEach, expect, it, vi } from "vitest";
import { SESSION_CREATE_IDEMPOTENCY_RETENTION_MS } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { DEDUPE_MAX } from "../server-constants.js";
import { idempotentSessionCreate } from "./session-create-idempotency.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlerOptions,
  RespondFn,
} from "./types.js";

afterEach(() => vi.restoreAllMocks());
const hello = { agentId: "main", idempotencyKey: "create-once", message: "hello" };

function createFixture(
  handler?: GatewayRequestHandler,
  replay?: Parameters<typeof idempotentSessionCreate>[1],
) {
  const context = { dedupe: new Map() } as GatewayRequestContext;
  const execute = vi.fn<GatewayRequestHandler>(
    handler ??
      ((request) =>
        request.respond(true, { key: `agent:main:${String(request.params.idempotencyKey)}` })),
  );
  const wrapped = idempotentSessionCreate(execute, replay);
  const client = {
    authenticatedUserId: "owner",
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "test", version: "1", platform: "test", mode: "test" },
      device: {
        id: "device",
        publicKey: "key",
        signature: "signature",
        signedAt: 1,
        nonce: "nonce",
      },
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
    },
  } satisfies NonNullable<GatewayRequestHandlerOptions["client"]>;

  function invoke(
    params: Record<string, unknown> = { agentId: "main", idempotencyKey: "create-once" },
    connection: typeof client = client,
  ) {
    const respond = vi.fn<RespondFn>();
    const request: GatewayRequestHandlerOptions = {
      req: { type: "req", id: "1", method: "sessions.create" },
      params,
      client: connection,
      context,
      respond,
      isWebchatConnect: () => false,
    };
    return { done: Promise.resolve(wrapped(request)), respond };
  }

  async function call(...args: Parameters<typeof invoke>) {
    const { done, respond } = invoke(...args);
    await done;
    return respond;
  }
  const connection = (overrides: Partial<typeof client.connect>) => ({
    ...client,
    connect: { ...client.connect, ...overrides },
  });
  return { client, connection, context, execute, invoke, call };
}

function expectCached(respond: RespondFn, key: string) {
  expect(respond).toHaveBeenCalledWith(true, { key }, undefined, { cached: true });
}

function expectRejected(respond: RespondFn, code: string, message?: unknown) {
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ code, ...(message ? { message } : {}) }),
  );
}

it("replays reordered requests and added authorization without accepting downgraded scopes", async () => {
  const { client, connection, context, execute, call } = createFixture();
  await call(hello);
  context.dedupe.clear();

  const added = await call(
    { message: "hello", idempotencyKey: "create-once", agentId: "main" },
    connection({ scopes: ["operator.write", "operator.read", "operator.admin"] }),
  );
  expect(execute).toHaveBeenCalledOnce();
  expectCached(added, "agent:main:create-once");

  const downgraded = await call(hello, connection({ scopes: ["operator.write"] }));
  expectRejected(downgraded, "FORBIDDEN", "missing scope: operator.admin");
  expect(execute).toHaveBeenCalledOnce();

  const changedRole = await call(hello, connection({ role: "node" }));
  expectRejected(changedRole, "FORBIDDEN");
  expect(execute).toHaveBeenCalledOnce();

  const conflict = await call({ ...hello, message: "different" });

  expectRejected(conflict, "INVALID_REQUEST");
  expect(execute).toHaveBeenCalledOnce();

  const differentDevice = await call(
    hello,
    connection({ device: { ...client.connect.device, id: "other-device" } }),
  );
  expectCached(differentDevice, "agent:main:create-once");
  expect(execute).toHaveBeenCalledOnce();
});

it("rejects idempotent creation without a principal or device namespace", async () => {
  const { execute, call } = createFixture();
  const anonymous = await call({ agentId: "main", idempotencyKey: "create-once" }, null as never);

  expectRejected(anonymous, "INVALID_REQUEST", expect.stringContaining("identity"));
  expect(execute).not.toHaveBeenCalled();
});

it("pins in-flight request identity beyond retention and independent of global dedupe pruning", async () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const release = createDeferredCore();
  const { context, execute, invoke } = createFixture(async (request) => {
    await release.promise;
    request.respond(true, { key: "agent:main:finished" });
  });
  const original = invoke({ ...hello, idempotencyKey: "long-create" });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  now += SESSION_CREATE_IDEMPOTENCY_RETENTION_MS + 1;
  context.dedupe.clear();

  const conflicting = invoke({ ...hello, idempotencyKey: "long-create", message: "different" });
  await conflicting.done;
  expectRejected(conflicting.respond, "INVALID_REQUEST");

  const joined = invoke({ ...hello, idempotencyKey: "long-create" });
  release.resolve();
  await Promise.all([original.done, joined.done]);
  expect(execute).toHaveBeenCalledOnce();
  expectCached(joined.respond, "agent:main:finished");
});

it("expires only settled successful results and immediately releases failed creates", async () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { execute, invoke } = createFixture();
  await invoke().done;
  now += SESSION_CREATE_IDEMPOTENCY_RETENTION_MS - 1;
  await invoke().done;
  expect(execute).toHaveBeenCalledOnce();
  now += 1;
  await invoke().done;
  expect(execute).toHaveBeenCalledTimes(2);

  let fail = true;
  const failed = createFixture((request) => {
    request.respond(!fail, fail ? undefined : { key: "recovered" });
    fail = false;
  });
  await failed.invoke().done;
  await failed.invoke().done;
  expect(failed.execute).toHaveBeenCalledTimes(2);
});

it.each(["responds", "throws"] as const)(
  "lets an authorized retry take over once when the ended source %s",
  async (failure) => {
    const release = createDeferredCore();
    const { client, connection, execute, invoke } = createFixture(async (request) => {
      if (request.client?.connectionSignal?.aborted === undefined) {
        request.respond(true, { key: "agent:main:recovered" });
        return;
      }
      await release.promise;
      if (failure === "throws") {
        throw new Error("source ended");
      }
      request.respond(false, undefined, { code: "FORBIDDEN", message: "source ended" });
    });
    const source = new AbortController();
    const sourceClient = { ...client, connectionSignal: source.signal };
    const closedClient = { ...client, connectionSignal: AbortSignal.abort() };
    const original = invoke(hello, sourceClient);
    const originalSettled = original.done.catch(() => undefined);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

    const closed = invoke(hello, closedClient);
    const closedSettled = closed.done.catch(() => undefined);
    const retries = [invoke(hello), invoke(hello)];
    const downgraded = invoke(hello, connection({ scopes: ["operator.write"] }));
    const changedRole = invoke(hello, connection({ role: "node" }));
    source.abort();
    release.resolve();
    await Promise.all([
      originalSettled,
      closedSettled,
      ...retries.map((retry) => retry.done),
      downgraded.done,
      changedRole.done,
    ]);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(retries[0]?.respond).toHaveBeenCalledWith(
      true,
      { key: "agent:main:recovered" },
      undefined,
      undefined,
    );
    expectCached(retries[1]!.respond, "agent:main:recovered");
    expectRejected(downgraded.respond, "FORBIDDEN", "missing scope: operator.admin");
    expectRejected(changedRole.respond, "FORBIDDEN");
    for (const { respond } of [original, closed]) {
      expect(respond.mock.calls.map(([ok]) => ok)).toEqual(failure === "throws" ? [] : [false]);
    }
  },
);

it.each(["source is connected", "create has started effects"] as const)(
  "shares a failure without repeating the create when its %s",
  async (reason) => {
    const release = createDeferredCore();
    const { client, execute, invoke } = createFixture(async (request) => {
      if (reason === "create has started effects") {
        request.markSessionCreateEffects?.();
      }
      await release.promise;
      request.respond(false, undefined, { code: "FORBIDDEN", message: "not allowed" });
    });
    const source = new AbortController();
    const sourceClient = { ...client, connectionSignal: source.signal };
    const requests = [invoke(hello, sourceClient), invoke(hello)];
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    if (reason === "create has started effects") {
      source.abort();
    }
    release.resolve();
    await Promise.all(requests.map((request) => request.done));

    expect(execute).toHaveBeenCalledOnce();
    for (const { respond } of requests) {
      expect(respond.mock.calls).toHaveLength(1);
      expect(respond.mock.calls[0]?.[0]).toBe(false);
      expect(respond.mock.calls[0]?.[2]).toMatchObject({
        code: "FORBIDDEN",
        message: "not allowed",
      });
    }

    const late = invoke(hello);
    await late.done;
    expect(late.respond.mock.calls).toHaveLength(1);
    expect(late.respond.mock.calls[0]?.[0]).toBe(false);
    expect(late.respond.mock.calls[0]?.[2]).toMatchObject({
      code: "FORBIDDEN",
      message: "not allowed",
    });
    expect(execute).toHaveBeenCalledTimes(reason === "create has started effects" ? 1 : 2);
  },
);

it("replays a saved create after its ended source throws", async () => {
  const saved = { ok: true, payload: { key: "agent:main:saved" } };
  const replay = vi.fn(async () => saved);
  const { client, execute, invoke } = createFixture((request) => {
    request.markSessionCreateEffects?.();
    throw new Error("source ended after commit");
  }, replay);
  const closedClient = { ...client, connectionSignal: AbortSignal.abort() };
  const original = invoke(hello, closedClient);
  await expect(original.done).rejects.toThrow("source ended after commit");

  const retry = invoke(hello);
  await retry.done;
  expectCached(retry.respond, "agent:main:saved");
  expect(execute).toHaveBeenCalledOnce();
});

it("enforces capacity per owner without evicting retained successful creations", async () => {
  const { client, execute, invoke, call } = createFixture();
  for (let index = 0; index < DEDUPE_MAX; index += 1) {
    await invoke({ agentId: "main", idempotencyKey: `create-${index}` }).done;
  }
  const overflow = await call({ agentId: "main", idempotencyKey: "overflow" });
  expectRejected(overflow, "UNAVAILABLE", expect.stringContaining("retry"));
  expect(execute).toHaveBeenCalledTimes(DEDUPE_MAX);

  const retained = await call({ agentId: "main", idempotencyKey: "create-0" });
  expectCached(retained, "agent:main:create-0");
  expect(execute).toHaveBeenCalledTimes(DEDUPE_MAX);

  const otherOwner = { ...client, authenticatedUserId: "other-owner" };
  const otherCreation = await call({ agentId: "main", idempotencyKey: "create-0" }, otherOwner);
  expect(otherCreation).toHaveBeenCalledWith(
    true,
    { key: "agent:main:create-0" },
    undefined,
    undefined,
  );
  expect(execute).toHaveBeenCalledTimes(DEDUPE_MAX + 1);

  const otherReplay = await call({ agentId: "main", idempotencyKey: "create-0" }, otherOwner);
  expectCached(otherReplay, "agent:main:create-0");
  expect(execute).toHaveBeenCalledTimes(DEDUPE_MAX + 1);

  for (let index = 1; index < DEDUPE_MAX; index += 1) {
    await invoke({ agentId: "main", idempotencyKey: `create-${index}` }, otherOwner).done;
  }
  const thirdOwner = { ...client, authenticatedUserId: "third-owner" };
  const processOverflow = await call({ agentId: "main", idempotencyKey: "create-0" }, thirdOwner);
  expectRejected(processOverflow, "UNAVAILABLE");
  expect(execute).toHaveBeenCalledTimes(DEDUPE_MAX * 2);
});
