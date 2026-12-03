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
  const call = (authorization: string, id: number, args: Record<string, unknown>) =>
    fetch(bridge.url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "test", arguments: args },
      }),
    });
  expect((await call("Bearer wrong", 1, {})).status).toBe(401);
  expect(callTool).not.toHaveBeenCalled();
  const result = await (await call(bridge.authorization, 1, { echo: bridge.authorization })).json();
  expect(result).toMatchObject({ result: { args: { echo: "Bearer [redacted]" } } });
  const duplicate = await (await call(bridge.authorization, 1, {})).json();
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
