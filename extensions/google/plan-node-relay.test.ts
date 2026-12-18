import { createServer } from "node:net";
import type {
  OpenClawPluginApi,
  OpenClawPluginNodeHostCommand,
  ProviderAuthContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { startProviderOAuthLoopbackCallbackServer } from "openclaw/plugin-sdk/provider-auth-runtime";
import type * as ProviderAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import { describe, expect, it, vi } from "vitest";
import { registerGooglePlanNodeRelay, relayGooglePlanCode } from "./plan-node-relay.js";

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderAuthRuntime>();
  return {
    ...actual,
    startProviderOAuthLoopbackCallbackServer: vi.fn(
      actual.startProviderOAuthLoopbackCallbackServer,
    ),
  };
});

describe("paired-computer Google sign-in relay", () => {
  it("ignores a callback for another state and relays only the matching code", async () => {
    const reservation = createServer();
    const bound = Promise.withResolvers<void>();
    reservation.listen(0, "127.0.0.1", bound.resolve);
    await bound.promise;
    const address = reservation.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing test port");
    }
    const port = address.port;
    const closed = Promise.withResolvers<void>();
    reservation.close((error) => (error ? closed.reject(error) : closed.resolve()));
    await closed.promise;
    const ready = Promise.withResolvers<void>();
    const original = vi.mocked(startProviderOAuthLoopbackCallbackServer).getMockImplementation()!;
    vi.mocked(startProviderOAuthLoopbackCallbackServer).mockImplementationOnce(async (params) => {
      const server = await original(params);
      ready.resolve();
      return server;
    });
    let command: OpenClawPluginNodeHostCommand | undefined;
    registerGooglePlanNodeRelay({
      registerNodeHostCommand: (value: OpenClawPluginNodeHostCommand) => {
        command = value;
      },
      registerNodeInvokePolicy: () => {},
    } as unknown as OpenClawPluginApi);
    const state = "relay_google_state_123";
    const stop = new AbortController();
    const nodes = {
      list: async () => ({
        nodes: [{ nodeId: "laptop", invocableCommands: ["google.oauth.loopback"] }],
      }),
      invoke: async (params: { params?: unknown }) => ({
        payloadJSON: await command!.handle(
          JSON.stringify(params.params),
          { signal: stop.signal, emitChunk: async () => {}, onInput: () => {} },
          { signal: stop.signal, sendNodeEvent: async () => {} },
        ),
      }),
    } as unknown as NonNullable<ProviderAuthContext["nodes"]>;
    const result = relayGooglePlanCode({
      nodes,
      state,
      port,
      timeoutMs: 1000,
      signal: stop.signal,
      progress: () => {},
    });
    try {
      await ready.promise;
      const wrong = await fetch(
        `http://127.0.0.1:${port}/oauth2callback?code=wrong-code&state=other_google_state_123`,
      );
      expect(wrong.status).toBe(400);
      const right = await fetch(
        `http://127.0.0.1:${port}/oauth2callback?code=right-code&state=${state}`,
      );
      expect(right.status).toBe(200);
      expect(await result).toBe("right-code");
    } finally {
      stop.abort();
      await result;
    }
  });

  it("does not accept a reply for another Gateway-generated state", async () => {
    const result = await relayGooglePlanCode({
      nodes: {
        list: async () => ({
          nodes: [{ nodeId: "laptop", invocableCommands: ["google.oauth.loopback"] }],
        }),
        invoke: async () => ({ payload: { state: "other_google_state_123", code: "wrong-code" } }),
      } as unknown as NonNullable<ProviderAuthContext["nodes"]>,
      state: "relay_google_state_456",
      port: 8787,
      timeoutMs: 1000,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(result).toBeUndefined();
  });
});
