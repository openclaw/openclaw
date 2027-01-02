import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardSessionsBoardSpec } from "@openclaw/workboard-contract";
import { isToolResultError } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createSessionVisibilityChecker } from "openclaw/plugin-sdk/session-visibility";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import plugin from "../index.js";
import { facts } from "./sessions-board.test-support.js";
import { WorkboardStore } from "./store.js";
import { createSandboxRuntime, toolsByName } from "./test/interaction-fixtures.js";
import { referenceGateway, startEmptySessionsBoardService } from "./test/sessions-board.js";
import {
  createWorkboardSqliteTestHarness,
  createWorkboardSqliteTestStore,
} from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

function toolSet(store: WorkboardStore, agentId = "main") {
  return toolsByName(createWorkboardTools({ store, context: { agentId } }));
}

function executeTool(
  tools: ReturnType<typeof toolsByName>,
  name: string,
  params: Record<string, unknown>,
) {
  return expectDefined(tools.get(`workboard_${name}`), name).execute(name, params);
}

async function runTool(
  tools: ReturnType<typeof toolsByName>,
  name: string,
  params: Record<string, unknown>,
) {
  return readPayload(await executeTool(tools, name, params));
}

function registeredToolFactory(
  name: string,
  gateway?: Partial<OpenClawPluginApi["runtime"]["gateway"]>,
) {
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const api = createTestPluginApi();
  const sandbox = createSandboxRuntime();
  sandbox.resolveWorkspaceAuthority.mockImplementation(() => {
    throw new Error("Synchronous session reads are unavailable on PostgreSQL");
  });
  plugin.register(
    createTestPluginApi({
      runtime: { ...api.runtime, sandbox, gateway: { ...api.runtime.gateway, ...gateway } },
      runtimeSource: fileURLToPath(new URL("../index.ts", import.meta.url)),
      registerTool,
    }),
  );
  return expectDefined(
    registerTool.mock.calls.find(([, registration]) => registration?.names?.includes(name)),
    "Workboard tool factory",
  );
}

function workspaceTools(store: WorkboardStore, context: OpenClawPluginToolContext) {
  using openStore = vi.spyOn(WorkboardStore, "openSqlite");
  openStore.mockReturnValue(store);
  const [factory] = registeredToolFactory("workboard_create");
  const tools = typeof factory === "function" && factory(context);
  if (!Array.isArray(tools)) {
    throw new Error("Expected Workboard card tools.");
  }
  return toolsByName(tools);
}

function readPayload(result: unknown): Record<string, unknown> {
  return (result as { details?: Record<string, unknown> }).details ?? {};
}

describe("workboard tools", () => {
  it("completes a claimed card with an empty proofId and inline proof", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolsByName(createWorkboardTools({ store, context: { agentId: "main" } }));
    const card = await store.create({ title: "Inline completion proof" });
    const claim = readPayload(
      await tools.get("workboard_claim")?.execute("claim-inline-proof", { id: card.id }),
    );
    const completed = readPayload(
      await tools.get("workboard_complete")?.execute("complete-inline-proof", {
        id: card.id,
        token: claim.token,
        summary: "echo ok",
        proofId: "",
        proof: { status: "passed", command: "echo ok" },
      }),
    );
    expect(completed.card).toMatchObject({
      status: "done",
      metadata: { proof: [{ status: "passed", command: "echo ok" }] },
    });
    expect((await store.get(card.id))?.metadata?.proof).toHaveLength(1);
  });

  it("reuses Sessions board schemas while binding each run's live invocation authority", async () => {
    const store = createWorkboardSqliteTestStore();
    await startEmptySessionsBoardService(store);
    const board = await store.upsertBoard({ id: "sessions", kind: "sessions" });
    using openStore = vi.spyOn(WorkboardStore, "openSqlite");
    openStore.mockReturnValue(store);
    const [factory, options] = registeredToolFactory("workboard_sessions_board_update");
    expect(options?.optional).not.toBe(true);
    const context = {
      assertInvocationCurrent() {
        throw new Error("Caller authority is no longer active.");
      },
    };
    if (typeof factory === "function" || !("create" in factory)) {
      throw new Error("Expected the registered version-2 Sessions board factory.");
    }
    const tools = factory.create(context);
    const nextTools = factory.create({ assertInvocationCurrent() {} });
    if (!Array.isArray(tools) || !Array.isArray(nextTools)) {
      throw new Error("Expected Sessions board tools from the registered factory.");
    }
    for (const [index, tool] of tools.entries()) {
      expect(tool.parameters, tool.name).toBe(nextTools[index]?.parameters);
    }
    for (const [name, input] of [
      ["update", { scope: { includeArchived: true } }],
      ["move", { sessionKey: "agent:main:one", columnId: "working" }],
    ] as const) {
      const tool = expectDefined(
        tools.find((entry) => entry.name === `workboard_sessions_board_${name}`),
        name,
      );
      await expect(tool.execute(`revoked-${name}`, input)).rejects.toThrow(
        "Caller authority is no longer active.",
      );
    }
    expect(factory).toMatchObject({ contextVersion: 2 });
    expect(await store.getSessionsBoard("sessions")).toEqual(board);
    expect(await store.listSessionPlacements("sessions")).toEqual([]);
    await expect(
      expectDefined(nextTools[0], "Current Sessions board read").execute("live", {}),
    ).resolves.toMatchObject({ details: { board: { id: "sessions" } } });
  });

  it("defaults Sessions board tools only when one Sessions board exists", async () => {
    vi.useFakeTimers();
    const store = createWorkboardSqliteTestStore();
    const mobile = facts("mobile");
    const hidden = facts("dashboard:long-running");
    let readable = [mobile, hidden];
    const gateway = referenceGateway(() => readable);
    const sessionsBoard = await startEmptySessionsBoardService(store, gateway);
    try {
      using openStore = vi.spyOn(WorkboardStore, "openSqlite");
      openStore.mockReturnValue(store);
      const [factory] = registeredToolFactory("workboard_sessions_board_read");
      if (typeof factory === "function" || !("create" in factory)) {
        throw new Error("Expected the registered version-2 Sessions board factory.");
      }
      const sessionsTools = factory.create({
        assertInvocationCurrent() {},
        config: { tools: { sessions: { visibility: "all" } } },
        agentId: "main",
        sessionKey: "agent:main:requester",
      });
      if (!Array.isArray(sessionsTools)) {
        throw new Error("Expected Sessions board tools from the registered factory.");
      }
      const tools = toolsByName([...createWorkboardTools({ store, gateway }), ...sessionsTools]);
      const read = expectDefined(tools.get("workboard_sessions_board_read"), "Sessions board read");
      const update = expectDefined(
        tools.get("workboard_sessions_board_update"),
        "Sessions board update",
      );
      const move = expectDefined(tools.get("workboard_sessions_board_move"), "Sessions board move");
      await expect(read.execute("none", {})).rejects.toThrow("No Sessions board exists");
      const create = expectDefined(tools.get("workboard_board_create"), "Board create");
      const initialScope = {
        includeSessionKeys: [mobile.key],
        group: "Mobile",
        projectId: "app",
        titleContains: "iOS",
      };
      const createInput = {
        id: "sessions",
        name: "My sessions",
        kind: "sessions",
        scope: initialScope,
      };
      expect(Value.Check(create.parameters, createInput)).toBe(true);
      await expect(
        create.execute("restricted", {
          ...createInput,
          scope: { includeSessionKeys: [facts("private").key] },
        }),
      ).rejects.toThrow(/not available/i);
      expect((await store.listBoards()).boards.map(({ id }) => id)).not.toContain("sessions");
      await create.execute("create", createInput);
      readable = [hidden];
      expect(readPayload(await read.execute("one", {}))).toMatchObject({
        board: {
          id: "sessions",
          kind: "sessions",
          sessions: { scope: { ...initialScope, includeSessionKeys: [] } },
        },
        sessions: [],
      });
      const scope = {
        ...initialScope,
        includeSessionKeys: [],
        includeArchived: true,
        includeAutomation: true,
        includeHome: true,
        includeSubagents: false,
        hiddenSessionKeys: [hidden.key],
      };
      expect(Value.Check(update.parameters, { scope })).toBe(true);
      expect(Value.Check(update.parameters, { scope: { hiddenSessionKeys: [""] } })).toBe(false);
      for (const field of ["includeAutomation", "includeHome", "includeSubagents"]) {
        expect(Value.Check(update.parameters, { scope: { [field]: false } })).toBe(true);
        expect(Value.Check(update.parameters, { scope: { [field]: "true" } })).toBe(false);
      }
      await update.execute("update-one", { scope });
      const savedScope = { ...scope, includeSessionKeys: initialScope.includeSessionKeys };
      await expect(store.getSessionsBoard("sessions")).resolves.toMatchObject({
        sessions: { scope: savedScope },
      });
      const columns = [
        {
          id: "stuck",
          label: "Stuck",
          description: "Observer health is stuck, or the run failed.",
          match: [{ health: ["stuck"] }, { run: ["failed"] }],
        },
        { id: "done", label: "Done", description: "Fallback.", fallback: true },
      ];
      expect(Value.Check(update.parameters, { columns })).toBe(true);
      expect(
        Value.Check(update.parameters, {
          columns: [{ ...columns[0], match: [] }, columns[1]],
        }),
      ).toBe(false);
      await update.execute("update-any-of", { columns });
      await expect(store.getSessionsBoard("sessions")).resolves.toMatchObject({
        sessions: { columns, scope: savedScope },
      });
      await store.upsertBoard({ id: "another", kind: "sessions" });
      for (const [tool, input] of [
        [read, {}],
        [update, { scope: { includeArchived: false } }],
        [move, { sessionKey: "agent:main:example", columnId: "working" }],
      ] as const) {
        await expect(tool.execute("ambiguous", input)).rejects.toThrow(
          "boardId is required when more than one Sessions board exists",
        );
      }
      expect(readPayload(await read.execute("explicit", { boardId: "another" }))).toMatchObject({
        board: { id: "another", kind: "sessions" },
      });
      await create.execute("create-cards", { id: "cards", kind: "cards" });
      await expect(read.execute("cards", { boardId: "cards" })).rejects.toThrow(
        "This board is not a Sessions board.",
      );
      await expect(read.execute("invalid", { boardId: 42 })).rejects.toThrow();
      await expect(store.getSessionsBoard("sessions")).resolves.toMatchObject({
        sessions: { scope: savedScope },
      });
    } finally {
      await sessionsBoard.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    ["self", { sessions: { visibility: "self" } }, "work", false, ["work"]],
    ["agent", { sessions: { visibility: "agent" } }, "work", false, ["work", "other"]],
    ["tree main", { sessions: { visibility: "tree" } }, "main", false, ["work", "other"]],
    ["sandbox tree", {}, "work", true, ["work"]],
    [
      "agent-to-agent disabled",
      { agentToAgent: { enabled: false } },
      "work",
      false,
      ["work", "other"],
    ],
    ["all", {}, "work", false, ["work", "other", "payroll"]],
    ["missing requester", {}, undefined, false, []],
  ] as const)(
    "applies session policy to registered board reads and moves (%s)",
    async (_name, policy, requester, sandboxed, visible) => {
      const store = createWorkboardSqliteTestStore();
      const rows = [
        facts("work", { key: "agent:helper:work", agentId: "helper", lastActivityAt: Date.now() }),
        facts("other", {
          key: "agent:helper:other",
          agentId: "helper",
          lastActivityAt: Date.now(),
        }),
        facts("payroll", { lastMessagePreview: "private fixture", lastActivityAt: Date.now() }),
      ];
      await startEmptySessionsBoardService(store, {
        withSessionFacts: async (_selection, run) =>
          run({ scope: "fixed", revision: "fixed", sessions: rows }),
        readSessionFacts: async ({ sessionKeys }) => ({
          sessions: rows.filter(({ key }) => sessionKeys.includes(key)),
        }),
      });
      await store.upsertBoard({ id: "sessions", kind: "sessions" });
      using openStore = vi.spyOn(WorkboardStore, "openSqlite");
      openStore.mockReturnValue(store);
      const [factory] = registeredToolFactory("workboard_sessions_board_read");
      if (typeof factory === "function" || !("create" in factory)) {
        throw new Error("Expected the registered version-2 Sessions board factory.");
      }
      const created = factory.create({
        assertInvocationCurrent() {},
        config: { tools: policy },
        agentId: "helper",
        sessionKey: requester ? `agent:helper:${requester}` : undefined,
        sandboxed,
      });
      if (!Array.isArray(created)) {
        throw new Error("Expected Sessions board tools.");
      }
      const tools = toolsByName(created);
      const expected = rows
        .filter(({ label }) => visible.some((id) => id === label))
        .map(({ key }) => key);
      const read = await runTool(tools, "sessions_board_read", {});
      expect((read.sessions as Array<{ key: string }>).map(({ key }) => key)).toEqual(expected);
      const move = { sessionKey: "agent:main:payroll", columnId: "working" };
      if (expected.includes(move.sessionKey)) {
        expect((await runTool(tools, "sessions_board_move", move)).sessions).toMatchObject([
          { key: "agent:helper:work" },
          { key: "agent:helper:other" },
          { key: move.sessionKey, source: "operator" },
        ]);
      } else {
        await expect(executeTool(tools, "sessions_board_move", move)).rejects.toThrow(
          "Session is not available in this board's scope.",
        );
      }
      expect((await store.listSessionPlacements("sessions")).map((pin) => pin.sessionKey)).toEqual(
        expected.includes(move.sessionKey) ? [move.sessionKey] : [],
      );
    },
  );

  it.each([
    ["matching share", "session-shared", "session-shared", false, true],
    ["replacement transcript", "replacement-incarnation", "session-shared", false, false],
    ["async matching share", "session-shared", undefined, "session-shared", true],
    ["async declined share", "session-shared", "session-shared", undefined, false],
    [
      "async replacement transcript",
      "replacement-incarnation",
      "replacement-incarnation",
      "session-shared",
      false,
    ],
  ] as const)(
    "binds registered board reads and moves to the %s",
    async (_name, sessionId, syncGrant, asyncGrant, allowed) => {
      const store = createWorkboardSqliteTestStore();
      const requester = "agent:main:requester";
      const target = "agent:main:shared";
      const rows = [facts("shared", { sessionId, lastActivityAt: Date.now() })];
      await startEmptySessionsBoardService(store, {
        withSessionFacts: async (_selection, run) =>
          run({ scope: "scoped", revision: "scoped", sessions: rows }),
        readSessionFacts: async ({ sessionKeys }) => ({
          sessions: rows.filter(({ key }) => sessionKeys.includes(key)),
        }),
      });
      await store.upsertBoard({ id: "sessions", kind: "sessions" });
      using openStore = vi.spyOn(WorkboardStore, "openSqlite");
      openStore.mockReturnValue(store);
      const grant = (
        request: { requesterSessionKey: string; targetSessionKey: string },
        grantSessionId: string | undefined,
      ) =>
        grantSessionId &&
        request.requesterSessionKey === requester &&
        request.targetSessionKey === target
          ? { expectedSessionId: grantSessionId }
          : undefined;
      const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(
        (request) => grant(request, syncGrant),
        asyncGrant === false
          ? undefined
          : { resolveAsync: async (request) => grant(request, asyncGrant) },
      );
      try {
        const [factory] = registeredToolFactory("workboard_sessions_board_read");
        if (typeof factory === "function" || !("create" in factory)) {
          throw new Error("Expected the registered version-2 Sessions board factory.");
        }
        const created = factory.create({
          assertInvocationCurrent() {},
          config: { tools: { sessions: { visibility: "self" } } },
          agentId: "main",
          sessionKey: requester,
        });
        if (!Array.isArray(created)) {
          throw new Error("Expected Sessions board tools.");
        }
        const tools = toolsByName(created);
        const read = await runTool(tools, "sessions_board_read", {});
        expect((read.sessions as Array<{ key: string }>).map(({ key }) => key)).toEqual(
          allowed ? [target] : [],
        );
        const move = { sessionKey: target, columnId: "working" };
        if (allowed) {
          expect((await runTool(tools, "sessions_board_move", move)).sessions).toMatchObject([
            { key: target, source: "operator" },
          ]);
        } else {
          await expect(executeTool(tools, "sessions_board_move", move)).rejects.toThrow(
            "Session is not available in this board's scope.",
          );
        }
        expect(
          (await store.listSessionPlacements("sessions")).map((pin) => pin.sessionKey),
        ).toEqual(allowed ? [target] : []);
        Object.assign(expectDefined(rows[0], "Shared session"), {
          unavailable: "fixture facts unavailable",
        });
        const unavailable = await runTool(tools, "sessions_board_read", {});
        expect((unavailable.sessions as Array<{ key: string }>).map(({ key }) => key)).toEqual(
          allowed ? [target] : [],
        );
        if (allowed) {
          expect(unavailable.warning).toBe(
            "Session facts are unavailable for 1 sessions. Showing the last known placement.",
          );
          expect(unavailable.warning).not.toContain("fixture facts unavailable");
        } else {
          expect(unavailable.warning).toBeUndefined();
        }
      } finally {
        unregister();
      }
    },
  );

  it.each([
    ["archived scoped share", "agent:main:shared", "main", true, "self", true, "shared", false],
    ["ordinary archived row", "agent:main:shared", "main", true, "agent", false, "shared", true],
    ["bare cross-agent share", "legacy-shared", "other", false, "self", true, "shared", true],
    ["bare cross-agent denial", "legacy-shared", "other", false, "agent", false, "shared", false],
    [
      "bare replacement refusal",
      "legacy-shared",
      "other",
      false,
      "self",
      true,
      "replacement",
      false,
    ],
  ] as const)(
    "keeps registered row access tied to the %s",
    async (_name, key, agentId, archived, visibility, shared, sessionId, allowed) => {
      const store = createWorkboardSqliteTestStore();
      const requester = "agent:main:requester";
      const row = facts("shared", {
        key,
        agentId,
        archived,
        sessionId,
        lastActivityAt: Date.now(),
      });
      const gateway: Pick<
        OpenClawPluginApi["runtime"]["gateway"],
        "withSessionFacts" | "readSessionFacts"
      > = {
        withSessionFacts: async (_selection, run) =>
          run({ scope: "row-owner", revision: "row-owner", sessions: [row] }),
        readSessionFacts: async () => ({ sessions: [row] }),
      };
      const service = await startEmptySessionsBoardService(store, gateway);
      await store.upsertBoard({ id: "sessions", kind: "sessions" });
      await store.updateSessionsBoard("sessions", { scope: { includeArchived: true } });
      using openStore = vi.spyOn(WorkboardStore, "openSqlite");
      openStore.mockReturnValue(store);
      const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(
        () => undefined,
        {
          resolveAsync: async (request) =>
            shared && request.requesterSessionKey === requester && request.targetSessionKey === key
              ? { expectedSessionId: "shared" }
              : undefined,
        },
      );
      try {
        const [factory] = registeredToolFactory("workboard_sessions_board_read", gateway);
        if (typeof factory === "function" || !("create" in factory)) {
          throw new Error("Expected the registered version-2 Sessions board factory.");
        }
        const created = factory.create({
          assertInvocationCurrent() {},
          config: { tools: { sessions: { visibility } } },
          agentId: "main",
          sessionKey: requester,
        });
        if (!Array.isArray(created)) {
          throw new Error("Expected Sessions board tools.");
        }
        const tools = toolsByName(created);
        expect((await service.read("sessions")).sessions.map((session) => session.key)).toEqual([
          key,
        ]);
        const read = await runTool(tools, "sessions_board_read", {});
        expect
          .soft((read.sessions as Array<{ key: string }>).map((session) => session.key))
          .toEqual(allowed ? [key] : []);
        const move = { sessionKey: key, columnId: "working" };
        if (allowed) {
          expect((await runTool(tools, "sessions_board_move", move)).sessions).toMatchObject([
            { key, source: "operator" },
          ]);
        } else {
          await expect
            .soft(executeTool(tools, "sessions_board_move", move))
            .rejects.toThrow("Session is not available in this board's scope.");
        }
        expect
          .soft((await store.listSessionPlacements("sessions")).map((pin) => pin.sessionKey))
          .toEqual(allowed ? [key] : []);
      } finally {
        unregister();
      }
    },
  );

  it("does not reveal saved membership through explicitly submitted references", async () => {
    const store = createWorkboardSqliteTestStore();
    const own = facts("requester", { lastActivityAt: Date.now() });
    const hidden = facts("hidden", { lastActivityAt: Date.now() });
    const gateway = {
      ...referenceGateway(() => [own, hidden]),
      readSessionFacts: async () => ({ sessions: [own, hidden] }),
    };
    await startEmptySessionsBoardService(store, gateway);
    using openStore = vi.spyOn(WorkboardStore, "openSqlite");
    openStore.mockReturnValue(store);
    const [factory] = registeredToolFactory("workboard_sessions_board_read", gateway);
    if (typeof factory === "function" || !("create" in factory)) {
      throw new Error("Expected the registered version-2 Sessions board factory.");
    }
    const created = factory.create({
      assertInvocationCurrent() {},
      config: { tools: { sessions: { visibility: "self" } } },
      agentId: "main",
      sessionKey: own.key,
    });
    if (!Array.isArray(created)) {
      throw new Error("Expected Sessions board tools.");
    }
    const tools = toolsByName(created);
    for (const saved of [true, false]) {
      const boardId = saved ? "saved-reference" : "absent-reference";
      await store.upsertBoard({ id: boardId, kind: "sessions" });
      const scope = {
        includeSessionKeys: saved ? [hidden.key] : [],
        hiddenSessionKeys: saved ? [hidden.key] : [],
      };
      await store.updateSessionsBoard(boardId, { scope });
      const before = (await store.getSessionsBoard(boardId)).sessions.scope;
      for (const patch of [
        { scope: { includeSessionKeys: [hidden.key] } },
        { scope: { hiddenSessionKeys: [hidden.key] } },
        { scopeChanges: { includeSessionKeys: [hidden.key] } },
        { scopeChanges: { hideSessionKey: hidden.key } },
      ]) {
        await expect
          .soft(executeTool(tools, "sessions_board_update", { boardId, ...patch }))
          .rejects.toThrow("Session is not available in this board's scope.");
        expect.soft((await store.getSessionsBoard(boardId)).sessions.scope).toEqual(before);
      }
    }
  });

  it.each([
    ["restricted", "session-shared", false, false, false, false],
    ["matching share", "session-shared", true, false, true, false],
    ["replacement transcript", "replacement", true, false, false, false],
    ["unrestricted", "session-shared", false, false, true, false],
    ["unavailable", "session-shared", true, true, false, false],
    ["async matching share", "session-shared", false, false, true, "session-shared"],
    ["async declined share", "session-shared", true, false, false, undefined],
    ["async replacement transcript", "replacement", true, false, false, "session-shared"],
  ] as const)(
    "filters saved board references in agent-facing results (%s)",
    async (mode, sessionId, shared, unavailable, allowed, asyncGrant) => {
      const store = createWorkboardSqliteTestStore();
      const own = facts("requester", { lastActivityAt: Date.now() });
      const target = facts("shared", { sessionId, lastActivityAt: Date.now() });
      const rows = [
        own,
        { ...target, ...(unavailable ? { unavailable: "fixture unavailable" } : {}) },
      ];
      const gateway: Pick<
        OpenClawPluginApi["runtime"]["gateway"],
        "withSessionFacts" | "readSessionFacts"
      > = {
        withSessionFacts: async (selection, run) =>
          run({
            scope: "references",
            revision: "references",
            sessions: rows.filter(
              (row) => !selection.sessionKeys || selection.sessionKeys.includes(row.key),
            ),
          }),
        readSessionFacts: async ({ sessionKeys }) => ({
          sessions: rows.filter(({ key }) => sessionKeys.includes(key)),
        }),
      };
      const service = await startEmptySessionsBoardService(store, gateway);
      await store.upsertBoard({ id: "sessions", kind: "sessions" });
      const scope = { includeSessionKeys: [own.key, target.key], hiddenSessionKeys: [target.key] };
      await store.updateSessionsBoard("sessions", { scope, agentSessionKey: target.key });
      using openStore = vi.spyOn(WorkboardStore, "openSqlite");
      openStore.mockReturnValue(store);
      const grant = (
        request: { requesterSessionKey: string; targetSessionKey: string },
        grantSessionId: string | undefined,
      ) =>
        grantSessionId &&
        request.requesterSessionKey === own.key &&
        request.targetSessionKey === target.key
          ? { expectedSessionId: grantSessionId }
          : undefined;
      const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(
        (request) => grant(request, shared ? "session-shared" : undefined),
        asyncGrant === false
          ? undefined
          : { resolveAsync: async (request) => grant(request, asyncGrant) },
      );
      try {
        const context = {
          assertInvocationCurrent() {},
          config: {
            tools: {
              sessions: {
                visibility: mode === "unrestricted" ? ("all" as const) : ("self" as const),
              },
            },
          },
          agentId: "main",
          sessionKey: own.key,
        };
        const [factory] = registeredToolFactory("workboard_sessions_board_read", gateway);
        if (typeof factory === "function" || !("create" in factory)) {
          throw new Error("Expected the registered version-2 Sessions board factory.");
        }
        const created = factory.create(context);
        if (!Array.isArray(created)) {
          throw new Error("Expected Sessions board tools.");
        }
        const tools = toolsByName(created);
        const expectedScope = allowed ? scope : { includeSessionKeys: [own.key] };
        const read = await runTool(tools, "sessions_board_read", {});
        expect((read.board as { sessions: { scope: unknown } }).sessions.scope).toEqual(
          expectedScope,
        );
        expect((read.sessions as Array<{ key: string }>).map(({ key }) => key)).toEqual([own.key]);
        const moved = await runTool(tools, "sessions_board_move", {
          sessionKey: own.key,
          columnId: "working",
        });
        expect((moved.board as { sessions: { scope: unknown } }).sessions.scope).toEqual(
          expectedScope,
        );
        const updated = await runTool(tools, "sessions_board_update", {
          columns: (await store.getSessionsBoard("sessions")).sessions.columns,
        });
        expect((updated.board as { sessions: { scope: unknown } }).sessions.scope).toEqual(
          expectedScope,
        );
        // Card-tool board metadata uses the same reference presenter.
        const metadata = toolsByName(createWorkboardTools({ store, context, gateway }));
        const boards = (await runTool(metadata, "boards", {})).boards as Array<{
          id: string;
          sessions?: { scope: unknown; agentSessionKey?: string };
        }>;
        expect(boards.find(({ id }) => id === "sessions")?.sessions?.scope).toEqual(expectedScope);
        const archived = await runTool(metadata, "board_archive", {
          id: "sessions",
          archived: false,
        });
        expect((archived.board as { sessions: { scope: unknown } }).sessions.scope).toEqual(
          expectedScope,
        );
        const upserted = await runTool(metadata, "board_create", {
          id: "sessions",
          kind: "sessions",
          name: "Retained scope",
        });
        expect((upserted.board as { sessions: { scope: unknown } }).sessions.scope).toEqual(
          expectedScope,
        );
        for (const result of [read, moved, updated, archived, upserted]) {
          expect(
            (result.board as { sessions: WorkboardSessionsBoardSpec }).sessions.agentSessionKey,
          ).toBe(allowed ? target.key : undefined);
        }
        expect(boards.find(({ id }) => id === "sessions")?.sessions?.agentSessionKey).toBe(
          allowed ? target.key : undefined,
        );
        expect((await store.getSessionsBoard("sessions")).sessions.agentSessionKey).toBe(
          target.key,
        );
        expect((await store.getSessionsBoard("sessions")).sessions.scope).toEqual(scope);
        expect((await service.read("sessions")).board.sessions.scope).toEqual(
          unavailable ? { includeSessionKeys: [own.key] } : scope,
        );

        // Replacing the caller-visible scope must retain saved references it cannot read.
        const returnedScope = (read.board as { sessions: WorkboardSessionsBoardSpec }).sessions
          .scope;
        await runTool(tools, "sessions_board_update", {
          scope: { ...returnedScope, maxAgeHours: 1 },
        });
        expect((await store.getSessionsBoard("sessions")).sessions.scope).toEqual({
          ...scope,
          maxAgeHours: 1,
        });
        // Readable references can still be removed, including an explicit empty selection.
        await runTool(tools, "sessions_board_update", {
          scope: {
            ...returnedScope,
            maxAgeHours: 2,
            includeSessionKeys: [],
            hiddenSessionKeys: [],
          },
        });
        expect((await store.getSessionsBoard("sessions")).sessions.scope).toEqual({
          maxAgeHours: 2,
          includeSessionKeys: allowed ? [] : [target.key],
          ...(!allowed ? { hiddenSessionKeys: [target.key] } : {}),
        });

        // New saved references must be authorized before either tool persists them.
        await store.upsertBoard({ id: "reference-additions", kind: "sessions" });
        for (const field of ["includeSessionKeys", "hiddenSessionKeys"] as const) {
          await store.updateSessionsBoard("reference-additions", {
            scope: { includeSessionKeys: [], hiddenSessionKeys: [] },
          });
          const before = (await store.getSessionsBoard("reference-additions")).sessions.scope;
          const addition = { includeSessionKeys: [], [field]: [target.key] };
          const update = () =>
            executeTool(tools, "sessions_board_update", {
              boardId: "reference-additions",
              scope: addition,
            });
          const id = `new-${field}`;
          const create = () =>
            executeTool(metadata, "board_create", { id, kind: "sessions", scope: addition });
          if (allowed) {
            await update();
            expect(
              (await store.getSessionsBoard("reference-additions")).sessions.scope?.[field],
            ).toEqual([target.key]);
            await create();
            expect((await store.getSessionsBoard(id)).sessions.scope?.[field]).toEqual([
              target.key,
            ]);
          } else {
            await expect
              .soft(update())
              .rejects.toThrow("Session is not available in this board's scope.");
            expect
              .soft((await store.getSessionsBoard("reference-additions")).sessions.scope)
              .toEqual(before);
            await expect
              .soft(create())
              .rejects.toThrow("Session is not available in this board's scope.");
            expect
              .soft((await store.listBoards()).boards.some((board) => board.id === id))
              .toBe(false);
          }
        }
      } finally {
        unregister();
      }
    },
  );

  it.each([
    ["workspace-only", true, false],
    ["unrestricted", false, false],
    ["sandboxed", false, true],
  ] as const)(
    "inherits %s filesystem authority for workspace metadata",
    async (_name, workspaceOnly, sandboxed) => {
      const store = createWorkboardSqliteTestStore();
      const confined = workspaceOnly || sandboxed;
      const tools = workspaceTools(store, {
        agentId: "main",
        workspaceDir: "/workspace",
        fsPolicy: { workspaceOnly },
        sandboxed,
        sandboxWorkspaceWritable: sandboxed,
        sessionKey: "agent:main:subagent:workboard",
        config: {},
      });
      if (confined) {
        await expect(
          executeTool(tools, "create", {
            title: "Outside",
            workspace: { kind: "worktree", path: "/outside/repo" },
          }),
        ).rejects.toThrow(/outside the caller/);
      }
      await expect(
        executeTool(tools, "create", {
          title: "Allowed",
          workspace: { kind: "worktree", path: confined ? "/workspace/repo" : "/outside/repo" },
          workspaceAccess: { unrestricted: true },
        }),
      ).resolves.toBeDefined();
      expect((await store.list())[0]?.metadata?.automation?.workspaceAccess).toMatchObject(
        confined
          ? { unrestricted: false, roots: ["/workspace"], writable: true }
          : { unrestricted: true },
      );
    },
  );

  it("keeps missing sandbox write access read-only while allowing manual card movement", async () => {
    const store = createWorkboardSqliteTestStore();
    const context: OpenClawPluginToolContext = {
      agentId: "main",
      sessionKey: "agent:main:subagent:readonly",
      workspaceDir: "/workspace",
      sandboxed: true,
      config: {},
    };
    const tools = workspaceTools(store, context);

    const created = (
      await runTool(tools, "create", {
        title: "Read-only card",
      })
    ).card as { id: string };
    await expect(
      executeTool(tools, "promote", { id: created.id, force: true }),
    ).resolves.toBeDefined();
    await expect(store.get(created.id)).resolves.toMatchObject({
      status: "ready",
      metadata: {
        automation: {
          workspaceAccess: { unrestricted: false, roots: ["/workspace"], writable: false },
        },
      },
    });
  });

  it("lists archived cards only when requested", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolSet(store);
    const active = await store.create({ title: "Active" });
    const closed = await store.create({ title: "Closed", status: "done" });
    const archived = await store.archive(closed.id, true);
    expect((await runTool(tools, "list", {})).cards).toEqual([
      expect.objectContaining({ id: active.id }),
    ]);
    expect((await runTool(tools, "list", { includeArchived: true })).cards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: closed.id, archivedAt: archived.metadata?.archivedAt }),
      ]),
    );
  });

  it("creates one parent link when given both the short and full card ID", async () => {
    const store = createWorkboardSqliteTestStore();
    const parent = await store.create({ title: "Write release notes" });
    const tools = toolSet(store);
    const { card } = await runTool(tools, "create", {
      title: "Publish release notes",
      parents: [parent.id.slice(0, 8), parent.id],
    });

    expect(card).toMatchObject({
      metadata: {
        automation: { createdByCardId: parent.id },
        links: [expect.objectContaining({ type: "parent", targetCardId: parent.id })],
      },
    });
  });

  it("accepts the same unique short card ID in read, claim, comment, and move", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await store.create({ title: "Short ID card" });
    const id = card.id.slice(0, 8);
    using list = vi.spyOn(store, "list");
    const tools = toolSet(store);

    expect(await runTool(tools, "read", { id })).toMatchObject({ card: { id: card.id } });
    expect(await runTool(tools, "claim", { id })).toMatchObject({
      card: { id: card.id, status: "running" },
    });
    await runTool(tools, "comment", { id, body: "Using the displayed ID" });
    await runTool(tools, "move", { id, status: "review" });
    expect(await runTool(tools, "read", { id: card.id })).toMatchObject({
      card: {
        id: card.id,
        status: "review",
        metadata: { comments: [expect.objectContaining({ body: "Using the displayed ID" })] },
      },
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects ambiguous card prefixes without changing matching cards", async () => {
    const { store, stores } = createWorkboardSqliteTestHarness();
    const first = await store.create({ title: "First" });
    const id = first.id.slice(0, 8);
    const secondId = `${id}-second`;
    await stores.cards.register(secondId, {
      version: 1,
      card: { ...first, id: secondId, title: "Second", events: [] },
    });
    const thirdId = `${id}-third`;
    await stores.cards.register(thirdId, {
      version: 1,
      card: { ...first, id: thirdId, title: "Third", events: [] },
    });
    const before = await store.list();
    const tools = toolSet(store);

    await expect(executeTool(tools, "read", { id })).rejects.toThrow(
      `Ambiguous card id prefix: ${id} (at least 2 matches)`,
    );
    await expect(executeTool(tools, "move", { id, status: "ready" })).rejects.toThrow(
      `Ambiguous card id prefix: ${id} (at least 2 matches)`,
    );
    expect(await store.list()).toEqual(before);
  });

  it("prefers exact IDs and treats punctuation, case and Unicode literally", async () => {
    const { store, stores } = createWorkboardSqliteTestHarness();
    const card = await store.create({ title: "Template" });
    for (const id of ["A%_🌟", "A%_🌟-longer", "Axy🌟-other", "ä-id", "\u{10ffff}-id"]) {
      await stores.cards.register(id, { version: 1, card: { ...card, id, events: [] } });
    }
    const tools = toolSet(store);
    expect(await runTool(tools, "read", { id: " A%_🌟 " })).toMatchObject({
      card: { id: "A%_🌟" },
    });
    expect(await runTool(tools, "read", { id: "A%_🌟-" })).toMatchObject({
      card: { id: "A%_🌟-longer" },
    });
    for (const id of ["ä", "\u{10ffff}"]) {
      expect(await runTool(tools, "read", { id })).toMatchObject({ card: { id: `${id}-id` } });
    }
    await expect(executeTool(tools, "read", { id: "a%_" })).rejects.toThrow("card not found");
  });

  it("keeps the read card and context together and reads committed edits on the next call", async () => {
    const { store, stores } = createWorkboardSqliteTestHarness();
    const card = await store.create({ title: "Before edit", notes: "Original instructions" });
    const read = expectDefined(
      createWorkboardTools({ store }).find((tool) => tool.name === "workboard_read"),
      "Workboard read",
    );
    const lookup = stores.cards.lookup.bind(stores.cards);
    using concurrentEdit = vi.spyOn(stores.cards, "lookup");
    concurrentEdit.mockImplementationOnce(async (id) => {
      const captured = await lookup(id);
      await store.update(card.id, { title: "After edit", notes: "Revised instructions" });
      return captured;
    });

    const captured = readPayload(await read.execute("captured", { id: card.id }));
    expect(captured.card).toMatchObject({
      title: "Before edit",
      notes: "Original instructions",
    });
    expect(captured.workerContext).toContain("Title: Before edit");
    expect(captured.workerContext).toContain("Original instructions");
    expect(captured.workerContext).not.toContain("Revised instructions");

    const updated = readPayload(await read.execute("updated", { id: card.id }));
    expect(updated.card).toMatchObject({ title: "After edit", notes: "Revised instructions" });
    expect(updated.workerContext).toContain("Title: After edit");
    expect(updated.workerContext).toContain("Revised instructions");
    await expect(read.execute("missing", { id: "missing-card" })).rejects.toThrow(
      "card not found: missing-card",
    );
  });

  it("claims an already counted running card without granting another owner slot", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolSet(store);
    const running = { status: "running", agentId: "main" };
    await runTool(tools, "create", { title: "Other work", ...running });
    const target = await runTool(tools, "create", { title: "Current work", ...running });
    const { id } = target.card as { id: string };
    const claimed = await runTool(tools, "claim", { id });
    expect(claimed.card).toMatchObject({
      status: "running",
      metadata: { claim: { ownerId: "main" } },
    });
    await runTool(tools, "heartbeat", { id, token: claimed.token });
    await expect(executeTool(tools, "claim", { id })).rejects.toThrow("already claimed");

    const queued = await store.create({ title: "New work", status: "todo", agentId: "main" });
    const other = await store.create({ title: "Other owner", status: "running", agentId: "other" });
    for (const card of [queued, other]) {
      await expect(executeTool(tools, "claim", { id: card.id })).rejects.toThrow(
        "Owner main already has active Workboard work.",
      );
      expect(await store.get(card.id)).toEqual(card);
    }
  });

  it("returns an actionable tool input error when claiming a blocked dependent card", async () => {
    const store = createWorkboardSqliteTestStore();
    const parent = await store.create({ title: "Completed parent", status: "done" });
    const child = await store.create({ title: "Blocked child", parents: [parent.id] });
    const tools = toolSet(store);
    const claim = expectDefined(tools.get("workboard_claim"), "Workboard claim");
    const claimed = readPayload(await claim.execute("claim", { id: child.id }));
    await expectDefined(tools.get("workboard_block"), "Workboard block").execute("block", {
      id: child.id,
      token: claimed.token,
      reason: "Waiting for review",
    });

    await expect(claim.execute("blocked-claim", { id: child.id })).rejects.toMatchObject({
      name: "ToolInputError",
      message: "card is blocked; use workboard_unblock before claiming.",
    });
  });

  it("keeps blocked-card mutations out of the host tool failure contract", async () => {
    const { store, stores } = createWorkboardSqliteTestHarness();
    const byName = toolSet(store);
    const token = "claim-token-1";
    const card = await store.create({ title: "Blocked work", status: "blocked" });
    await stores.cards.register(card.id, {
      version: 1,
      card: {
        ...card,
        metadata: { claim: { ownerId: "main", token, claimedAt: 1, lastHeartbeatAt: 1 } },
      },
    });
    const id = card.id;

    const calls = [
      ["workboard_comment", { id, token, body: "still waiting on review" }],
      ["workboard_heartbeat", { id, token, note: "still blocked" }],
      ["workboard_release", { id, token }],
    ] as const;
    for (const [name, params] of calls) {
      const result = await expectDefined(byName.get(name), name).execute(name, params);
      expect(isToolResultError(result), name).toBe(false);
      expect(readPayload(result).card, name).toMatchObject({ id, status: "blocked" });
    }
    expect((await stores.cards.lookup(id))?.card).toMatchObject({
      status: "blocked",
      metadata: {
        comments: [
          expect.objectContaining({ body: "still waiting on review" }),
          expect.objectContaining({ body: "still blocked" }),
        ],
      },
    });
    expect((await stores.cards.lookup(id))?.card.metadata?.claim).toBeUndefined();
  });

  it("requires claim scope before creating or linking dependencies against claimed cards", async () => {
    const store = createWorkboardSqliteTestStore();
    const mainTools = toolSet(store);
    const otherTools = toolSet(store, "other");
    const parent = await store.create({ title: "Claimed parent" });
    const claimed = await store.claim(parent.id, { ownerId: "main", token: "parent-token" });

    await expect(
      executeTool(otherTools, "create", {
        title: "Blocked child",
        parents: [parent.id],
      }),
    ).rejects.toThrow(/claimed by main/);
    await expect(
      executeTool(otherTools, "create", {
        title: "Blocked child",
        parents: parent.id,
      }),
    ).rejects.toThrow(/claimed by main/);
    expect(await store.list()).toHaveLength(1);

    await expect(
      executeTool(otherTools, "create", {
        title: "Wrong token child",
        parents: [parent.id],
        token: "test-token-placeholder",
      }),
    ).rejects.toThrow(/claimed by main/);
    await executeTool(otherTools, "create", {
      title: "Scoped child",
      parents: [parent.id],
      token: claimed.token,
    });
    const child = await store.create({ title: "Claimed child" });
    await store.claim(child.id, { ownerId: "child-worker", token: "child-token" });
    await expect(
      executeTool(otherTools, "link", {
        parentId: parent.id,
        childId: child.id,
      }),
    ).rejects.toThrow(/claimed by main/);

    const linked = await runTool(otherTools, "link", {
      parentId: parent.id,
      childId: (await store.create({ title: "Idle child" })).id,
      token: claimed.token,
    });
    expect(linked.card).toMatchObject({ status: "todo" });

    await expect(
      executeTool(mainTools, "link", {
        parentId: parent.id,
        childId: child.id,
        token: "child-token",
      }),
    ).rejects.toThrow(/active child/);
  });

  it("creates dependent cards and completes claimed work through tools", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolSet(store);

    const parentPayload = await runTool(tools, "create", {
      title: "Parent",
      status: "running",
    });
    const parent = parentPayload.card as { id: string };
    const childPayload = await runTool(tools, "create", {
      title: "Child",
      parents: [parent.id],
      tenant: "qa",
      skills: ["testing"],
    });
    const child = childPayload.card as { id: string; status: string };
    expect(child.status).toBe("todo");

    await expect(
      executeTool(tools, "complete", {
        id: parent.id,
        summary: "Too early.",
      }),
    ).rejects.toThrow(/claimed/);
    await expect(
      executeTool(tools, "block", {
        id: child.id,
        reason: "Too early.",
      }),
    ).rejects.toThrow(/claimed/);
    await expect(
      executeTool(tools, "protocol_violation", {
        id: child.id,
        detail: "Too early.",
      }),
    ).rejects.toThrow(/claimed/);

    const claimed = await runTool(tools, "claim", { id: parent.id });
    expect(claimed.card).toMatchObject({
      status: "running",
      metadata: { claim: { ownerId: "main", token: "[redacted]" } },
    });
    const read = await runTool(tools, "read", { id: parent.id });
    expect(read.workerContext).toContain("Parent");
    expect(read.card).toMatchObject({ metadata: { claim: { token: "[redacted]" } } });
    const claimOnlyRelease = await runTool(tools, "release", {
      id: parent.id,
      token: claimed.token,
    });
    expect(claimOnlyRelease.card).toMatchObject({ status: "running" });
    expect((await store.get(parent.id))?.metadata?.claim).toBeUndefined();
    expect(tools.get("workboard_release")).toMatchObject({
      description:
        "Release this agent's Workboard claim. Omitting status only clears the claim and preserves the current card status, including running. Pass status (e.g. todo, ready, or review) to pause or hand off work.",
      parameters: {
        properties: { status: { description: "Omit: clear claim only, preserve status." } },
      },
    });
    const released = await runTool(tools, "release", {
      id: parent.id,
      token: (await runTool(tools, "claim", { id: parent.id })).token,
      status: "review",
    });
    expect(released.card).toMatchObject({ status: "review" });
    expect((released.card as { metadata?: { claim?: unknown } }).metadata?.claim).toBeUndefined();
    const token = (await runTool(tools, "claim", { id: parent.id })).token as string;
    const pendingProof = await runTool(tools, "proof", {
      id: parent.id,
      token,
      status: "passed",
      command: "pnpm test extensions/workboard",
    });
    expect(pendingProof.proofId).toEqual(expect.any(String));
    const completed = await runTool(tools, "complete", {
      id: parent.id,
      token,
      summary: "Done.",
      createdCardIds: [child.id],
      proofId: pendingProof.proofId,
    });
    expect(completed.card).toMatchObject({
      status: "done",
      metadata: { proof: [{ id: pendingProof.proofId, status: "passed" }] },
    });

    const dispatch = await runTool(tools, "dispatch", {});
    expect(dispatch.promoted).toEqual([expect.objectContaining({ id: child.id, status: "ready" })]);
  });

  it("redacts claim tokens from dispatch tool results", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolSet(store);
    const card = await store.create({
      title: "Scheduled",
      status: "scheduled",
      scheduledAt: 1,
    });
    await store.update(card.id, {
      metadata: {
        ...card.metadata,
        claim: {
          ownerId: "main",
          token: "secret-token",
          claimedAt: 1,
          lastHeartbeatAt: 1,
          expiresAt: Date.now() + 60_000,
        },
      },
    });

    const dispatch = await runTool(tools, "dispatch", {});

    const promoted = dispatch.promoted as Array<{
      metadata?: { claim?: { token?: string } };
    }>;
    expect(promoted).toEqual([expect.objectContaining({ id: card.id })]);
    expect(promoted[0]?.metadata?.claim?.token).toBe("[redacted]");
  });

  it("validates board appearance resets and exposes lifecycle tools", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolsByName(
      createWorkboardTools({
        store,
        context: { agentId: "main" },
      }),
    );

    const boardPayload = readPayload(
      await expectDefined(
        tools.get("workboard_board_create"),
        "workboard board create tool",
      ).execute("call-board", {
        id: "planning",
        name: "Planning",
        automationJobId: "job-categorize-planning",
        orchestration: {
          autoDecompose: true,
          autoDecomposePerDispatch: 2,
          orchestratorProfile: "planner",
        },
      }),
    );
    expect(boardPayload.board).toMatchObject({
      id: "planning",
      name: "Planning",
      automationJobId: "job-categorize-planning",
      orchestration: {
        autoDecompose: true,
        autoDecomposePerDispatch: 2,
        orchestratorProfile: "planner",
      },
    });
    const boardCreate = expectDefined(
      tools.get("workboard_board_create"),
      "workboard board create tool",
    );
    expect(
      [
        { id: "planning", automationJobId: "job-categorize-planning" },
        { id: "planning", clearAppearance: ["icon", "color"] },
        { id: "planning", automationJobId: "" },
        { id: "planning", clearAppearance: ["name"] },
      ].map((input) => Value.Check(boardCreate.parameters, input)),
    ).toEqual([true, true, false, false]);

    const parent = await store.create({
      title: "Rough",
      status: "triage",
      boardId: "planning",
      idempotencyKey: "planning:rough",
    });
    const specified = readPayload(
      await tools.get("workboard_specify")?.execute("call-specify", {
        id: parent.id,
        title: "Specified",
        summary: "Ready to split.",
      }),
    );
    expect(specified.card).toMatchObject({ title: "Specified", status: "todo" });

    const decomposed = readPayload(
      await tools.get("workboard_decompose")?.execute("call-decompose", {
        id: parent.id,
        summary: "Split.",
        children: [{ title: "Child A" }, { title: "Child B" }],
      }),
    );
    expect(decomposed.parent).toMatchObject({ status: "done" });
    expect(decomposed.children).toEqual([
      expect.objectContaining({ title: "Child A" }),
      expect.objectContaining({ title: "Child B" }),
    ]);

    const runs = readPayload(
      await tools.get("workboard_runs")?.execute("call-runs", { id: parent.id }),
    );
    expect(runs.attempts).toEqual([]);

    const subscription = readPayload(
      await tools.get("workboard_notify_subscribe")?.execute("call-subscribe", {
        boardId: "planning",
        cardId: parent.id,
        target: "session:operator",
        eventKinds: ["completed"],
      }),
    );
    expect(subscription.subscription).toMatchObject({
      boardId: "planning",
      cardId: parent.id,
      target: "session:operator",
      eventKinds: ["completed"],
    });

    const list = readPayload(
      await tools.get("workboard_notify_list")?.execute("call-notify-list", {
        boardId: "planning",
      }),
    );
    expect(list.subscriptions).toEqual([
      expect.objectContaining({ cardId: parent.id, target: "session:operator" }),
    ]);

    const events = readPayload(
      await tools.get("workboard_notify_advance")?.execute("call-notify-events", {
        subscriptionId: (subscription.subscription as { id: string }).id,
      }),
    );
    expect(events.events).toEqual([expect.objectContaining({ kind: "completed" })]);

    const attached = readPayload(
      await tools.get("workboard_attachment_add")?.execute("call-attach", {
        id: parent.id,
        fileName: "result.txt",
        contentBase64: Buffer.from("done").toString("base64"),
      }),
    );
    expect(attached.card).toMatchObject({
      metadata: { attachments: [expect.objectContaining({ fileName: "result.txt" })] },
    });
    const attachments = (attached.card as { metadata: { attachments: Array<{ id: string }> } })
      .metadata.attachments;
    const attachmentId = expectDefined(attachments[0], "workboard attachment").id;
    const attachment = readPayload(
      await tools.get("workboard_attachment_read")?.execute("call-attachment-read", {
        id: attachmentId,
      }),
    );
    expect(Buffer.from(attachment.contentBase64 as string, "base64").toString("utf8")).toBe("done");
  });

  it("reuses schemas across turns with current store and claim scope", async () => {
    const previousStore = createWorkboardSqliteTestStore();
    const previous = toolSet(previousStore, "agent-a");
    for (const ownerId of ["agent-b", "agent-b", "agent-c"]) {
      const store = createWorkboardSqliteTestStore();
      const tools = toolSet(store, ownerId);
      for (const [name, tool] of tools) {
        expect(tool.parameters, name).toBe(previous.get(name)?.parameters);
      }
      const card = await store.create({ title: "Move tool card", status: "todo" });
      const unclaimed = await runTool(tools, "move", { id: card.id, status: "ready" });
      expect(unclaimed.card).toMatchObject({ status: "ready" });
      const claim = await runTool(tools, "claim", { id: card.id });
      const other = toolSet(store, "agent-a");
      await expect(executeTool(other, "move", { id: card.id, status: "review" })).rejects.toThrow(
        `card is claimed by ${ownerId}`,
      );
      const claimed = await runTool(other, "move", {
        id: card.id,
        status: "review",
        token: claim.token,
      });
      expect(claimed.card).toMatchObject({
        status: "review",
        metadata: { claim: { ownerId } },
      });
    }
    expect(await previousStore.list()).toEqual([]);
  });

  it("refuses a late completion from a run the card has already retried", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await store.create({ title: "Quiet slow job", status: "ready" });
    const sessionKey = "agent:alpha:subagent:workboard-quiet-slow";
    const launch = async (runId: string) => {
      const claim = await store.claim(card.id, { ownerId: "alpha" });
      const prepared = await store.prepareExecutionLaunch(card.id, {
        requestedSessionKey: sessionKey,
        now: claim.card.updatedAt + 1,
        scope: { ownerId: "alpha", token: claim.token },
      });
      await store.acceptExecutionLaunch(card.id, {
        expectedLaunch: prepared.launch,
        expectedSessionKey: prepared.launch.requestedSessionKey,
        expectedRunId: prepared.launch.provisionalRunId,
        sessionKey,
        runId,
        execution: { ...prepared.card.execution!, sessionKey, runId },
        acceptedAt: prepared.launch.preparedAt + 1,
      });
    };
    await launch("old-run");
    await store.block(card.id, { reason: "Silent; retrying." }, null);
    await store.unblock(card.id);
    await store.move(card.id, "ready", undefined);
    await launch("new-run");

    const oldRun = toolsByName(
      createWorkboardTools({ store, context: { agentId: "alpha", runId: "old-run" } }),
    );
    await expect(
      executeTool(oldRun, "complete", { id: card.id, summary: "OLD-17" }),
    ).rejects.toThrow("superseded");
    expect(await store.get(card.id)).toMatchObject({
      status: "running",
      runId: "new-run",
      metadata: {
        attempts: [
          { runId: "old-run", status: "blocked" },
          { runId: "new-run", status: "running" },
        ],
      },
    });

    const newRun = toolsByName(
      createWorkboardTools({ store, context: { agentId: "alpha", runId: "new-run" } }),
    );
    const completed = await runTool(newRun, "complete", { id: card.id, summary: "NEW-62" });
    expect(completed.card).toMatchObject({
      status: "done",
      metadata: {
        automation: { summary: "NEW-62" },
        attempts: [
          { runId: "old-run", status: "blocked" },
          { runId: "new-run", status: "succeeded" },
        ],
      },
    });
  });
});

async function createDispatchedCard(store: ReturnType<typeof createWorkboardSqliteTestStore>) {
  const card = await store.create({ title: "Dispatched card", status: "ready" });
  const claim = await store.claim(card.id, { ownerId: "agent-a" });
  const prepared = await store.prepareExecutionLaunch(card.id, {
    requestedSessionKey: "subagent:workboard-terminal",
    now: claim.card.updatedAt + 1,
    scope: { ownerId: "agent-a", token: claim.token },
  });
  const sessionKey = "agent:main:subagent:workboard-terminal";
  await store.acceptExecutionLaunch(card.id, {
    expectedLaunch: prepared.launch,
    expectedSessionKey: prepared.launch.requestedSessionKey,
    expectedRunId: prepared.launch.provisionalRunId,
    sessionKey,
    runId: "terminal-run",
    execution: { ...prepared.card.execution!, sessionKey, runId: "terminal-run" },
    acceptedAt: prepared.launch.preparedAt + 1,
  });
  return { card, token: claim.token };
}

async function expectRunFinished(
  store: ReturnType<typeof createWorkboardSqliteTestStore>,
  id: string,
  status: "done" | "blocked",
) {
  const card = expectDefined(await store.get(id), "terminal card");
  expect(card).toMatchObject({ status, execution: { status } });
  expect(card.metadata?.claim).toBeUndefined();
  expect(card.metadata?.attempts).toEqual([
    expect.objectContaining({ status: status === "done" ? "succeeded" : "blocked" }),
  ]);
  expect(card.metadata?.failureCount ?? 0).toBe(status === "done" ? 0 : 1);
  expect(card.metadata?.notifications?.map((notification) => notification.kind)).toEqual([
    status === "done" ? "completed" : "failed",
  ]);
  const next = await store.create({ title: "Next card", status: "ready" });
  await expect(store.claim(next.id, { ownerId: "agent-a" })).resolves.toMatchObject({
    card: { status: "running" },
  });
}

describe("workboard terminal status writes", () => {
  it.each([
    ["move", "done"],
    ["move", "blocked"],
    ["update", "done"],
    ["block", "blocked"],
  ] as const)("settles the run when %s writes %s", async (action, status) => {
    const store = createWorkboardSqliteTestStore();
    const { card, token } = await createDispatchedCard(store);
    if (action === "move") {
      const moved = await runTool(toolSet(store, "agent-a"), "move", {
        id: card.id,
        status,
        token,
      });
      expect(moved.card).toMatchObject({ status });
    } else if (action === "update") {
      await store.update(card.id, { status });
    } else {
      await store.block(card.id, { ownerId: "agent-a", token, reason: "Workboard card blocked." });
      await store.move(card.id, "blocked", undefined);
      await store.update(card.id, { status: "blocked" });
    }
    await expectRunFinished(store, card.id, status);
  });

  it.each(["done", "blocked"] as const)(
    "only releases the claim when moving to %s after the run already ended",
    async (status) => {
      const store = createWorkboardSqliteTestStore();
      const { card } = await createDispatchedCard(store);
      const running = expectDefined(await store.get(card.id), "running card");
      const now = running.updatedAt + 1;
      await store.syncLifecycle(card.id, {
        targetStatus: "review",
        executionStatus: "done",
        sourceUpdatedAt: now,
        stale: undefined,
        now,
        association: {
          expectedSessionKey: running.sessionKey,
          expectedRunId: running.runId,
          sessionKey: running.sessionKey!,
          runId: running.runId,
        },
      });

      await store.move(card.id, status, undefined);

      const moved = expectDefined(await store.get(card.id), "moved card");
      expect(moved).toMatchObject({ status, execution: { status: "done" } });
      expect(moved.metadata?.claim).toBeUndefined();
      expect(moved.metadata?.attempts).toEqual([expect.objectContaining({ status: "succeeded" })]);
      expect(moved.metadata?.failureCount ?? 0).toBe(0);
      expect(moved.metadata?.notifications ?? []).toEqual([]);
      const next = await store.create({ title: "Next card", status: "ready" });
      await expect(store.claim(next.id, { ownerId: "agent-a" })).resolves.toMatchObject({
        card: { status: "running" },
      });
    },
  );
});
