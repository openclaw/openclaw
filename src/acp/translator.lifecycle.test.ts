import type { AcpServerOptions } from "@openclaw/acp-core/types";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import type { GatewaySessionRow } from "../gateway/session-utils.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestAcpEventLedger } from "./event-ledger.test-support.js";
import {
  createLoadSessionRequest,
  createNewSessionRequest,
  createPromptRequest,
  expectConfigOption,
} from "./translator.bridge-test-helpers.js";
import { createTranslatorScenario } from "./translator.scenario.test-support.js";
import {
  createAcpConnection,
  createAcpGateway,
  createAcpGatewayAgent,
} from "./translator.test-helpers.js";

type RequestHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
const sessionKey = "agent:main:work";
const cwd = "/tmp/openclaw";
const parentSessionKey = "agent:main:main";
function row(key: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { key, kind: "direct", updatedAt: 1_710_000_000_000, ...fields };
}
function sessions(rows: GatewaySessionRow[]) {
  return { sessions: rows, hasMore: false };
}
function encodeCursor(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function fixture(
  rows: GatewaySessionRow[] = [],
  handler?: RequestHandler,
  options: AcpServerOptions = {},
) {
  const request = vi.fn(
    handler ??
      (async (method) => {
        if (method === "chat.history") {
          return { messages: [] };
        }
        return method === "sessions.list" ? sessions(rows) : { ok: true };
      }),
  );
  return { ...createTranslatorScenario(request, { ...options, sessions: [] }), request };
}
function pagedFixture(rows: GatewaySessionRow[]) {
  return fixture([], async (method, params) => {
    if (method !== "sessions.list") {
      return { ok: true };
    }
    const limit = typeof params?.limit === "number" ? params.limit : rows.length;
    return { ...sessions(rows.slice(0, limit)), hasMore: limit < rows.length };
  });
}

const defaultKey = { defaultSessionKey: "default" };
const defaultLabel = { defaultSessionLabel: "label" };
const explicitKey = { sessionKey: "explicit" };
const existing = { ...defaultKey, requireExistingSession: true };
type Route = [
  metadata: Record<string, unknown>,
  opts: AcpServerOptions,
  expected: string | undefined,
  lookup?: { key: string } | { label: string },
  reset?: boolean,
];
it.each<Route>([
  [
    { ...explicitKey, sessionLabel: "label", resetSession: true },
    {},
    "resolved",
    { label: "label" },
    true,
  ],
  [explicitKey, defaultLabel, "explicit"],
  [{}, { ...defaultKey, ...defaultLabel }, "resolved", { label: "label" }],
  [{}, defaultKey, "default"],
  [{}, existing, "default", { key: "default" }],
  [{ ...explicitKey, requireExisting: true }, defaultLabel, "explicit", { key: "explicit" }],
  [{ requireExisting: false }, existing, "default"],
  [{}, { requireExistingSession: true }, undefined],
  [{ ...explicitKey, resetSession: false }, { resetSession: true }, "explicit"],
  [explicitKey, { resetSession: true }, "explicit", undefined, true],
])(
  "routes newSession metadata %j with defaults %j to %s",
  async (metadata, opts, expected, lookup, reset) => {
    const { agent, request, sessionStore } = fixture([], undefined, opts);
    if (lookup) {
      request.mockResolvedValueOnce({ ok: true, key: expected });
    }
    const { newSession } = agent;
    const result = await newSession({ ...createNewSessionRequest(cwd), _meta: metadata });
    const selectedKey = expected ?? `acp-bridge:${result.sessionId}`;
    expect(sessionStore.getSession(result.sessionId)?.sessionKey).toBe(selectedKey);
    expect(request.mock.calls).toEqual([
      ...(lookup ? [["sessions.resolve", lookup]] : []),
      ...(reset ? [["sessions.reset", { key: selectedKey }]] : []),
      ...(expected === undefined
        ? [["sessions.create", { key: selectedKey, cwd }]]
        : [["chat.history", { sessionKey: selectedKey, limit: 1, maxChars: 1 }]]),
      ["sessions.list", { limit: 200, search: selectedKey, includeDerivedTitles: true }],
    ]);
  },
);

it.each([
  [{ sessionLabel: "missing" }, { label: "missing" }, "Unable to resolve session label: missing"],
  [
    { sessionKey: "missing", requireExisting: true },
    { key: "missing" },
    "Session key not found: missing",
  ],
] as const)(
  "rejects an unresolved newSession route before resetting: %j",
  async (metadata, lookup, error) => {
    const { agent, request, sessionUpdate } = fixture([], async () => ({ ok: true }), {
      resetSession: true,
    });
    await expect(
      agent.newSession({ ...createNewSessionRequest(cwd), _meta: metadata }),
    ).rejects.toThrow(error);
    expect(request.mock.calls).toEqual([["sessions.resolve", lookup]]);
    expect(sessionUpdate).not.toHaveBeenCalled();
  },
);

it.each([
  ["not-base64-json", "Invalid ACP session list cursor."],
  [encodeCursor({ v: 1, offset: 10_101 }), "Invalid ACP session list cursor offset."],
  [encodeCursor({ v: 2, offset: 0 }), "Unsupported ACP session list cursor."],
  [encodeCursor([]), "Invalid ACP session list cursor."],
])(
  "rejects invalid session/list cursors before querying the Gateway: %s",
  async (cursor, error) => {
    const { agent, request } = fixture();
    await expect(agent.listSessions({ cursor })).rejects.toThrow(error);
    expect(request).not.toHaveBeenCalled();
  },
);

it("accepts a canonical session/list cursor and rejects altered spellings", async () => {
  const rows = Array.from({ length: 30 }, (_, index) =>
    row(`session-${index}`, { spawnedCwd: "/tmp/work" }),
  );
  const { agent, request } = fixture(rows);
  const canonical = encodeCursor({ v: 1, offset: 25, cwd: "/tmp/work" });
  const page = await agent.listSessions({
    cwd: "/tmp/work",
    cursor: canonical,
    _meta: { limit: 2 },
  });
  expect(page.sessions.map((session) => session.sessionId)).toEqual(["session-25", "session-26"]);
  expect(page.nextCursor).toBe(encodeCursor({ v: 1, offset: 27, cwd: "/tmp/work" }));
  request.mockClear();
  const extraField = encodeCursor({ v: 1, offset: 25, cwd: "/tmp/work", extra: true });
  for (const invalidCursor of [`${canonical}$`, extraField]) {
    await expect(agent.listSessions({ cwd: "/tmp/work", cursor: invalidCursor })).rejects.toThrow(
      "Invalid ACP session list cursor.",
    );
  }
  expect(request).not.toHaveBeenCalled();
});

it.each([
  { metadata: null, expected: 100 },
  { metadata: { limit: 2.9 }, expected: 2 },
  { metadata: { pageSize: 1_000 }, expected: 100 },
  { metadata: { limit: -1 }, expected: 1 },
])("clamps session/list page metadata: $metadata", async ({ metadata, expected }) => {
  const rows = Array.from({ length: 101 }, (_, index) => row(`session-${index}`));
  const { agent } = pagedFixture(rows);
  const result = await agent.listSessions({ _meta: metadata });
  expect(result.sessions.map((session) => session.sessionId)).toEqual(
    rows.slice(0, expected).map((session) => session.key),
  );
  expect(result.nextCursor).not.toBeNull();
});

it("bounds the Gateway fetch at the maximum accepted session/list offset", async () => {
  const { agent, request } = fixture([], async () => ({ ...sessions([]), hasMore: true }));
  await expect(
    agent.listSessions({ cursor: encodeCursor({ v: 1, offset: 10_000 }) }),
  ).resolves.toEqual({
    sessions: [],
    nextCursor: null,
  });
  expect(request.mock.calls).toEqual([
    ["sessions.list", { limit: 10_101, includeDerivedTitles: true }],
  ]);
});

it("paginates cwd-filtered sessions with lineage, safe timestamps, and filter-bound cursors", async () => {
  const rows = [
    row("child", {
      parentSessionKey,
      derivedTitle: "Child",
      spawnedWorkspaceDir: "/work/a",
      updatedAt: Infinity,
    }),
    row("unknown"),
    row("a2", { displayName: "Main", spawnedWorkspaceDir: "/work/a" }),
    row("b1", { spawnedWorkspaceDir: "/work/b" }),
    row("a3", { spawnedWorkspaceDir: "/work/a" }),
    row("a4", { spawnedWorkspaceDir: "/work/a" }),
  ];
  const { agent } = pagedFixture(rows);
  const first = await agent.listSessions({ cwd: "/work/a", _meta: { limit: 2 } });
  const second = await agent.listSessions({
    cwd: "/work/a",
    cursor: first.nextCursor,
    _meta: { limit: 2 },
  });
  expect(first.sessions.map((session) => session.sessionId)).toEqual(["child", "a2"]);
  expect(first.sessions.map((session) => session.cwd)).toEqual(["/work/a", "/work/a"]);
  expect(first.sessions[0]?.updatedAt).toBeUndefined();
  expect(first.sessions[0]?._meta).toMatchObject({
    sessionKey: "child",
    parentSessionId: parentSessionKey,
  });
  expect(second.sessions.map((session) => session.sessionId)).toEqual(["a3", "a4"]);
  expect(second.sessions.map((session) => session.cwd)).toEqual(["/work/a", "/work/a"]);
  expect(second.nextCursor).toBeNull();
  await expect(
    agent.listSessions({ cwd: "/work/a", cursor: ` ${first.nextCursor} ` }),
  ).rejects.toThrow("Invalid ACP session list cursor.");
  await expect(agent.listSessions({ cursor: first.nextCursor })).rejects.toThrow(
    /cursor does not match the cwd filter/i,
  );
  const unfiltered = await agent.listSessions({ _meta: { limit: 1 } });
  await expect(
    agent.listSessions({ cwd: "/work/a", cursor: unfiltered.nextCursor }),
  ).rejects.toThrow(/cursor does not match the cwd filter/i);
});

it("rejects relative cwd filters for session/list", async () => {
  await expect(fixture().agent.listSessions({ cwd: "relative/path" })).rejects.toThrow(
    /requires an absolute cwd/i,
  );
});

it("loads the current chat and its ACP events by either handle across detach and reset", async () => {
  let lifecycleRevision = "original";
  let expiredPages = 0;
  const messages: Array<{
    role: string;
    content: string;
    __openclaw: { id: string; runId?: string; kind?: string };
  }> = [{ role: "user", content: "Before", __openclaw: { id: "before", runId: "r1" } }];
  const { agent, sessionUpdate } = fixture(
    [],
    async (method, params) => {
      if (method === "chat.history") {
        if (expiredPages > 0 && params?.cursor) {
          expiredPages--;
          return { windowReset: true, messages: [] };
        }
        const page =
          messages.length > 1
            ? params?.cursor === "older"
              ? { messages: messages.slice(0, -1) }
              : { messages: messages.slice(-1), olderCursor: "older" }
            : { messages };
        return {
          ...page,
          sessionId: "gateway-chat",
          sessionInfo: { key: sessionKey, lifecycleRevision },
        };
      }
      if (method === "chat.send") {
        const runId = String(params?.idempotencyKey);
        messages.push(
          { role: "user", content: "Flattened Gateway prompt", __openclaw: { id: "q2", runId } },
          { role: "assistant", content: "Committed answer", __openclaw: { id: "a2", runId } },
        );
        return { runId, status: "ok" };
      }
      return sessions([]);
    },
    { defaultSessionKey: sessionKey },
  );
  const { sessionId } = await agent.newSession(createNewSessionRequest(cwd));
  await agent.setSessionMode({ sessionId, modeId: "off" });
  await agent.prompt(createPromptRequest(sessionId, "Exact editor prompt"));
  messages.push({ role: "user", content: "After", __openclaw: { id: "after", runId: "r3" } });
  const timeline = () =>
    sessionUpdate.mock.calls.flatMap(([{ update }]) => {
      if (update.sessionUpdate === "current_mode_update") {
        return [update.currentModeId];
      }
      if (
        (update.sessionUpdate === "user_message_chunk" ||
          update.sessionUpdate === "agent_message_chunk") &&
        update.content.type === "text"
      ) {
        return [update.content.text];
      }
      return [];
    });
  const load = async (handle: string) => {
    sessionUpdate.mockClear();
    await agent.loadSession(createLoadSessionRequest(handle, cwd));
    return timeline();
  };
  const beforeReset = ["Before", "off", "Exact editor prompt", "Committed answer", "After"];
  lifecycleRevision = "after-edit";
  expect(await load(sessionKey)).toEqual(beforeReset);
  await agent.setSessionMode({ sessionId: sessionKey, modeId: "high" });
  expiredPages = 2;
  await expect(load(sessionKey)).rejects.toThrow(/reconnect.*reload/i);
  expect(timeline()).toEqual([]);
  expiredPages = 1;
  for (const handle of [sessionId, sessionKey]) {
    expect.soft(await load(handle)).toEqual([...beforeReset, "high"]);
  }
  lifecycleRevision = "after-reset";
  messages.push(
    { role: "system", content: "Reset", __openclaw: { kind: "reset", id: "reset-boundary" } },
    { role: "user", content: "New chat", __openclaw: { id: "new", runId: "r4" } },
  );
  sessionUpdate.mockClear();
  await agent.resumeSession(createLoadSessionRequest(sessionId, cwd));
  expect(timeline()).toEqual([]);
  for (const modeId of ["high", "off"]) {
    await agent.setSessionMode({ sessionId, modeId });
  }
  expect(timeline()).toEqual(["high", "off"]);
  for (const handle of [sessionKey, sessionId]) {
    expect.soft(await load(handle)).toEqual(["New chat", "high", "off"]);
  }
});

it.each([
  ["start:fresh", ["high"]],
  [undefined, []],
] as const)(
  "returns the first committed chat when history fails after session/new (receipt start %s)",
  async (historyStart, replayed) => {
    const created: string[] = [];
    let unavailable = 2;
    const { agent, request, sessionUpdate } = fixture([], async (method, params) => {
      if (method === "sessions.create") {
        created.push(String(params?.key));
        return { ok: true, key: params?.key, ...(historyStart ? { historyStart } : {}) };
      }
      if (method === "chat.history") {
        if (unavailable-- > 0) {
          throw new Error("Gateway history unavailable");
        }
        return { messages: [], historyStart, sessionInfo: { key: created.at(-1) } };
      }
      return method === "sessions.list" ? sessions([]) : { ok: true };
    });
    const editorRequest = createNewSessionRequest(cwd);
    // An editor retries session/new after an error, which would commit a second chat.
    const { sessionId } = await agent
      .newSession(editorRequest)
      .catch(() => agent.newSession(editorRequest));
    expect(created).toEqual([`acp-bridge:${sessionId}`]);
    expect(request.mock.calls.filter(([method]) => method === "chat.history")).toEqual([]);
    await agent.setSessionMode({ sessionId, modeId: "high" });
    unavailable = 0;
    sessionUpdate.mockClear();
    await agent.loadSession(createLoadSessionRequest(sessionId, cwd));
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "current_mode_update" ? [update.currentModeId] : [],
      ),
    ).toEqual(replayed);
  },
);

it("does not replay editor events from a deleted chat when its key is recreated", async () => {
  // Both chats share a creation time; only the Gateway's history start tells them apart.
  let historyStart = "start:original";
  let messages: Array<{ role: string; content: string; __openclaw: { id: string } }> = [];
  const eventLedger = createTestAcpEventLedger();
  const { agent, sessionUpdate } = createTranslatorScenario(
    async (method) =>
      method === "chat.history"
        ? { messages, historyStart, sessionInfo: { key: sessionKey, createdAt: 1 } }
        : {},
    { eventLedger, sessions: [], defaultSessionKey: sessionKey },
  );
  const load = async (handle: string) => {
    sessionUpdate.mockClear();
    await agent.loadSession(createLoadSessionRequest(handle, cwd));
    return sessionUpdate.mock.calls.flatMap(([{ update }]) =>
      update.sessionUpdate === "current_mode_update"
        ? [update.currentModeId]
        : update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
    );
  };
  const { sessionId } = await agent.newSession(createNewSessionRequest(cwd));
  await agent.setSessionMode({ sessionId, modeId: "high" });
  messages = [{ role: "assistant", content: "Original note", __openclaw: { id: "old" } }];
  for (const handle of [sessionId, sessionKey]) {
    expect(await load(handle)).toEqual(["high", "Original note"]);
  }
  historyStart = "start:replacement";
  messages = [];
  for (const handle of [sessionId, sessionKey]) {
    expect(await load(handle)).toEqual([]);
  }
  await agent.setSessionMode({ sessionId, modeId: "off" });
  messages = [{ role: "assistant", content: "Replacement note", __openclaw: { id: "new" } }];
  for (const handle of [sessionId, sessionKey]) {
    expect(await load(handle)).toEqual(["off", "Replacement note"]);
  }
  // An empty view recorded without a Gateway start, or by an older Gateway, cannot vouch.
  const legacy = { sessionId: "legacy-editor", sessionKey };
  await eventLedger.startSession({
    ...legacy,
    cwd,
    complete: true,
    boundary: { gatewayHistoryThrough: null },
  });
  await eventLedger.recordUpdate({
    ...legacy,
    update: { sessionUpdate: "current_mode_update", currentModeId: "stale" },
  });
  expect(await load(legacy.sessionId)).toEqual(["Replacement note"]);
});

it("rejects resume for a missing Gateway session without creating bridge state", async () => {
  const { agent, sessionStore } = fixture();
  await expect(agent.resumeSession({ sessionId: "missing", cwd, mcpServers: [] })).rejects.toThrow(
    /Session missing not found/i,
  );
  expect(sessionStore.hasSession("missing")).toBe(false);
});

it.each([
  ["resume", true],
  ["resume", false],
  ["load", true],
  ["load", false],
] as const)(
  "%s keeps a bridge-created session after restart with complete replay=%s",
  async (route, complete) => {
    const ledger = createTestAcpEventLedger();
    const rows: GatewaySessionRow[] = [];
    const request: RequestHandler = async (method, params) => {
      const target = `agent:main:${String(params?.key)}`;
      if (method === "sessions.create") {
        rows.push(row(target, { thinkingLevel: "adaptive" }));
      }
      if (method === "sessions.resolve") {
        return { ok: true, key: rows.find((entry) => entry.key === target)?.key };
      }
      if (method === "chat.history") {
        return { messages: [] };
      }
      return method === "sessions.list" ? sessions(rows) : { ok: true };
    };
    const first = createTranslatorScenario(request, { eventLedger: ledger, sessions: [] }).agent;
    const created = await first.newSession(createNewSessionRequest(cwd));
    const key = `acp-bridge:${created.sessionId}`;
    await ledger.recordUserPrompt({
      sessionId: created.sessionId,
      sessionKey: key,
      runId: "remember",
      prompt: [{ type: "text", text: "Remember the previous turn." }],
    });
    await first.shutdown();
    if (!complete) {
      await ledger.markIncomplete({ sessionId: created.sessionId, sessionKey: key });
    }
    const second = createTranslatorScenario(request, { eventLedger: ledger, sessions: [] });
    try {
      const response = await second.agent[route === "resume" ? "resumeSession" : "loadSession"](
        createLoadSessionRequest(created.sessionId, cwd),
      );
      if (route === "resume") {
        expect(response.modes?.currentModeId).toBe("adaptive");
        expect(
          second.sessionUpdate.mock.calls.some(([{ update }]) =>
            ["user_message_chunk", "agent_message_chunk"].includes(update.sessionUpdate),
          ),
        ).toBe(false);
      } else {
        expect(second.sessionStore.getSession(created.sessionId)?.sessionKey).toBe(key);
      }
    } finally {
      await second.agent.shutdown();
    }
  },
);
it.each(["resume", "load"] as const)(
  "publishes %s snapshots in the Gateway namespace",
  async (route) => {
    const resume = route === "resume";
    const sessionId = resume ? sessionKey : "client-local-session";
    const title = "Child";
    const spawnedWorkspaceDir = "/workspace/child";
    const { agent, request, sessionUpdate, sessionStore } = fixture([
      row(sessionKey, {
        thinkingLevel: "adaptive",
        parentSessionKey,
        ...(resume ? { derivedTitle: title } : { displayName: title }),
        spawnedWorkspaceDir,
      }),
    ]);
    const result = await (resume
      ? agent.resumeSession({ sessionId, cwd, mcpServers: [] })
      : agent.loadSession({
          ...createLoadSessionRequest(sessionId),
          _meta: { sessionKey },
        }));
    expect(result.modes?.currentModeId).toBe("adaptive");
    expectConfigOption(result.configOptions, "thought_level", { currentValue: "adaptive" });
    expect(sessionStore.getSession(sessionId)?.sessionKey).toBe(sessionKey);
    if (resume) {
      expect(request.mock.calls.filter(([method]) => method === "chat.history")).toEqual([
        ["chat.history", { sessionKey, limit: 1, maxChars: 1 }],
      ]);
    }
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        title,
        updatedAt: "2024-03-09T16:00:00.000Z",
        _meta: expect.objectContaining({
          sessionKey,
          spawnedWorkspaceDir,
          parentSessionId: parentSessionKey,
        }),
      },
    });
  },
);

it.each([
  { status: "timeout", stopReason: "cancelled" },
  { status: "ok", stopReason: "end_turn" },
  { status: "error", stopReason: undefined },
] as const)(
  "settles prompts on a terminal $status acknowledgement",
  async ({ status, stopReason }) => {
    const { agent, sessionStore } = fixture([], async (method, params) => {
      if (method === "chat.send") {
        return { runId: params?.idempotencyKey, status };
      }
      return method === "sessions.list" ? sessions([row(sessionKey)]) : { ok: true };
    });
    sessionStore.createSession({ sessionId: "session-1", sessionKey, cwd });
    const prompt = agent.prompt(createPromptRequest("session-1", "hello"));
    if (status === "error") {
      await expect(prompt).rejects.toThrow("Chat failed before the run started; try again.");
    } else {
      await expect(prompt).resolves.toEqual({ stopReason });
    }
  },
);

it("drains only its own pending work and sessions during shutdown", async () => {
  const ledger = createTestAcpEventLedger();
  const recorded = createDeferredCore();
  const recordUserPrompt = ledger.recordUserPrompt.bind(ledger);
  vi.spyOn(ledger, "recordUserPrompt").mockImplementation(async (params) => {
    await recordUserPrompt(params);
    recorded.resolve();
  });
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "chat.send") {
      return { runId: params?.idempotencyKey, status: "started" };
    }
    if (method === "chat.history") {
      return { messages: [] };
    }
    return method === "sessions.list" ? sessions([]) : { ok: true };
  });
  // Both owners must see the shared store to prove shutdown isolation.
  const agentA = createAcpGatewayAgent(
    createAcpConnection(),
    createAcpGateway(request as GatewayClient["request"]),
    { eventLedger: ledger },
  );
  const agentB = createAcpGatewayAgent(
    createAcpConnection(),
    createAcpGateway(request as GatewayClient["request"]),
  );
  const sessionA = await agentA.newSession(createNewSessionRequest(cwd));
  const sessionB = await agentB.newSession(createNewSessionRequest(cwd));
  const pending = agentA.prompt(createPromptRequest(sessionA.sessionId, "hello"));
  await recorded.promise;
  const send = request.mock.calls.find(([method]) => method === "chat.send");
  expect(send?.[1]?.idempotencyKey).toBeTypeOf("string");
  await agentA.shutdown();
  await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
  expect(request.mock.calls.find(([method]) => method === "chat.abort")?.[1]).toEqual({
    sessionKey: `acp-bridge:${sessionA.sessionId}`,
    runId: send?.[1]?.idempotencyKey,
  });
  for (const agent of [agentA, agentB]) {
    await expect(agent.closeSession({ sessionId: sessionA.sessionId })).rejects.toThrow(
      `Session ${sessionA.sessionId} not found`,
    );
  }
  await expect(agentB.closeSession({ sessionId: sessionB.sessionId })).resolves.toEqual({});
});
