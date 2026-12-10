import { connect } from "node:net";
import { expect, it, vi } from "vitest";
import { openManagedMcp } from "./managed-mcp.js";

const tool = { name: "test", description: "Fixture tool", inputSchema: { type: "object" } };

it("blocks unauthorized and duplicate calls, removes grant echoes, and closes on disposal", async () => {
  const controller = new AbortController();
  const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => ({ args }));
  await using bridge = await openManagedMcp({
    tools: [tool],
    callTool,
    signal: controller.signal,
    assertCurrent() {},
  });
  const callOtherTool = vi.fn();
  await using otherTurn = await openManagedMcp({
    tools: [tool],
    callTool: callOtherTool,
    signal: controller.signal,
    assertCurrent() {},
  });
  const call = (url: string, authorization: string, id: number, args: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "test", arguments: args },
      }),
    });
  expect((await call(bridge.url, "Bearer wrong", 1, {})).status).toBe(401);
  expect((await call(otherTurn.url, bridge.authorization, 1, {})).status).toBe(401);
  expect((await call(bridge.url, otherTurn.authorization, 1, {})).status).toBe(401);
  expect(callTool).not.toHaveBeenCalled();
  expect(callOtherTool).not.toHaveBeenCalled();
  const result = await (
    await call(bridge.url, bridge.authorization, 1, { echo: bridge.authorization })
  ).json();
  expect(result).toMatchObject({ result: { args: { echo: "Bearer [redacted]" } } });
  const duplicate = await (await call(bridge.url, bridge.authorization, 1, {})).json();
  expect(duplicate).toMatchObject({ error: { code: -32000 } });
  expect(callTool).toHaveBeenCalledTimes(1);
  await bridge[Symbol.asyncDispose]();
  // A new TCP client cannot reuse an existing fetch pool's in-flight socket.
  const reconnect = new Promise<void>((resolve, reject) => {
    const socket = connect(Number(new URL(bridge.url).port), "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
  await expect(reconnect).rejects.toMatchObject({ code: "ECONNREFUSED" });
  expect(callTool).toHaveBeenCalledTimes(1);
});

it.for(["turn stops", "client disconnects"] as const)(
  "cancels the bound operation when the %s",
  async (reason) => {
    const controller = new AbortController();
    const requestController = new AbortController();
    const started = Promise.withResolvers<void>();
    const abortSeen = Promise.withResolvers<void>();
    await using bridge = await openManagedMcp({
      tools: [tool],
      signal: controller.signal,
      assertCurrent() {},
      async callTool(_name, _args, signal) {
        signal.addEventListener("abort", () => abortSeen.resolve(), { once: true });
        started.resolve();
        await abortSeen.promise;
        return { content: [{ type: "text", text: "stale" }] };
      },
    });
    const request = fetch(bridge.url, {
      signal: requestController.signal,
      method: "POST",
      headers: { authorization: bridge.authorization, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "test" },
      }),
    }).then(
      async (response) => response.text(),
      () => "disconnected",
    );
    await started.promise;
    if (reason === "turn stops") {
      controller.abort();
    } else {
      requestController.abort();
    }
    await abortSeen.promise;
    await bridge[Symbol.asyncDispose]();
    expect(await request).not.toContain("stale");
  },
);

it("ends the native loop only after a yield receipt and closes further tool dispatch", async () => {
  const spawnStarted = Promise.withResolvers<void>();
  const finishSpawn = Promise.withResolvers<void>();
  let yieldClaimed = false;
  const execute = vi.fn(async (name: string) => {
    if (name === "sessions_spawn") {
      spawnStarted.resolve();
      await finishSpawn.promise;
      return { content: [{ type: "text", text: "child accepted" }] };
    }
    yieldClaimed = true;
    return { content: [{ type: "text", text: "waiting for child" }] };
  });
  await using bridge = await openManagedMcp({
    tools: [
      { ...tool, name: "sessions_spawn" },
      { ...tool, name: "sessions_yield" },
    ],
    signal: AbortSignal.timeout(5_000),
    assertCurrent() {},
    yieldClaimed: () => yieldClaimed,
    callTool: execute,
  });
  const headers = { authorization: bridge.authorization, "content-type": "application/json" };
  const hook = new URL("/yield", bridge.url);
  const call = async (id: number, name: string) =>
    (
      await fetch(bridge.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name } }),
      })
    ).json();
  const invokeHook = async () => (await fetch(hook, { headers })).json();
  const confirmStop = (terminationReason: string) =>
    fetch(hook, {
      method: "POST",
      headers,
      body: JSON.stringify({ terminationReason, fullyIdle: true }),
    });

  expect((await fetch(hook)).status).toBe(401);
  const spawn = call(1, "sessions_spawn");
  try {
    await spawnStarted.promise;
    expect(await call(2, "sessions_yield")).toMatchObject({ error: { code: -32000 } });
    expect(await invokeHook()).toEqual({});
    expect(yieldClaimed).toBe(false);
  } finally {
    finishSpawn.resolve();
    await spawn;
  }
  expect(await call(3, "sessions_yield")).toMatchObject({
    result: { content: [{ text: "waiting for child" }] },
  });
  expect(await call(4, "sessions_spawn")).toMatchObject({ error: { code: -32000 } });
  expect(execute).toHaveBeenCalledTimes(2);
  expect(await invokeHook()).toEqual({ terminationBehavior: "terminate" });
  await confirmStop("USER_CANCELED");
  expect(bridge.didStopForYield()).toBe(false);
  await confirmStop("TERMINAL_CUSTOM_HOOK");
  expect(bridge.didStopForYield()).toBe(true);
});
