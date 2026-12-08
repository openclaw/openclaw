import type { NewSessionResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import {
  createNewSessionRequest,
  createSetSessionModeRequest,
  createSetSessionConfigOptionRequest,
  createLoadSessionRequest,
  createPromptRequest,
  createToolEvent,
  createChatFinalEvent,
  expectConfigOption,
  expectSessionUpdate,
} from "./translator.bridge-test-helpers.js";
import type { GatewaySessionPresentationRow } from "./translator.presentation.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

afterEach(() => vi.restoreAllMocks());

const sessionId = "bridge-session";
const row: GatewaySessionPresentationRow = {
  key: sessionId,
  derivedTitle: "Fix ACP bridge",
  kind: "direct",
  updatedAt: 1_710_000_000_000,
  thinkingLevel: "high",
  thinkingLevels: ["off", "medium", "max"].map((id) => ({ id, label: id })),
  verboseLevel: "full",
  reasoningLevel: "stream",
  responseUsage: "tokens",
  elevatedLevel: "ask",
  totalTokens: 4096,
  totalTokensFresh: true,
  contextTokens: 8192,
};

function harness(
  options: {
    row?: GatewaySessionPresentationRow;
    transcript?: () => unknown;
    sessionCreateRateLimit?: { maxRequests: number; windowMs: number };
  } = {},
) {
  const h = createPromptScenario({
    sessions: [],
    sessionCreateRateLimit: options.sessionCreateRateLimit,
    request: (method) => {
      if (method === "sessions.list" && options.row) {
        return { sessions: [options.row] };
      }
      if (method === "chat.history" && options.transcript) {
        return options.transcript();
      }
      return { ok: true };
    },
  });
  const expectUpdate = (update: SessionUpdate) =>
    expect(h.sessionUpdate).toHaveBeenCalledWith({ sessionId, update });
  return { ...h, expectUpdate };
}

function expectModes(modes: NewSessionResponse["modes"], currentModeId: string, ids: string[]) {
  expect(modes).toMatchObject({ currentModeId, availableModes: ids.map((id) => ({ id })) });
}

it("rejects unsupported per-session MCP servers before emitting updates", async () => {
  const { agent, sessionUpdate } = harness();
  await expect(
    agent.newSession({
      ...createNewSessionRequest(),
      mcpServers: [{ name: "docs", command: "mcp-docs", args: [], env: [] }],
    }),
  ).rejects.toThrow(/does not support per-session MCP servers/i);
  expect(sessionUpdate).not.toHaveBeenCalled();
});

it("creates bridge sessions outside the runtime namespace with initial controls", async () => {
  const { agent, sessionStore } = harness();
  const result = await agent.newSession(createNewSessionRequest());
  const key = sessionStore.getSession(result.sessionId)?.sessionKey;
  expect(key).toMatch(/^acp-bridge:/);
  expect(isAcpSessionKey(key)).toBe(false);
  expectModes(result.modes, "adaptive", ["off", "minimal", "low", "medium", "high", "adaptive"]);
  expectConfigOption(result.configOptions, "thought_level", {
    currentValue: "adaptive",
    category: "thought_level",
  });
  for (const id of ["verbose_level", "reasoning_level", "elevated_level"]) {
    expectConfigOption(result.configOptions, id, { currentValue: "off" });
  }
  expectConfigOption(result.configOptions, "response_usage", { currentValue: "inherit" });
});

it("replays transcript text and thinking with current session controls and usage", async () => {
  const { agent, sessionUpdate, expectUpdate } = harness({
    row,
    transcript: () => ({
      messages: [
        { role: "user", content: [{ type: "text", text: "Question" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Internal loop about NO_REPLY" },
            { type: "text", text: "Answer" },
          ],
        },
      ],
    }),
  });
  const result = await agent.loadSession(createLoadSessionRequest(sessionId));
  expectModes(result.modes, "high", ["off", "medium", "max", "high"]);
  for (const [id, currentValue] of Object.entries({
    thought_level: "high",
    verbose_level: "full",
    reasoning_level: "stream",
    response_usage: "tokens",
    elevated_level: "ask",
  })) {
    expectConfigOption(result.configOptions, id, { currentValue });
  }
  for (const [kind, text] of [
    ["user_message_chunk", "Question"],
    ["agent_thought_chunk", "Internal loop about NO_REPLY"],
    ["agent_message_chunk", "Answer"],
  ] as const) {
    expectUpdate({
      sessionUpdate: kind,
      messageId: kind === "user_message_chunk" ? "transcript:0" : "transcript:1",
      content: { type: "text", text },
    });
  }
  expectSessionUpdate(sessionUpdate, sessionId, "available_commands_update");
  expectUpdate({
    sessionUpdate: "session_info_update",
    title: "Fix ACP bridge",
    updatedAt: "2024-03-09T16:00:00.000Z",
    _meta: { sessionKey: sessionId, kind: "direct" },
  });
  expectUpdate({
    sessionUpdate: "usage_update",
    used: 4096,
    size: 8192,
    _meta: { source: "gateway-session-store", approximate: true },
  });
});

it.each([false, true])(
  "restores a split reply once unless the chat changes: %s",
  async (changed) => {
    const note = { role: "assistant", content: "Checking", __openclaw: { id: "reply" } };
    const text = (value: string) => ({ type: "text", text: value });
    const { agent, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.message.get") {
          return { ok: true, message: { ...note, content: [text("Checking"), text("Done")] } };
        }
        if (method !== "chat.history") {
          return {};
        }
        if (params?.cursor === "original") {
          return changed
            ? { kind: "reset" }
            : { kind: "delta", messages: [], deltaCursor: "original" };
        }
        if (params?.offset === 2) {
          return { messages: [{ role: "user", content: "Question" }] };
        }
        return {
          deltaCursor: "original",
          hasMore: true,
          nextOffset: 2,
          messages: [
            { ...note, __openclaw: { id: "reply", truncated: true } },
            { ...note, content: "Done" },
          ],
        };
      },
    });
    const load = agent.loadSession(createLoadSessionRequest(sessionId));
    if (changed) {
      await expect(load).rejects.toThrow(/reload/i);
      expect(sessionUpdate).not.toHaveBeenCalled();
    } else {
      await load;
      expect(
        sessionUpdate.mock.calls.flatMap(([{ update }]) =>
          (update.sessionUpdate === "user_message_chunk" ||
            update.sessionUpdate === "agent_message_chunk") &&
          update.content.type === "text"
            ? [update.content.text]
            : [],
        ),
      ).toEqual(["Question", "Checking", "Done"]);
    }
  },
);

it.each([false, true])("reloads a single clipped page unless it changes: %s", async (changed) => {
  const user = { role: "user", __openclaw: { id: "paste", truncated: true } };
  let expanded = false;
  const { agent, sessionUpdate } = createPromptScenario({
    request: (method) => {
      if (method === "chat.message.get") {
        expanded = true;
        return { ok: true, message: { role: "user", content: "complete paste" } };
      }
      const reply = { role: "assistant", content: changed && expanded ? "Replaced" : "OK" };
      return method === "chat.history" ? { messages: [user, reply] } : {};
    },
  });
  const load = agent.loadSession(createLoadSessionRequest(sessionId));
  if (changed) {
    await expect(load).rejects.toThrow(/reload/i);
    expect(sessionUpdate).not.toHaveBeenCalled();
  } else {
    await load;
    expect(expectSessionUpdate(sessionUpdate, sessionId, "user_message_chunk")).toMatchObject({
      content: { type: "text", text: "complete paste" },
    });
  }
});

it("reports a failed history read instead of loading an empty chat", async () => {
  const { agent, sessionUpdate } = harness({
    transcript: () => {
      throw new Error("history unavailable");
    },
  });
  await expect(agent.loadSession(createLoadSessionRequest(sessionId))).rejects.toMatchObject({
    code: -32603,
    message: expect.stringMatching(/Gateway history.*Reconnect.*reload/i),
  });
  expect(sessionUpdate).not.toHaveBeenCalled();
});

it("rate limits new IDs, not load refreshes, across wall-clock steps", async () => {
  const wall = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const elapsed = vi.spyOn(performance, "now").mockReturnValue(100);
  const { agent } = harness({ sessionCreateRateLimit: { maxRequests: 1, windowMs: 60_000 } });
  await agent.loadSession(createLoadSessionRequest(sessionId));
  await agent.loadSession(createLoadSessionRequest(sessionId));
  await expect(agent.loadSession(createLoadSessionRequest("new-session"))).rejects.toThrow(
    /session creation rate limit exceeded/i,
  );
  wall.mockReturnValue(40_000);
  elapsed.mockReturnValue(60_100);
  await expect(agent.newSession(createNewSessionRequest())).resolves.toHaveProperty("sessionId");
});

it("streams partial tool output and retains file locations through completion", async () => {
  const { agent, sessionUpdate, expectUpdate } = harness();
  await agent.loadSession(createLoadSessionRequest(sessionId));
  sessionUpdate.mockClear();
  const prompt = agent.prompt(createPromptRequest(sessionId, "Inspect app.ts"));
  const tool = { sessionKey: sessionId, toolCallId: "tool-1", name: "read" };
  const args = { path: "src/app.ts", line: 12.9 };
  const output = (text: string) => ({
    content: [{ type: "text", text }],
    details: { path: "src/app.ts" },
  });
  const partial = output("partial output");
  const result = output("FILE:src/app.ts");
  await agent.handleGatewayEvent(createToolEvent({ ...tool, phase: "start", args }));
  await agent.handleGatewayEvent(
    createToolEvent({ ...tool, phase: "update", partialResult: partial }),
  );
  await agent.handleGatewayEvent(createToolEvent({ ...tool, phase: "result", result }));
  await agent.handleGatewayEvent(createChatFinalEvent(sessionId));
  await prompt;
  expectUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tool-1",
    title: "read: path: src/app.ts, line: 12.9",
    status: "in_progress",
    rawInput: args,
    kind: "read",
    locations: [{ path: "src/app.ts", line: 12 }],
  });
  for (const [rawOutput, status, text] of [
    [partial, "in_progress", "partial output"],
    [result, "completed", "FILE:src/app.ts"],
  ] as const) {
    expectUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      status,
      rawOutput,
      content: [{ type: "content", content: { type: "text", text } }],
      locations: [{ path: "src/app.ts", line: 12 }],
    });
  }
});
async function configFixture() {
  const { agent, request, sessionUpdate } = harness({
    row: {
      key: "session",
      kind: "direct",
      updatedAt: 1_710_000_000_000,
      thinkingLevel: "minimal",
      responseUsage: "tokens",
    },
  });
  await agent.loadSession(createLoadSessionRequest("session"));
  sessionUpdate.mockClear();
  request.mockClear();
  return {
    request,
    sessionUpdate,
    setMode: () => agent.setSessionMode(createSetSessionModeRequest("session", "high")),
    setOption: (id: string, value: string | boolean) =>
      agent.setSessionConfigOption(createSetSessionConfigOptionRequest("session", id, value)),
  };
}

it("surfaces gateway mode patch failures instead of succeeding silently", async () => {
  const { setMode, request } = await configFixture();
  request.mockRejectedValueOnce(new Error("gateway rejected mode"));
  await expect(setMode()).rejects.toThrow(/gateway rejected mode/i);
});

it.each([
  { route: "mode", id: "thought_level", value: "high", patch: { thinkingLevel: "high" } },
  { route: "config", id: "thought_level", value: "minimal", patch: { thinkingLevel: "minimal" } },
  { route: "config", id: "fast_mode", value: "on", patch: { fastMode: true } },
  { route: "config", id: "response_usage", value: "inherit", patch: { responseUsage: null } },
  { route: "config", id: "response_usage", value: "off", patch: { responseUsage: "off" } },
])("patches $id=$value via $route and refreshes controls", async ({ route, id, value, patch }) => {
  const { setMode, setOption, request, sessionUpdate } = await configFixture();
  if (route === "mode") {
    await expect(setMode()).resolves.toEqual({});
  } else {
    const result = await setOption(id, value);
    expectConfigOption(result.configOptions, id, { currentValue: value });
  }
  expect(request).toHaveBeenCalledWith("sessions.patch", { key: "session", ...patch });
  expectConfigOption(
    expectSessionUpdate(sessionUpdate, "session", "config_option_update").configOptions,
    id,
    { currentValue: value },
  );
  if (id === "thought_level") {
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId: "session",
      update: { sessionUpdate: "current_mode_update", currentModeId: value },
    });
  }
});

it("accepts forwarded timeout config options without patching Gateway sessions", async () => {
  const { setOption, request } = await configFixture();
  const result = await setOption("timeout", "180");
  expect(Array.isArray(result.configOptions)).toBe(true);
  expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
});

it("rejects non-string ACP config option values", async () => {
  const { setOption, request } = await configFixture();
  await expect(setOption("thought_level", false)).rejects.toThrow(
    'ACP bridge does not support non-string session config option values for "thought_level".',
  );
  expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
});

it.each([
  { type: "custom", customType: "run-failed-before-reply" },
  { role: "assistant", content: [], stopReason: "error" },
])(
  "keeps repeated prompts separate across a silent failure on session/load: %j",
  async (failure) => {
    const prompt = [
      { type: "text", text: "Try " },
      { type: "text", text: "again" },
    ];
    const h = harness({
      transcript: () => ({
        messages: [
          { role: "user", content: prompt, __openclaw: { id: "user-1" } },
          failure,
          { role: "user", content: prompt, __openclaw: { id: "user-2" } },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Thinking" },
              { type: "text", text: "Answer" },
              { type: "text", text: "." },
            ],
            __openclaw: { id: "assistant-1" },
          },
          { role: "assistant", content: "Answer.", __openclaw: { id: "assistant-2" } },
          { role: "user", content: prompt },
          { role: "user", content: prompt },
        ],
      }),
    });
    const chunks = () =>
      h.sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "user_message_chunk" ||
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk"
          ? [update]
          : [],
      );
    try {
      await h.agent.loadSession(createLoadSessionRequest("replay-session"));
      const replay = chunks();
      expect(replay.slice(0, 8)).toEqual([
        ...["user-1", "user-2"].flatMap((messageId) =>
          prompt.map((content) => ({
            sessionUpdate: "user_message_chunk",
            messageId,
            content,
          })),
        ),
        {
          sessionUpdate: "agent_thought_chunk",
          messageId: "assistant-1",
          content: { type: "text", text: "Thinking" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant-1",
          content: { type: "text", text: "Answer" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant-1",
          content: { type: "text", text: "." },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant-2",
          content: { type: "text", text: "Answer." },
        },
      ]);
      const legacyIds = replay.slice(8).map((chunk) => chunk.messageId);
      expect(legacyIds).toEqual([
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(String),
      ]);
      expect(legacyIds[0]).toBe(legacyIds[1]);
      expect(legacyIds[2]).toBe(legacyIds[3]);
      expect(legacyIds[0]).not.toBe(legacyIds[2]);
      h.sessionUpdate.mockClear();
      await h.agent.loadSession(createLoadSessionRequest("replay-session"));
      expect(chunks()).toEqual(replay);
    } finally {
      await h.agent.shutdown();
      h.sessionStore.dispose();
    }
  },
);
