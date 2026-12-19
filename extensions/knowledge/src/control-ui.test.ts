/* @vitest-environment jsdom */

import type * as UI from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import plugin from "./control-ui.js";
import type { MaintenanceStatus } from "./maintenance-contract.js";
import type { StoresSnapshot } from "./stores-contract.js";

const answers: Record<string, unknown> = {
  stores_snapshot: { defaultAgent: "main", agents: [], stores: [] },
  status: { agent: "main", vault: "vault-1", scope: "private", store: "ready", snapshot: "s1" },
  ontology: {
    view: "catalog",
    nextOffset: null,
    definitions: [{ name: "person", label: "Person", primitive: "entity", recordCount: 410 }],
  },
  recent: { items: [], upperSequence: 0, nextBefore: null },
  records_detail: { records: [], total: 0, offset: 0, nextOffset: null },
};

function mount(
  held: string[] = [],
  failing: string[] = [],
  props: Record<string, string> = {},
  fixture?: {
    actions: Record<string, unknown>;
    page?: { sessions: unknown[]; hasMore: boolean };
    roster?: unknown[];
    admin?: boolean;
    jobs?: { id: string; effectiveAgentId: string; declarationKey: string; enabled: boolean }[];
  },
) {
  const calls: string[] = [];
  const actionAnswers = { ...answers, ...fixture?.actions };
  const roster = vi.fn(() => fixture?.roster ?? []);
  const gates = new Map(held.map((name) => [name, Promise.withResolvers<void>()]));
  const request = vi.fn(
    async (
      method: string,
      params?: {
        actionId?: string;
        payload?: unknown;
        search?: string;
        agentId?: string;
        includeDisabled?: boolean;
      },
    ) => {
      const name = method === "cron.list" ? "scribes" : (params?.actionId ?? method);
      calls.push(name);
      await gates.get(name)?.promise;
      gates.delete(name);
      if (method !== "plugins.sessionAction") {
        if (method === "sessions.create") {
          return { key: "agent:main:dock:review" };
        }
        return method === "cron.list"
          ? {
              jobs: (fixture?.jobs ?? []).filter(
                (job) =>
                  (!params?.agentId || params.agentId === job.effectiveAgentId) &&
                  (job.enabled || params?.includeDisabled),
              ),
            }
          : method === "sessions.list" && !params?.search && fixture
            ? (fixture.page ?? { sessions: [], hasMore: false })
            : { sessions: [] };
      }
      return name in actionAnswers && !failing.includes(name)
        ? { ok: true, result: actionAnswers[name] }
        : { ok: false, error: `${name} failed` };
    },
  );
  const registerAction = vi.fn<UI.ControlUiHost["ui"]["registerAction"]>(() => () => {});
  const registerPage = vi.fn<(page: UI.ControlUiPage) => () => void>(() => () => {});
  const controller = new AbortController();
  const host = {
    pluginId: "knowledge",
    signal: controller.signal,
    connection: {
      connected: true,
      canRead: true,
      canWrite: fixture?.admin ?? false,
      canAdmin: fixture?.admin ?? false,
    },
    redact: (text: string) => text,
    request,
    onEvent: () => () => {},
    subscribe: () => () => {},
    sessions: {
      get rows() {
        return roster();
      },
    },
    agents: { rows: [{ id: "main", name: "Main" }], selectedId: "main", defaultId: "main" },
    navigation: { openPage: vi.fn() },
    ui: {
      registerPage,
      registerAction,
      registerNavigation: () => () => {},
      registerPanel: () => () => {},
    },
  } as unknown as UI.ControlUiHost;
  void plugin.activate(host);
  const view = registerPage.mock.calls[0]![0].mount(document.body, {
    host,
    props,
    signal: controller.signal,
    presented: true,
    mountDefault: () => () => {},
  });
  onTestFinished(() => {
    controller.abort();
    view?.dispose?.();
    document.body.replaceChildren();
  });
  const release = (name: string) => gates.get(name)?.resolve();
  return { calls, release, gates, request, roster, host, registerAction };
}

const mountView = (props: Record<string, string>, actions: Record<string, unknown> = {}) =>
  mount([], [], props, { actions });

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".knowledge-tab")].find((node) =>
    node.textContent!.startsWith(name),
  )!;
const shows = (text: string) =>
  vi.waitFor(() => expect($(".knowledge-content")!.textContent).toContain(text));

it("schedules only weekly consolidation for a new writable store without running it at setup", async () => {
  const { request, calls } = mount(
    [],
    [],
    {},
    {
      admin: true,
      actions: {
        stores_snapshot: {
          defaultAgent: "main",
          agents: [{ id: "main", name: "Main", supported: true, binding: "agent:main" }],
          stores: [
            {
              binding: "agent:main",
              kind: "isolated",
              owner: "main",
              members: ["main"],
              state: "unprovisioned",
            },
          ],
        },
        status: { agent: "main", writesEnabled: true, store: "unprovisioned", vault: "" },
        scribe_preflight: { missing: [] },
      },
    },
  );
  await vi.waitFor(() => expect(calls).toContain("cron.add"));
  expect(request).toHaveBeenCalledWith(
    "cron.add",
    expect.objectContaining({
      agentId: "main",
      sessionKey: "agent:main:dock:review",
      sessionTarget: "current",
      enabled: true,
      declarationKey: "knowledge:scribe:claim-consolidation",
      schedule: expect.objectContaining({ expr: "45 3 * * 0" }),
      payload: expect.objectContaining({ message: expect.stringContaining("review 6 pages") }),
    }),
  );
  expect(calls.filter((name) => name.startsWith("cron."))).toEqual(["cron.add"]);
});

it.each([
  { owner: "main", enabled: false },
  { owner: "research", enabled: true },
])(
  "keeps the shared store's consolidation under $owner on reconnect",
  async ({ owner, enabled }) => {
    const members = ["main", "research"];
    const { calls } = mount(
      [],
      [],
      {},
      {
        admin: true,
        actions: {
          stores_snapshot: {
            defaultAgent: "main",
            agents: members.map((id) => ({ id, binding: "named:team", name: id, supported: true })),
            stores: [
              { binding: "named:team", kind: "named", label: "Team", members, state: "ready" },
            ],
          },
          status: { agent: "main", writesEnabled: true, store: "ready", vault: "vault-1" },
          scribe_preflight: { missing: [] },
        },
        jobs: [
          {
            id: "review",
            effectiveAgentId: owner,
            declarationKey: "knowledge:scribe:claim-consolidation",
            enabled,
          },
        ],
      },
    );
    await shows("No recent activity");
    expect(calls.filter((name) => name.startsWith("cron."))).toEqual([]);
    expect(calls).not.toContain("sessions.create");
  },
);

function memoryImportFixture(
  names: { name?: string; identityName?: string; snapshotName?: string } = {},
  resume = false,
) {
  const { name, identityName, snapshotName } = names;
  const { host, registerAction } = mountView({});
  const action = registerAction.mock.calls.find(([entry]) => entry.id === "import-memory")![0];
  const sessions = new Map<string, { key: string; sessionId: string }>();
  const creationReceipts = new Map<string, { key: string; expiresAt: number }>();
  const intent = {
    id: "switch-attempt",
    agents: ["ember", "birch"],
    sessions: {} as Record<string, string>,
  };
  let nextSession = 0;
  const creates: Record<string, unknown>[] = [];
  const sends: Record<string, unknown>[] = [];
  const inputs: Record<string, unknown>[] = [];
  const state = {
    now: 0,
    creationReceiptMisses: 0,
    liveWait: Promise.withResolvers<unknown>(),
    recovery: undefined as "live" | "failed" | "done" | undefined,
    recoveryAgent: "birch",
    replayStatus: undefined as "ok" | "in_flight" | undefined,
    replayCompletion: "success" as "success" | "failure" | "timeout" | "cancellation" | undefined,
    replayError: false,
    recoveryWaits: 0,
    failureReplays: 0,
    preflights: 0,
    queued: resume,
    disconnected: !resume,
    stopped: false,
    terminalLost: false,
    birchReport: "needs attention" as string | undefined,
    historyState: "done" as "done" | "running" | "unknown" | "replaced",
    historyPages: undefined as
      | { sessionId?: string; messages?: unknown[]; olderCursor?: string }[]
      | undefined,
    historyRequests: [] as { sessionKey: unknown; agentId: unknown; cursor: unknown }[],
    historyLastRunId: undefined as string | undefined,
    reportReads: 0,
    historyFailure: undefined as "initial" | "older" | undefined,
    olderHistoryFailures: 0,
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    if (method === "memory.knowledgeImport.state") {
      if (params.operation === "session") {
        const agentId = String(params.agentId);
        if (!Object.hasOwn(intent.sessions, agentId)) {
          intent.sessions = { ...intent.sessions, [agentId]: String(params.sessionId) };
        }
      }
      return { intent };
    }
    if (method === "plugins.sessionAction") {
      if (params.actionId === "scribe_preflight") {
        state.preflights += 1;
      }
      return {
        ok: true,
        result:
          params.actionId === "stores_snapshot"
            ? {
                agents: intent.agents.map((id) => ({
                  id,
                  name: id === "birch" ? snapshotName : id,
                  binding: `agent:${id}`,
                })),
              }
            : { missing: [] },
      };
    }
    if (method === "sessions.create") {
      creates.push(params);
      const receipt = creationReceipts.get(String(params.idempotencyKey));
      if (receipt && receipt.expiresAt > state.now) {
        return sessions.get(receipt.key);
      }
      state.creationReceiptMisses += 1;
      const key =
        typeof params.key === "string"
          ? params.key
          : `agent:${String(params.agentId)}:dashboard:generated-${sessions.size}`;
      if (!sessions.has(key)) {
        sessions.set(key, { key, sessionId: `session-${nextSession++}` });
      }
      creationReceipts.set(String(params.idempotencyKey), {
        key,
        expiresAt: state.now + 5 * 60_000,
      });
      return sessions.get(key);
    }
    if (method === "chat.history") {
      if (!params.inputRunIds) {
        state.reportReads += 1;
      }
      const session = sessions.get(String(params.sessionKey));
      const runId = inputs.find(
        (input) =>
          input.sessionKey === params.sessionKey && input.expectedSessionId === session?.sessionId,
      )?.idempotencyKey;
      const recovering = state.recovery && params.agentId === state.recoveryAgent;
      if (recovering && !params.inputRunIds) {
        state.historyRequests.push({
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          cursor: params.cursor,
        });
      }
      if (
        recovering &&
        !params.inputRunIds &&
        (state.historyFailure === "initial" || (state.historyFailure === "older" && params.cursor))
      ) {
        if (params.cursor) {
          state.olderHistoryFailures += 1;
        }
        throw new Error("Report history unavailable");
      }
      if (recovering && !params.inputRunIds && state.historyPages) {
        const previous = params.cursor
          ? state.historyPages.findIndex((page) => page.olderCursor === params.cursor)
          : -1;
        if (params.cursor && previous === -1) {
          throw new Error("Unknown history page cursor");
        }
        const page = state.historyPages[previous + 1];
        if (!page) {
          throw new Error("Read past the exact report");
        }
        return {
          sessionInfo: {
            ...session,
            lastRunId: state.historyLastRunId ?? runId,
            status: "done",
            hasActiveRun: false,
            activeRunIds: [],
          },
          ...page,
        };
      }
      const active = recovering && state.historyState === "running";
      const activeRunId = state.historyLastRunId ?? runId;
      const sessionId =
        recovering && !params.inputRunIds && state.historyState === "unknown"
          ? undefined
          : recovering && !params.inputRunIds && state.historyState === "replaced"
            ? "replacement-session"
            : session?.sessionId;
      const report = params.agentId === "ember" ? "done" : state.birchReport;
      return {
        sessionId,
        inputReceipts: runId
          ? [{ runId, cancelled: state.stopped && params.agentId === "birch" }]
          : [],
        ...(recovering && state.historyState === "unknown"
          ? {}
          : {
              sessionInfo: {
                ...sessions.get(String(params.sessionKey)),
                sessionId,
                lastRunId: active ? undefined : (state.historyLastRunId ?? runId),
                status: active ? "running" : "done",
                hasActiveRun: Boolean(active),
                activeRunIds: active ? [activeRunId] : [],
              },
            }),
        ...(active ? { inFlightRun: { runId: activeRunId } } : {}),
        ...(recovering && state.historyFailure === "older" ? { olderCursor: "older-report" } : {}),
        messages: runId
          ? [
              ...(report && !(recovering && state.historyFailure === "older")
                ? [
                    {
                      role: "assistant",
                      __openclaw: { runId },
                      content: [
                        { type: "text", text: `Scribe status: ${report} — Files checked.` },
                      ],
                    },
                  ]
                : []),
              {
                role: "assistant",
                __openclaw: { runId: "unrelated-run" },
                content: [{ type: "text", text: "Scribe status: done — Unrelated work." }],
              },
            ]
          : [],
      };
    }
    if (method === "chat.send") {
      sends.push(params);
      const accepted = inputs.find(
        (input) =>
          input.idempotencyKey === params.idempotencyKey &&
          input.expectedSessionId === params.expectedSessionId,
      );
      if (accepted) {
        expect(params).toEqual(accepted);
        if (state.recovery === "failed" && params.agentId === state.recoveryAgent) {
          state.failureReplays += 1;
          throw Object.assign(new Error("This message failed."), {
            gatewayCode: "UNAVAILABLE",
            details: { reason: "chat-input-failed" },
          });
        }
        if (state.replayError) {
          throw Object.assign(new Error("Cached native outcome."), {
            gatewayCode: "UNAVAILABLE",
            details: { inputCompletion: state.replayCompletion },
          });
        }
        return {
          runId: params.idempotencyKey,
          status: state.replayStatus ?? (state.recovery === "live" ? "in_flight" : "ok"),
          ...(state.replayCompletion ? { inputCompletion: state.replayCompletion } : {}),
        };
      }
      inputs.push(params);
      return { runId: params.idempotencyKey };
    }
    if (method === "agent.wait") {
      if (state.queued) {
        state.queued = false;
        return { status: "pending" };
      }
      if (!state.disconnected) {
        state.disconnected = true;
        throw new Error("Connection closed");
      }
      if (state.terminalLost) {
        return { status: "ok" };
      }
      if (state.recovery && String(params.runId).includes(`agent:${state.recoveryAgent}:`)) {
        state.recoveryWaits += 1;
        if (state.recoveryWaits === 1) {
          return { status: "timeout" };
        }
        if (state.recovery === "failed") {
          throw new Error("Accepted failed import waited again without native reconciliation.");
        }
        if (state.recovery === "done") {
          throw new Error("Completed import waited again instead of reading its exact-run report.");
        }
        return state.liveWait.promise;
      }
      const report = String(params.runId).includes("agent:ember:") ? "done" : state.birchReport;
      return { status: "ok", terminalReply: { text: `Scribe status: ${report} — Files checked.` } };
    }
    throw new Error(method);
  };
  const target = Object.assign(Object.create(host), {
    request,
    connection: { ...host.connection, canWrite: true },
    agents: {
      ...host.agents,
      rows: name === undefined ? [] : [{ id: "birch", name, identity: { name: identityName } }],
    },
  });
  const invoke = () =>
    action.run({ agentId: "ember", sessionKey: "main", host: target, signal: host.signal });
  return { invoke, state, intent, sessions, creates, sends, inputs };
}

it.each([
  { name: "Birch Grove", identityName: "birch", snapshotName: "birch", label: "Birch Grove" },
  { name: " ", identityName: undefined, snapshotName: "birch", label: "An agent" },
  { name: undefined, identityName: undefined, snapshotName: "Birch Grove", label: "Birch Grove" },
])("resumes accepted imports and describes partial failures ($name)", async (scenario) => {
  const { label } = scenario;
  const resume = scenario.name === "Birch Grove";
  const { invoke, state, intent, sessions, creates, sends, inputs } = memoryImportFixture(
    scenario,
    resume,
  );
  if (resume) {
    await expect(invoke()).rejects.toThrow("Connection closed");
    state.now += 5 * 60_000 + 1;
  }
  await expect(invoke()).rejects.toThrow(`${label} couldn’t finish copying memories`);
  expect(sessions.size).toBe(2);
  expect(inputs).toMatchObject(
    ["ember", "birch"].map((agentId, index) => ({
      agentId,
      sessionKey: `agent:${agentId}:dashboard:knowledge-memory-switch-switch-attempt`,
      expectedSessionId: `session-${index}`,
      toolBindings: {
        knowledge_scribe: { kind: "memory", sources: ["memory-md", "lancedb", "daily-notes"] },
      },
    })),
  );
  if (resume) {
    state.now += 5 * 60_000 + 1;
    state.stopped = true;
    const sentBeforeStop = sends.length;
    await expect(invoke()).rejects.toThrow(`${label} couldn’t finish copying memories`);
    expect(sends).toHaveLength(sentBeforeStop);
    expect(inputs).toHaveLength(2);
    state.stopped = false;
    state.terminalLost = true;
    await expect(invoke()).rejects.toThrow(`${label} couldn’t finish copying memories`);
    state.terminalLost = false;
    state.recovery = "live";
    let settled = false;
    const pending = Promise.resolve(invoke())
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(state.recoveryWaits).toBe(2));
    expect(settled).toBe(false);
    expect(inputs).toHaveLength(2);
    state.liveWait.resolve({
      status: "ok",
      terminalReply: { text: "Scribe status: needs attention — Files checked." },
    });
    expect(await pending).toMatchObject({
      name: "MemoryImportError",
      message: expect.stringContaining(`${label} couldn’t finish copying memories`),
    });
    state.recovery = "failed";
    state.recoveryWaits = 0;
    await expect(invoke()).rejects.toMatchObject({
      name: "MemoryImportError",
      message: expect.stringContaining(`${label} couldn’t finish copying memories`),
    });
    expect(state.failureReplays).toBe(1);
    expect(state.recoveryWaits).toBe(1);
  }
  expect(sessions.size).toBe(2);
  expect(inputs).toHaveLength(2);
  expect(state.preflights).toBe(2);
  expect(creates.every((create) => create.surface === "plugin-dock")).toBe(true);
  expect(creates.every((create) => create.model === undefined)).toBe(true);
  expect(sends).toHaveLength(resume ? 4 : 2);
  expect(sends.every((send) => send.model === undefined)).toBe(true);
  expect(sends.every((send) => send.requireIdle === undefined)).toBe(true);
  expect(sends.every((send) => send.retryAbortedAttempt === undefined)).toBe(true);
  if (resume) {
    const original = inputs[0]!;
    state.recovery = undefined;
    state.now += 5 * 60_000 + 1;
    sessions.delete(String(original.sessionKey));
    const attempts = sends.length;
    await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
    expect(sessions.has(String(original.sessionKey))).toBe(false);
    expect(inputs).toHaveLength(2);
    expect(sends).toHaveLength(attempts);
    expect(intent.sessions.ember).toBe(original.expectedSessionId);
  }
  expect(state.creationReceiptMisses).toBe(2);
});

it("recovers completed exact-run imports while unrelated later work is active", async () => {
  const { invoke, state, sessions, inputs, sends } = memoryImportFixture({}, true);
  state.queued = false;
  state.birchReport = "done";
  await expect(invoke()).rejects.toThrow("Connection closed");
  expect(inputs).toHaveLength(1);
  state.recovery = "done";
  state.recoveryAgent = "ember";
  state.historyLastRunId = "unrelated-run";
  state.historyState = "running";
  await expect(invoke()).resolves.toBeUndefined();
  expect(state.recoveryWaits).toBe(1);
  expect(inputs).toHaveLength(2);
  expect(sessions.size).toBe(2);
  expect(sends).toHaveLength(3);
  expect(state.preflights).toBe(2);

  state.recoveryAgent = "birch";
  state.historyState = "done";
  for (const report of ["needs attention", undefined]) {
    state.recoveryWaits = 0;
    state.birchReport = report;
    await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
    expect(state.recoveryWaits).toBe(1);
  }
  state.birchReport = "done";
  for (const failure of ["initial", "older"] as const) {
    state.historyFailure = failure;
    state.recoveryWaits = 0;
    await expect(invoke()).rejects.not.toMatchObject({ name: "MemoryImportError" });
    expect(state.recoveryWaits).toBe(1);
  }
  state.terminalLost = true;
  state.recoveryWaits = 0;
  const olderHistoryFailures = state.olderHistoryFailures;
  await expect(invoke()).rejects.not.toMatchObject({ name: "MemoryImportError" });
  expect(state.olderHistoryFailures).toBe(olderHistoryFailures + 1);
  expect(state.recoveryWaits).toBe(0);
  state.historyFailure = undefined;
  for (const report of ["needs attention", undefined]) {
    state.birchReport = report;
    await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
  }
  state.birchReport = "done";
  state.terminalLost = false;
  state.recovery = "live";
  state.replayStatus = "ok";
  for (const historyState of ["replaced", "unknown"] as const) {
    state.historyState = historyState;
    state.recoveryWaits = 0;
    state.liveWait = Promise.withResolvers<unknown>();
    let settled = false;
    const pending = Promise.resolve(invoke())
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await vi.waitFor(() => expect(state.recoveryWaits).toBe(2));
      expect(settled).toBe(false);
    } finally {
      state.liveWait.resolve({ status: "ok", terminalReply: { text: "Scribe status: done" } });
      await pending;
    }
    expect(await pending).toBeUndefined();
  }
  expect(inputs).toHaveLength(2);
  expect(sessions.size).toBe(2);
  expect(state.preflights).toBe(2);
  expect(sends).toHaveLength(9);
  expect(sends.every((send) => send.model === undefined)).toBe(true);
  expect(sends.every((send) => send.requireIdle === undefined)).toBe(true);
  expect(sends.every((send) => send.retryAbortedAttempt === undefined)).toBe(true);
});

it("recovers an exact original report beyond the display history budget", async () => {
  const { invoke, state, inputs, sends, sessions } = memoryImportFixture({}, true);
  state.queued = false;
  state.birchReport = "done";
  await expect(invoke()).rejects.toThrow("Connection closed");
  const original = inputs[0]!;
  const sessionId = String(original.expectedSessionId);
  const cursor = (messageId: string) =>
    `history-page:${Buffer.from(
      JSON.stringify({ sessionId, source: "transcript", messageId, direction: "older" }),
    ).toString("base64url")}`;
  const report = (runId: unknown, status = "done") => ({
    role: "assistant",
    __openclaw: { runId },
    content: [{ type: "text", text: `Scribe status: ${status} — Files checked.` }],
  });
  const pages = [
    { sessionId, olderCursor: cursor("newest"), messages: [report("unrelated-newest")] },
    { sessionId, olderCursor: cursor("middle"), messages: [report("unrelated-middle")] },
    {
      sessionId,
      olderCursor: cursor("original"),
      messages: [report(original.idempotencyKey)],
    },
  ];
  state.recovery = "done";
  state.recoveryAgent = "ember";
  state.historyPages = pages;
  await expect(invoke()).resolves.toBeUndefined();
  expect(state.recoveryWaits).toBe(1);
  expect(state.historyRequests).toEqual(
    [undefined, cursor("newest"), cursor("middle")].map((value) => ({
      sessionKey: original.sessionKey,
      agentId: "ember",
      cursor: value,
    })),
  );
  expect(inputs).toHaveLength(2);
  expect(sends).toHaveLength(3);
  expect(sessions.size).toBe(2);
  expect(state.preflights).toBe(2);

  for (const messages of [
    [report("unrelated-oldest")],
    [report(original.idempotencyKey, "needs attention")],
  ]) {
    state.recoveryWaits = 0;
    state.historyRequests = [];
    state.historyPages = [...pages.slice(0, 2), { sessionId, messages }];
    await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
    expect(state.historyRequests).toHaveLength(3);
  }
  for (const page of [
    { sessionId, olderCursor: cursor("middle") },
    { sessionId: "replacement-session", messages: [report(original.idempotencyKey)] },
  ]) {
    state.recoveryWaits = 0;
    state.historyRequests = [];
    state.historyPages = [pages[0]!, page];
    await expect(invoke()).rejects.not.toMatchObject({ name: "MemoryImportError" });
    expect(state.historyRequests).toHaveLength(2);
  }
  expect(inputs).toHaveLength(2);
  expect(state.preflights).toBe(2);
});

it("requires an observed original completion before settling a replayed memory import", async () => {
  const { invoke, state, inputs } = memoryImportFixture({}, true);
  state.queued = false;
  state.birchReport = "done";
  await expect(invoke()).rejects.toThrow("Connection closed");
  state.recovery = "live";
  state.recoveryAgent = "ember";
  state.replayStatus = "ok";
  state.replayCompletion = undefined;
  let settled = false;
  const pending = Promise.resolve(invoke()).finally(() => {
    settled = true;
  });
  try {
    await vi.waitFor(() => expect(settled || state.recoveryWaits === 2).toBe(true));
    expect(settled).toBe(false);
    expect(state.reportReads).toBe(0);
    expect(inputs).toHaveLength(1);
  } finally {
    state.liveWait.resolve({ status: "ok", terminalReply: { text: "Scribe status: done" } });
    await pending;
  }
  for (const outcome of ["failure", "timeout", "cancellation"] as const) {
    state.replayCompletion = outcome;
    state.recoveryWaits = 0;
    await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
    expect(state.recoveryWaits).toBe(1);
    expect(state.reportReads).toBe(0);
  }
  state.replayError = true;
  state.replayCompletion = "timeout";
  state.recoveryWaits = 0;
  await expect(invoke()).rejects.toMatchObject({ name: "MemoryImportError" });
  expect(state.reportReads).toBe(0);
  expect(inputs).toHaveLength(2);
});

it("records own import-session references for a prototype-named agent", async () => {
  const { invoke, state, intent, creates, inputs } = memoryImportFixture({});
  intent.agents = ["constructor"];
  state.birchReport = "done";
  await expect(invoke()).resolves.toBeUndefined();
  expect(creates).toHaveLength(1);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]?.agentId).toBe("constructor");
  expect(inputs[0]?.expectedSessionId).toBe("session-0");
  expect(Object.hasOwn(intent.sessions, "constructor")).toBe(true);
  expect(intent.sessions["constructor"]).toBe("session-0");
});

it("settles only an explicitly cleared memory import intent without import effects", async () => {
  const { host, registerAction } = mountView({});
  const action = registerAction.mock.calls.find(([entry]) => entry.id === "import-memory")![0];
  let answer: unknown = { intent: null };
  const request = vi.fn(async (method: string) => {
    if (method !== "memory.knowledgeImport.state") {
      throw new Error(`Unexpected import request: ${method}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  const target = Object.assign(Object.create(host), {
    request,
    connection: { ...host.connection, canWrite: true },
  });
  const invoke = () =>
    action.run({ agentId: "ember", sessionKey: "main", host: target, signal: host.signal });
  await expect(invoke()).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledExactlyOnceWith("memory.knowledgeImport.state", {
    operation: "read",
  });
  for (answer of [
    undefined,
    {},
    { intent: undefined },
    { intent: false },
    { intent: { id: "switch-attempt", agents: ["ember"], rollback: "Import failed." } },
    new Error("Intent read failed"),
  ]) {
    request.mockClear();
    await expect(invoke()).rejects.toThrow();
    expect(request).toHaveBeenCalledExactlyOnceWith("memory.knowledgeImport.state", {
      operation: "read",
    });
  }
});

it("reports unsuccessful links as counts on a completed maintenance result", async () => {
  const finishedAt = "2026-12-04T03:30:00Z";
  const status: MaintenanceStatus = {
    enabled: true,
    writesEnabled: true,
    schedule: "30 3 * * *",
    timezone: "UTC",
    nextRunAt: "2026-12-05T03:30:00Z",
    running: false,
    jobs: ["relink"],
    lastRun: {
      trigger: "scheduled",
      slot: finishedAt,
      startedAt: finishedAt,
      finishedAt,
      linked: 0,
      vaults: [1, 3].map((failed) => ({
        binding: "named:garden-" + failed,
        label: "Garden " + failed,
        outcome: "ok" as const,
        partitions: 1,
        scanned: failed,
        linked: 0,
        ambiguous: 0,
        noSubject: 0,
        failed,
      })),
    },
  };
  const { request } = mountView(
    { view: "settings", section: "maintenance" },
    { maintenance_status: status },
  );
  await vi.waitFor(() => {
    const rows = [...document.querySelectorAll(".knowledge-findings p")].map(
      (row) => row.textContent,
    );
    expect(rows).toEqual([
      "Garden 1 · Done · 0 linked · 0 ambiguous · 0 no page named · 1 couldn’t be linked. Maintenance checks again on the next run. · 1 checked in 1 partition",
      "Garden 3 · Done · 0 linked · 0 ambiguous · 0 no page named · 3 couldn’t be linked. Maintenance checks again on the next run. · 3 checked in 1 partition",
    ]);
  });
  expect(
    request.mock.calls.find(([, params]) => params?.actionId === "maintenance_status")?.[1]
      ?.payload,
  ).toEqual({});
});

it("explains the available actions when a shared store name is already taken", async () => {
  const revision = "a".repeat(64);
  const snapshot: StoresSnapshot = {
    revision,
    grants: { revision, entries: [] },
    defaultAgent: "main",
    canChange: true,
    issues: [],
    agents: [
      { id: "main", name: "Main", supported: true, binding: "agent:main" },
      { id: "sprout", name: "Sprout", supported: true, binding: "named:orchard" },
    ],
    stores: [
      {
        binding: "agent:main",
        kind: "isolated",
        owner: "main",
        label: "Main",
        members: ["main"],
        retained: false,
        state: "ready",
        records: 1,
      },
      {
        binding: "named:orchard",
        kind: "named",
        key: "orchard",
        label: "Orchard Notes",
        members: ["sprout"],
        retained: false,
        state: "recovery-required",
        records: null,
      },
    ],
  };
  const { calls } = mountView({ view: "settings" }, { stores_snapshot: snapshot });
  await vi.waitFor(() =>
    expect($(".knowledge-menu-item")?.textContent).toContain("Share this store…"),
  );
  const item = $(".knowledge-menu-item")!;
  Object.assign(item.parentElement!, { hidePopover: () => {} });
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    });
  }
  item.click();
  const dialog = document.querySelector<HTMLDialogElement>(".knowledge-store-dialog")!;
  const name = dialog.querySelector<HTMLInputElement>(".knowledge-field input")!;
  const submit = dialog.querySelector<HTMLButtonElement>(".knowledge-primary")!;
  dialog.querySelector<HTMLInputElement>("#share-sprout")!.click();
  const fill = (value: string) => {
    name.value = value;
    name.dispatchEvent(new Event("input", { bubbles: true }));
  };
  fill("  oRCHARD nOTES  ");
  expect(dialog.querySelector(".knowledge-field small")?.textContent).toBe(
    "A store with this name already exists. Enter a different name, or close this dialog and check “Use shared store…”.",
  );
  expect(submit.disabled).toBe(true);
  fill("Seed Ledger");
  expect(dialog.querySelector(".knowledge-field .knowledge-error")).toBeNull();
  expect(submit.disabled).toBe(false);
  expect(calls).not.toContain("stores_change");
});

it.each([true, false])(
  "uses exact roster names only with a partial grant list (%s)",
  async (hasMore) => {
    const key = (name: string) => `agent:main:discord:channel:${name}`;
    const cold = key("100"),
      prefix = key("200"),
      missing = key("300"),
      current = key("400"),
      candidate = key("500");
    const grantKeys = [
      cold,
      prefix,
      missing,
      current,
      ...Array.from({ length: 496 }, (_, i) => key(`grant-${i}`)),
    ];
    const listed = {
      sessions: [
        { key: current, chatType: "channel", displayName: "Current channel name" },
        { key: prefix + ":thread:1", chatType: "channel", label: "Different thread" },
        { key: candidate, chatType: "channel", label: "New grant candidate" },
        { key: "agent:main:dashboard:unrelated", chatType: "direct" },
        ...Array.from({ length: 496 }, (_, i) => ({ key: key(`grant-${i}`), chatType: "channel" })),
      ],
      hasMore,
    };
    const { request, roster, calls } = mount(
      [],
      [],
      { view: "settings" },
      {
        actions: {
          stores_snapshot: {
            defaultAgent: "main",
            agents: [],
            stores: [],
            canChange: true,
            issues: [],
            grants: {
              revision: "a".repeat(64),
              entries: grantKeys.map((sessionKey) => ({
                sessionKey,
                agent: "main",
                access: "read",
              })),
            },
          },
          stores_grant: { outcome: "conflict", message: "Access changed" },
        },
        page: listed,
        roster: [
          { key: cold, chatType: "channel", displayName: "Operations room" },
          { key: current, chatType: "channel", label: "Old channel name" },
          {
            key: missing.replace("agent:main:", "agent:other:"),
            chatType: "channel",
            label: "Other agent",
          },
          { key: missing, chatType: "channel", derivedTitle: "Not a channel name" },
          { key: key("600"), chatType: "channel", label: "Not a picker candidate" },
        ],
      },
    );
    await shows("Session access");
    const panel = $(".knowledge-grants")!;
    const rows = [...panel.querySelectorAll("[role=listitem]")];
    expect(rows).toHaveLength(500);
    expect(rows.slice(0, 4).map((row) => row.querySelector("strong")?.textContent)).toEqual([
      hasMore ? "Operations room" : cold,
      prefix,
      missing,
      "Current channel name",
    ]);
    expect(rows[1]?.textContent).not.toContain("No known session");
    expect(rows[2]?.textContent?.includes("No known session")).toBe(!hasMore);
    expect(panel.textContent).not.toContain("Other agent");
    expect(rows[0]?.querySelector("small")?.textContent).toBe(hasMore ? cold : undefined);
    const picker = panel.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;
    expect([...picker.options].map(({ value }) => value)).toEqual(["", candidate]);
    expect(roster).toHaveBeenCalledTimes(hasMore ? 1 : 0);
    expect(
      request.mock.calls.filter(
        ([method, params]) =>
          method.startsWith("sessions.") &&
          !(method === "sessions.list" && params?.search?.startsWith("Scribe · ")),
      ),
    ).toEqual([["sessions.list", { agentId: "main", archived: "all", limit: 500 }]]);
    rows[0]?.querySelector("button")?.click();
    await vi.waitFor(() => expect(calls).toContain("stores_grant"));
    expect(
      request.mock.calls.find(([, params]) => params?.actionId === "stores_grant")?.[1]?.payload,
    ).toMatchObject({ sessionKey: cold, access: "none" });
  },
);

it("checks status beside store facts and shows both tab counts at once", async () => {
  const { calls, release, request } = mount(["stores_snapshot", "status", "scribes"]);
  await vi.waitFor(() => expect(calls.toSorted()).toEqual(["status", "stores_snapshot"]));
  expect(
    request.mock.calls.find(([, params]) => params?.actionId === "stores_snapshot")?.[1]?.payload,
  ).toEqual({ includeRecordCounts: false });
  expect($(".knowledge-status")!.hidden).toBe(true);
  expect($(".knowledge-copy-pending")).not.toBeNull();
  release("stores_snapshot");
  release("status");
  await shows("No recent activity");
  expect(calls.filter((call) => call === "status")).toHaveLength(1);
  expect($(".knowledge-copy-pending")).toBeNull();
  expect(tab("Browse").querySelector(".knowledge-tab-count-pending")).not.toBeNull();
  release("scribes");
  await vi.waitFor(() => expect(tab("Browse").textContent).toBe("Browse410"));
  expect($(".knowledge-tab-count-pending")).toBeNull();
});

it.each([
  ["filter", "Project Orion"],
  ["type", "company"],
  ["origin", "agent_inference"],
])("distinguishes an empty filtered result from an empty store: %s", async (field, value) => {
  mount([], [], {
    view: "browse",
    [field]: value,
    ...(field === "origin" ? { kind: "claim" } : {}),
  });
  await shows("No matching records");
  expect($(".knowledge-content")!.textContent).toContain(
    "Try a different search or clear the filters.",
  );
  expect($(".knowledge-content")!.textContent).not.toContain("Tell your agent in chat");
});

it("ignores an inactive claim-origin filter when browsing pages", async () => {
  mount([], [], { view: "browse", origin: "agent_inference" });
  await shows("Nothing here yet");
});

it("shows a tab's last view again while it refreshes on return", async () => {
  const { gates } = mount();
  await shows("No recent activity");
  tab("Browse").click();
  await shows("Nothing here yet");
  gates.set("recent", Promise.withResolvers<void>());
  tab("Recent").click();
  expect($(".knowledge-content")!.textContent).toContain("No recent activity");
  expect($(".knowledge-view-data")!.inert).toBe(true);
  gates.get("recent")!.resolve();
  await vi.waitFor(() => expect($(".knowledge-view-data")!.inert).toBe(false));
});

it("explains unavailable store vocabulary and points to Review issues", async () => {
  mountView(
    { view: "settings", section: "vocab" },
    {
      ontology: { view: "definitions", available: false, definitions: [], nextOffset: null },
    },
  );
  await shows("Review issues");
  expect([
    $(".knowledge-ontology h2")?.textContent,
    $(".knowledge-ontology > p")?.textContent,
  ]).toEqual([
    "Couldn’t load this store’s vocabulary",
    "You can still read your records, but OpenClaw can’t check their types. Select Review issues for details.",
  ]);
});

it("keeps a failed page total out of the view's outcome", async () => {
  mount([], ["ontology"]);
  await shows("No recent activity");
  await vi.waitFor(() => expect($(".knowledge-tab-count-pending")).toBeNull());
  expect($(".knowledge-status")!.hidden).toBe(true);
  expect($(".knowledge-error")).toBeNull();
});

it("gives Browse its page types before the Scribes count arrives", async () => {
  mount(["scribes"]);
  await shows("No recent activity");
  tab("Browse").click();
  await shows("Nothing here yet");
  expect($('[data-facet="person"]')).not.toBeNull();
});

it("lets Browse follow every returned page beyond offset 500", async () => {
  const { request } = mount();
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (method !== "plugins.sessionAction" || params?.actionId !== "records_detail") {
      return original(method, params);
    }
    const { offset = 0 } = params.payload as { offset?: number };
    const count = Math.min(50, 551 - offset);
    return {
      ok: true,
      result: {
        records: Array.from({ length: count }, (_, index) => ({
          id: `project_${offset + index}`,
          lifecycle: "active",
          title: `Fictional project ${offset + index}`,
          kind: "page",
          type: "project",
        })),
        total: 551,
        offset,
        nextOffset: offset + count < 551 ? offset + count : null,
      },
    };
  });
  await shows("No recent activity");
  tab("Browse").click();
  const next = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".knowledge-pagination button")].find(
      (button) => button.textContent === "Next",
    )!;
  for (let offset = 0; offset <= 550; offset += 50) {
    await shows(`${offset + 1}–${Math.min(offset + 50, 551)} of 551`);
    expect(next().disabled).toBe(offset === 550);
    if (offset < 550) {
      next().click();
    }
  }
  expect($(".knowledge-content")!.textContent).toContain("Fictional project 550");
  expect($(".knowledge-pagination")!.textContent).toContain("complete list");
  expect($(".knowledge-content")!.textContent).not.toContain("cannot page beyond");
});

it("explains the ranked search display limit when another page exists", async () => {
  mountView(
    { view: "search", q: "lunar garden", offset: "500" },
    {
      grep: {
        hits: Array.from({ length: 20 }, (_, index) => ({
          record: {
            id: `garden-${501 + index}`,
            title: `Lunar garden note ${501 + index}`,
            kind: "page",
            type: "project",
            lifecycle: "active",
          },
          citation: { revision: 1, path: "project/garden.md" },
          snippet: { text: "Synthetic garden note" },
        })),
        index: { state: "ready", snapshot: "s1" },
        coverage: { complete: true },
        total: 521,
        nextOffset: 520,
      },
    },
  );
  await shows("521 matches");
  expect($(".knowledge-content .knowledge-notice")?.textContent).toBe(
    "OpenClaw shows up to 520 results per search. Narrow your search to focus the results.",
  );
});

it("names the current-store action when a link names a different store", async () => {
  mount([], [], { agent: "main", vault: "other-vault", record: "synthetic_reference" });
  await shows("This link belongs to a different knowledge store");
  expect($(".knowledge-content .knowledge-empty p")?.textContent).toBe(
    "Nothing from the linked store was opened. Select Open current store to go to this agent’s store.",
  );
});

it.each(["claim", "page"] as const)("labels unverified sources on a %s", async (kind) => {
  const evidence = {
    path: "artifacts/notes.txt",
    sha256: "a".repeat(64),
    start_line: 40,
    end_line: 40,
    verified: false,
    excerpt: "",
    excerptTruncated: false,
  };
  mountView(
    { record: "synthetic_citation" },
    {
      record_detail: {
        view: "content",
        record: {
          id: "synthetic_citation",
          kind,
          type: kind === "page" ? "meeting" : "decision",
          title: "Fictional garden notes",
          path: "fictional-garden.md",
          hash: "b".repeat(64),
          revision: 1,
          lifecycle: "active",
          valid: false,
          body: "The garden team will start with one seed tray.",
        },
        content: { offset: 0, totalChars: 45, nextOffset: null },
        evidence: [evidence],
        evidenceTotal: 1,
        evidenceSourceTotal: 1,
        sourceFiles: kind === "page" ? [{ evidence, citations: 0 }] : [],
      },
    },
  );
  await shows("Fictional garden notes");
  const badge = kind === "claim" ? ".knowledge-claim-meta" : ".knowledge-source-file";
  const citation = $(".knowledge-evidence .knowledge-source-reference")?.closest("figure");
  expect([
    $(badge + " .knowledge-unverified")?.textContent?.trim(),
    citation?.querySelector(":scope > strong")?.textContent,
    citation?.querySelector(".knowledge-unverified")?.textContent,
    citation?.querySelector(":scope > p")?.textContent,
  ]).toEqual([
    "Source not verified",
    "Source not verified",
    "Source not verified",
    "OpenClaw couldn’t verify the saved file or the cited passage.",
  ]);
});

it("points to Recent or Browse when the selected record is unavailable", async () => {
  mountView(
    { record: "synthetic_missing" },
    {
      record_detail: {
        view: "content",
        record: null,
        content: { offset: 0, totalChars: 0, nextOffset: null },
        issues: [],
      },
    },
  );
  await shows("Record unavailable");
  expect($(".knowledge-content .knowledge-empty p")?.textContent).toBe(
    "This record isn’t available in the store you’re viewing. Choose Recent or Browse to find another record.",
  );
});
