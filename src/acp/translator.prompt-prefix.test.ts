/** Tests ACP prompt cwd redaction, timeout metadata, provenance fallback, and deliver subscriptions. */
import os from "node:os";
import path from "node:path";
import { createInMemorySessionStore } from "@openclaw/acp-core/session";
import { describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError, type GatewayClient } from "../gateway/client.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createPromptRequest, requireAcpObject } from "./translator.bridge-test-helpers.js";
import {
  createAcpConnection,
  createAcpGateway,
  createAcpGatewayAgent,
} from "./translator.test-helpers.js";

const sessionId = "session-1";
const sessionKey = "agent:main:main";
function fixture(provenanceMode?: "meta+receipt") {
  const sessionStore = createInMemorySessionStore();
  sessionStore.createSession({
    sessionId,
    sessionKey,
    cwd: path.join(os.homedir(), "openclaw-test"),
  });
  const request = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
    if (method === "commands.list") {
      return {
        commands: [
          { name: "compact", textAliases: ["/compact"], source: "native", acceptsArgs: true },
          { name: "pair", textAliases: ["/pair"], source: "plugin", acceptsArgs: true },
        ],
      };
    }
    if (method === "chat.send") {
      throw new Error("stop-after-send");
    }
    return {};
  });
  const agent = createAcpGatewayAgent(
    createAcpConnection(),
    createAcpGateway(request as GatewayClient["request"]),
    { sessionStore, prefixCwd: true, provenanceMode },
  );
  return { agent, request, sessionStore };
}
function payload(request: { mock: { calls: unknown[][] } }, index = 0) {
  const call = request.mock.calls.filter(([method]) => method === "chat.send")[index];
  expect(call?.[0]).toBe("chat.send");
  expect(call?.[2]).toEqual({ timeoutMs: null });
  return requireAcpObject(call?.[1], `chat.send payload ${index}`);
}

describe("acp prompt metadata", () => {
  it("redacts home directory in prompt prefix", async () => {
    await withEnvAsync({ OPENCLAW_HOME: undefined, HOME: os.homedir() }, async () => {
      const { agent, request } = fixture();
      await expect(agent.prompt(createPromptRequest(sessionId, "hello"))).rejects.toThrow(
        "stop-after-send",
      );
      expect(payload(request).message).toMatch(/\[Working directory: ~[\\/]openclaw-test\]/);
    });
  });

  it("passes through typed commands but not embedded commands", async () => {
    const { agent, request } = fixture();
    const command = "/compact keep the project notes";
    for (const [index, input] of [command, "/pair qr", "/ pair qr", "/pair: status"].entries()) {
      await expect(agent.prompt(createPromptRequest(sessionId, input))).rejects.toThrow(
        "stop-after-send",
      );
      expect(payload(request, index).message).toBe(input);
    }
    const pathPrompt = "/etc contains defaults";
    await expect(agent.prompt(createPromptRequest(sessionId, pathPrompt))).rejects.toThrow(
      "stop-after-send",
    );
    expect(payload(request, 4).message).toContain("\n\n" + pathPrompt);

    await expect(
      agent.prompt({
        sessionId,
        prompt: [{ type: "resource", resource: { uri: "file:///notes.txt", text: command } }],
      }),
    ).rejects.toThrow("stop-after-send");
    expect(payload(request, 5).message).toMatch(/^\[Working directory: .*\]\n\n\/compact keep/);
  });

  it("does not forward malformed prompt timeout metadata", async () => {
    for (const timeoutMs of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const { agent, request } = fixture();
      await expect(
        agent.prompt(createPromptRequest(sessionId, "hello", { timeoutMs })),
      ).rejects.toThrow("stop-after-send");
      expect(payload(request).timeoutMs).toBeUndefined();
    }
  });

  it("retries without provenance when the gateway rejects admin-only provenance fields", async () => {
    const { agent, request } = fixture("meta+receipt");
    request.mockResolvedValueOnce({});
    request.mockRejectedValueOnce(
      Object.assign(new Error("system provenance fields require admin scope"), {
        name: "GatewayClientRequestError",
        gatewayCode: "INVALID_REQUEST",
      }),
    );
    await expect(agent.prompt(createPromptRequest(sessionId, "hello"))).rejects.toThrow(
      "stop-after-send",
    );
    expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(2);
    const first = payload(request);
    expect(first.systemInputProvenance).toEqual({
      kind: "external_user",
      originSessionId: sessionId,
      sourceChannel: "acp",
      sourceTool: "openclaw_acp",
    });
    expect(first.systemProvenanceReceipt).toBeTypeOf("string");
    for (const field of [
      "[Source Receipt]",
      "bridge=openclaw-acp",
      `originSessionId=${sessionId}`,
      `targetSession=${sessionKey}`,
    ]) {
      expect(first.systemProvenanceReceipt).toContain(field);
    }
    const retry = payload(request, 1);
    expect(retry.systemInputProvenance).toBeUndefined();
    expect(retry.systemProvenanceReceipt).toBeUndefined();
  });

  it("restores the in-flight deliver subscription before checking for a missed final", async () => {
    const { agent, request } = fixture();
    request.mockResolvedValue({});
    const prompt = agent.prompt(createPromptRequest(sessionId, "hello", { deliver: true }));
    await vi.waitFor(() => expect(request.mock.calls.at(-1)?.[0]).toBe("chat.send"));
    agent.handleGatewayDisconnect("1006: test");
    request.mockClear();
    agent.handleGatewayReconnect();
    await vi.waitFor(() =>
      expect(request.mock.calls.map(([method]) => method)).toContain("agent.wait"),
    );
    const waitIndex = request.mock.calls.findIndex(([method]) => method === "agent.wait");
    expect(request.mock.calls.slice(0, waitIndex)).toContainEqual([
      "sessions.messages.subscribe",
      { key: sessionKey, subscriptionId: expect.any(String) },
    ]);
    await agent.handleGatewayEvent({
      type: "event",
      event: "chat",
      payload: { sessionKey, state: "final", message: {} },
    });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("subscribes once per connection before prompts and releases on close", async () => {
    const { agent, request } = fixture();
    const send = async (deliver: boolean) =>
      expect(agent.prompt(createPromptRequest(sessionId, "hello", { deliver }))).rejects.toThrow(
        "stop-after-send",
      );
    await send(false);
    await send(true);
    await send(true);
    // A new Gateway connection starts without the old connection's subscriptions.
    agent.handleGatewayDisconnect("1006: test");
    agent.handleGatewayReconnect();
    await send(true);
    await agent.closeSession({ sessionId });
    const subscription = request.mock.calls[0]?.[1];
    expect(subscription).toEqual({ key: sessionKey, subscriptionId: expect.any(String) });
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["sessions.messages.subscribe", subscription],
      ["chat.send", expect.objectContaining({ deliver: false })],
      ["chat.send", expect.objectContaining({ deliver: true })],
      ["chat.send", expect.objectContaining({ deliver: true })],
      ["sessions.messages.subscribe", subscription],
      ["chat.send", expect.objectContaining({ deliver: true })],
      ["sessions.messages.unsubscribe", subscription],
    ]);
  });

  it("releases an ID-less subscription after the last aliased binding on an older Gateway closes", async () => {
    const { agent, request, sessionStore } = fixture();
    const aliasId = "session-alias";
    sessionStore.createSession({ sessionId: aliasId, sessionKey: "main", cwd: os.homedir() });
    const original = request.getMockImplementation();
    request.mockImplementation(async (method, params) => {
      if (method !== "sessions.messages.subscribe") {
        return original?.(method, params);
      }
      if (requireAcpObject(params, "subscribe params").subscriptionId) {
        throw new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message:
            "invalid sessions.messages.subscribe params: unexpected property 'subscriptionId'",
        });
      }
      return { key: sessionKey };
    });
    for (const id of [sessionId, aliasId]) {
      await expect(agent.prompt(createPromptRequest(id, "hello"))).rejects.toThrow(
        "stop-after-send",
      );
    }
    expect(request.mock.calls).toContainEqual(["sessions.messages.subscribe", { key: "main" }]);
    const unsubscriptions = () =>
      request.mock.calls.filter(([method]) => method === "sessions.messages.unsubscribe");
    await agent.closeSession({ sessionId });
    expect(unsubscriptions()).toEqual([]);
    await agent.closeSession({ sessionId: aliasId });
    expect(unsubscriptions()).toEqual([["sessions.messages.unsubscribe", { key: sessionKey }]]);
  });
});
