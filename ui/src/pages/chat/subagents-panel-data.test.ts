/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { disposeSidebarContextLifecycles } from "../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createGatewayHarness } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  gatewayHelloForMethods,
  SESSION_MUTATION_TEST_METHODS,
} from "../../test-helpers/gateway-methods.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { SubagentsPanelData } from "./subagents-panel-data.ts";

const parentKey = "agent:main:parent";
const otherParentKey = "agent:main:other-parent";

function child(id: string, extra: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return {
    key: `agent:worker:subagent:${id}`,
    agentId: "worker",
    sessionId: `session-${id}`,
    spawnedBy: parentKey,
    kind: "direct",
    classification: "subagent",
    status: "done",
    sharingRole: "owner",
    updatedAt: 1,
    ...extra,
  };
}

function runningChild(id: string, extra: Partial<GatewaySessionRow> = {}) {
  return child(id, { status: "running", hasActiveRun: true, activeRunIds: ["run-1"], ...extra });
}

function rowFixture(row: () => GatewaySessionRow, readHistory = () => history(row())) {
  return fixture((params) => page(params.spawnedBy ? [row()] : []), readHistory);
}

const READING = "Reading source";
const readItem = (extra: Record<string, unknown> = {}) => ({
  itemId: "item-read",
  kind: "tool",
  phase: "start",
  status: "running",
  name: "read",
  title: "Read file",
  progressText: READING,
  ...extra,
});
const execItem = (itemId: string, meta: string, extra: Record<string, unknown> = {}) => ({
  itemId,
  toolCallId: "exec-call",
  kind: "tool",
  name: "exec",
  phase: "update",
  status: "running",
  title: `Exec ${meta}`,
  meta,
  ...extra,
});

function page(
  rows: GatewaySessionRow[],
  extra: Partial<SessionsListResult> = {},
): SessionsListResult {
  return { ...sessionsResult(rows, 1), hasMore: false, nextOffset: null, ...extra };
}

function history(row: GatewaySessionRow, calls: number | unknown[] = 0): ChatHistoryResult {
  const messages = Array.isArray(calls)
    ? calls
    : Array.from({ length: calls }, (_, index) => ({
        role: "assistant",
        runId: "run-1",
        content: [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: {} }],
      }));
  return { sessionId: row.sessionId, messages, hasMore: false, totalMessages: messages.length };
}

function fixture(
  list: (params: Record<string, unknown>) => SessionsListResult,
  readHistory: (params: Record<string, unknown>) => unknown,
  readNative: (params: Record<string, unknown>) => unknown = () => ({ session: null }),
) {
  const subscriptions = new Set<string>();
  const released = createDeferred();
  const methods: Record<string, (values: Record<string, unknown>) => unknown> = {
    "sessions.messages.subscribe": (values) => {
      subscriptions.add(String(values.key));
      return { key: values.key, agentId: values.agentId };
    },
    "sessions.messages.unsubscribe": (values) => {
      subscriptions.delete(String(values.key));
      released.resolve();
      return {};
    },
    "sessions.subscribe": () => ({}),
    "sessions.unsubscribe": () => ({}),
    "sessions.abort": () => ({ aborted: true }),
    "sessions.list": list,
    "sessions.describe": readNative,
    "chat.history": readHistory,
  };
  const request = vi.fn((method: string, params?: unknown): unknown => {
    if (!Object.hasOwn(methods, method)) {
      throw new Error(`Unexpected method: ${method}`);
    }
    return methods[method]!(asOptionalRecord(params) ?? {});
  });
  const client = createTestGatewayClient(request);
  const connection = createGatewayHarness(client);
  connection.publish({
    hello: gatewayHelloForMethods([...SESSION_MUTATION_TEST_METHODS, ...Object.keys(methods)]),
  });
  const sessions = createTestSessionCapability(connection.gateway);
  const context = createContext(connection.gateway, sessions);
  const listeners = new Set<() => void>();
  const changed = vi.fn(() => {
    for (const listener of listeners) {
      listener();
    }
  });
  const data = new SubagentsPanelData(context, changed);
  onTestFinished(() => {
    data.dispose();
    sessions.dispose();
    disposeSidebarContextLifecycles();
  });
  const when = (predicate: () => boolean): Promise<void> => {
    if (predicate()) {
      return Promise.resolve();
    }
    const gate = createDeferred();
    const checkCondition = () => {
      if (predicate()) {
        listeners.delete(checkCondition);
        gate.resolve();
      }
    };
    listeners.add(checkCondition);
    return gate.promise;
  };
  const open = (sessionKey = parentKey) =>
    data.sync({ sessionKey, agentId: "main", presented: true });
  const publish = (
    row: GatewaySessionRow,
    payload: Record<string, unknown>,
    envelope: { event?: string; runId?: string; stream?: string; seq?: number; ts?: number } = {},
  ) => {
    const { event = "agent", runId = "run-1", stream = "item", ...rest } = envelope;
    connection.publishEvent(event, {
      sessionKey: row.key,
      agentId: "worker",
      runId,
      stream,
      data: payload,
      ...rest,
    });
  };
  return {
    data,
    context,
    when,
    open,
    request,
    connection,
    sessions,
    subscriptions,
    released,
    changed,
    publish,
  };
}

const view = (f: ReturnType<typeof fixture>) => f.data.rows[0];

async function ready(f: ReturnType<typeof fixture>, predicate = () => Boolean(view(f))) {
  f.open();
  await f.when(predicate);
}

async function inspectMetrics(
  f: ReturnType<typeof fixture>,
  row: GatewaySessionRow,
  predicate = () => view(f)?.callCount?.count === 0,
) {
  f.open();
  f.data.inspect(row.key);
  await f.when(predicate);
}

describe("Subagents panel data ownership", () => {
  it("keeps descendant reads, rows, and Stop within the visible tab tree", async () => {
    const reviewer = runningChild("reviewer", { spawnedBy: "agent:worker:subagent:coordinator" });
    let coordinator = child("coordinator", {
      hasActiveSubagentRun: true,
      childSessions: [reviewer.key],
    });
    const f = fixture(
      (params) => page(params.spawnedBy === parentKey ? [coordinator] : [reviewer]),
      (params) => history(params.sessionKey === reviewer.key ? reviewer : coordinator),
    );
    // Details/mobile remain direct-child views; the desktop tab opts into its tree.
    await ready(f);
    expect(f.data.rows.map((row) => row.session.key)).toEqual([coordinator.key]);
    expect(
      f.request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.list" && asOptionalRecord(params)?.spawnedBy === coordinator.key,
      ),
    ).toHaveLength(0);

    f.data.sync({
      sessionKey: parentKey,
      agentId: "main",
      presented: true,
      includeDescendants: true,
    });
    await f.data.readResult;
    expect(f.data.rows.map((row) => [row.session.key, row.depth])).toEqual([
      [coordinator.key, 0],
      [reviewer.key, 1],
    ]);
    const nested = f.data.rows[1]!;
    await f.data.stop(nested);
    expect(f.request).toHaveBeenCalledWith(
      "sessions.abort",
      expect.objectContaining({
        key: reviewer.key,
        runId: "run-1",
      }),
    );

    coordinator = { ...coordinator, hasActiveSubagentRun: false, childSessions: [] };
    f.connection.publishEvent("sessions.changed", {
      sessionKey: coordinator.key,
      reason: "run-end",
      ts: Date.now(),
      session: coordinator,
    });
    await f.when(() => f.data.rows.length === 1);
    f.request.mockClear();
    await f.data.stop(nested);
    expect(f.request.mock.calls.some(([method]) => method === "sessions.abort")).toBe(false);
    f.data.sync({
      sessionKey: parentKey,
      agentId: "main",
      presented: false,
      includeDescendants: true,
    });
    expect(f.data.rows).toEqual([]);
  });

  it("requests history only for the inspected child and keeps live activity on the list", async () => {
    const running = runningChild("working");
    const other = runningChild("other");
    const rows = [running, other, child("finished")];
    const reads: string[] = [];
    const f = fixture(
      (params) => page(params.spawnedBy ? rows : []),
      (params) => {
        const row = rows.find((candidate) => candidate.key === params.sessionKey)!;
        reads.push(row.key);
        return history(row, 2);
      },
    );
    await ready(f, () => f.data.rows.some((entry) => entry.session.key === other.key));
    await f.data.refresh();
    expect(reads).toEqual([]);
    f.publish(running, readItem({ toolCallId: "read-call" }));
    expect(f.data.rows.find((row) => row.session.key === running.key)).toMatchObject({
      activity: READING,
      callCount: { count: 1, exact: false },
    });

    f.data.inspect(other.key);
    await f.when(
      () => f.data.rows.find((entry) => entry.session.key === other.key)?.callCount?.exact === true,
    );
    f.data.inspect(null);
    f.publish(other, readItem({ toolCallId: "after-inspection" }));
    await f.data.refresh();
    expect(reads).toEqual([other.key]);
    expect(f.data.rows.find((entry) => entry.session.key === other.key)?.callCount).toEqual({
      count: 3,
      exact: true,
    });
  });

  it("subscribes the inspected worker outside the background limit and retries its failed history on refresh", async () => {
    const rows = Array.from({ length: 7 }, (_, i) => runningChild(`worker-${i}`));
    const reads: string[] = [];
    let snapshot: number | unknown[] = 2;
    const f = fixture(
      (params) => page(params.spawnedBy ? rows : []),
      (params) => {
        const row = rows.find((candidate) => candidate.key === params.sessionKey)!;
        reads.push(row.key);
        if (reads.length === 1) {
          throw new Error("Optional history unavailable");
        }
        return history(row, snapshot);
      },
    );
    f.open();
    await vi.waitFor(() => expect(f.subscriptions.size).toBe(6));
    expect(reads).toEqual([]);
    const inspected = rows.find((row) => !f.subscriptions.has(row.key))!;
    f.data.inspect(inspected.key);
    await vi.waitFor(() => expect(reads).toEqual([inspected.key]));
    await f.data.refresh();
    await f.when(
      () =>
        f.data.rows.find((entry) => entry.session.key === inspected.key)?.callCount?.exact === true,
    );
    await f.data.refresh();
    expect(reads).toEqual([inspected.key, inspected.key]);
    expect(f.subscriptions.has(inspected.key)).toBe(true);

    f.publish(inspected, readItem({ toolCallId: "call-1", progressText: "Old step" }));
    const inspectedView = () => f.data.rows.find((entry) => entry.session.key === inspected.key);
    expect(inspectedView()?.activity).toBe("Old step");
    f.data.inspect(null);
    await vi.waitFor(() => expect(f.subscriptions.has(inspected.key)).toBe(false));
    inspected.observerDigest = {
      runId: "run-1",
      headline: "New observer headline",
      revision: 1,
      updatedAt: 2,
      health: "on-track",
    };
    await f.data.refresh();
    expect(inspectedView()?.activity).toBe("New observer headline");
    const inspectedCount = () =>
      f.data.rows.find((entry) => entry.session.key === inspected.key)?.callCount;
    expect(inspectedCount()).toEqual({ count: 2, exact: false });
    const stepHistory = (ids: string[], progressText: string) => [
      {
        role: "assistant",
        runId: "run-1",
        content: [],
        activity: ids.map((toolCallId) =>
          readItem({ itemId: toolCallId, toolCallId, progressText }),
        ),
      },
    ];
    snapshot = stepHistory(["call-0", "call-2", "call-1"], "Fresh inspected step");
    await f.data.refresh();
    expect(reads).toHaveLength(2);
    f.data.inspect(inspected.key);
    await f.when(() => inspectedCount()?.exact === true);
    expect(inspectedCount()).toEqual({ count: 3, exact: true });
    expect(inspectedView()?.activity).toBe("Fresh inspected step");
    expect(reads).toEqual([inspected.key, inspected.key, inspected.key]);
    f.data.inspect(null);
    await vi.waitFor(() => expect(f.subscriptions.has(inspected.key)).toBe(false));
    snapshot = stepHistory(["call-0", "call-1"], "Later inspected step");
    f.data.inspect(inspected.key);
    await f.when(() => inspectedView()?.activity === "Later inspected step");
    expect(reads).toHaveLength(4);
    expect(inspectedCount()).toEqual({ count: 3, exact: false });
  });

  it("retries a failed finished child only when inspected again", async () => {
    const row = child("retry");
    const unavailable = createDeferred<ChatHistoryResult>();
    const requested = createDeferred();
    let reads = 0;
    const f = fixture(
      (params) => page(params.spawnedBy ? [row] : []),
      () => {
        if (++reads === 1) {
          requested.resolve();
          return unavailable.promise;
        }
        return history(row, 2);
      },
    );
    onTestFinished(() => unavailable.resolve(history(row)));
    await ready(f);
    await f.data.refresh();
    f.data.inspect(row.key);
    await requested.promise;
    const publications = f.changed.mock.calls.length;
    unavailable.reject(new Error("History not available"));
    await f.when(() => f.changed.mock.calls.length > publications);
    f.data.inspect(null);
    await f.data.refresh();
    expect(reads).toBe(1);
    f.data.inspect(row.key);
    await vi.waitFor(() => expect(view(f)?.callCount).toEqual({ count: 2, exact: true }));
    expect(reads).toBe(2);
  });

  it("applies mobile input before a cached roster can restart the retained detail read", async () => {
    const row = child("retained");
    const read = vi.fn(() => history(row, 1));
    const f = rowFixture(() => row, read);
    const input = { sessionKey: parentKey, agentId: "main", presented: true };
    f.data.sync({ ...input, includeDescendants: true });
    const warm = f.sessions.observeList(childSessionListQuery(parentKey), () => {});
    onTestFinished(() => warm.dispose());
    f.data.inspect(row.key);
    await f.when(() => view(f)?.callCount?.exact === true);
    f.data.sync({ ...input, mobile: true });
    await f.data.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(view(f)?.session.key).toBe(row.key);
  });

  it("shares a fresh post-compaction history between two inspecting panels", async () => {
    const row = child("compacted");
    const before = createDeferred<ChatHistoryResult>();
    const after = createDeferred<ChatHistoryResult>();
    let reads = 0;
    const f = fixture(
      (params) => page(params.spawnedBy ? [row] : []),
      () => (++reads === 1 ? before.promise : after.promise),
    );
    const sibling = new SubagentsPanelData(f.context, () => {});
    onTestFinished(() => sibling.dispose());
    onTestFinished(() => {
      before.resolve(history(row, 1));
      after.resolve(history(row, 0));
    });
    await ready(f);
    sibling.sync({ sessionKey: parentKey, agentId: "main", presented: true });
    await vi.waitFor(() => expect(sibling.rows).toHaveLength(1));
    f.data.inspect(row.key);
    sibling.inspect(row.key);
    await vi.waitFor(() => expect(reads).toBe(1));
    f.connection.publishEvent("sessions.changed", {
      sessionKey: row.key,
      agentId: row.agentId,
      reason: "compact",
      ts: 1,
      session: row,
    });
    const late = new SubagentsPanelData(f.context, () => {});
    onTestFinished(() => late.dispose());
    late.sync({ sessionKey: parentKey, agentId: "main", presented: true });
    await vi.waitFor(() => expect(late.rows).toHaveLength(1));
    late.inspect(row.key);
    before.resolve(history(row, 1));
    after.resolve(history(row, 0));
    await vi.waitFor(() =>
      expect([view(f)?.callCount, sibling.rows[0]?.callCount, late.rows[0]?.callCount]).toEqual([
        { count: 0, exact: true },
        { count: 0, exact: true },
        { count: 0, exact: true },
      ]),
    );
    expect(reads).toBe(2);
  });

  it.each([false, true])(
    "shares observed calls with a late inspector (in-flight replay=%s)",
    async (replay) => {
      const row = runningChild("joined");
      const response = createDeferred<ChatHistoryResult>();
      const read = vi.fn(() => response.promise);
      const f = fixture((params) => page(params.spawnedBy ? [row] : []), read);
      const sibling = new SubagentsPanelData(f.context, () => {});
      onTestFinished(() => sibling.dispose());
      onTestFinished(() => response.resolve(history(row)));
      await ready(f);
      sibling.sync({ sessionKey: parentKey, agentId: "main", presented: true });
      await vi.waitFor(() => expect(sibling.rows).toHaveLength(1));
      f.data.inspect(row.key);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      f.publish(row, readItem({ toolCallId: "observed" }));
      expect(sibling.rows[0]?.callCount).toEqual({ count: 1, exact: false });
      sibling.inspect(row.key);
      response.resolve({
        ...history(row, 1),
        ...(replay ? { inFlightRun: { runId: "run-1", events: [] } } : {}),
      });
      const expected = { count: 2, exact: !replay };
      await vi.waitFor(() =>
        expect([view(f)?.callCount, sibling.rows[0]?.callCount]).toEqual([expected, expected]),
      );
      expect(read).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the fresh page when retained calls exceed capacity", async () => {
    let row = runningChild("capacity");
    let result = history(row, 1024);
    const f = rowFixture(
      () => row,
      () => result,
    );
    await inspectMetrics(f, row, () => view(f)?.callCount?.exact === true);
    row = { ...row, activeRunIds: ["run-2"] };
    result = {
      ...history(row, [
        {
          role: "assistant",
          runId: "run-2",
          content: [],
          activity: [readItem({ toolCallId: "fresh", progressText: "Fresh page" })],
        },
      ]),
      hasMore: true,
    };
    await f.data.refresh();
    await vi.waitFor(() => expect(view(f)?.activity).toBe("Fresh page"));
    expect(view(f)?.callCount).toEqual({ count: 1024, exact: false });
  });

  it("retains observed calls when the inspected run settles after returning to the list", async () => {
    let row = runningChild("settling", { lastRunId: "run-1" });
    let reads = 0;
    const f = rowFixture(
      () => row,
      () => {
        reads++;
        return history(row, 2);
      },
    );
    await inspectMetrics(f, row, () => view(f)?.callCount?.exact === true);
    f.data.inspect(null);
    row = { ...row, status: "done", hasActiveRun: false, activeRunIds: [] };
    await f.data.refresh();
    expect(view(f)?.session.status).toBe("done");
    expect(view(f)?.callCount).toEqual({ count: 2, exact: false });
    expect(reads).toBe(1);
  });

  it.each(["parent", "connection"])(
    "rejects late history after %s retirement",
    async (retirement) => {
      const old = runningChild("old");
      const current = runningChild("current", {
        spawnedBy: retirement === "parent" ? otherParentKey : parentKey,
      });
      const blocked = createDeferred<ChatHistoryResult>();
      const started = createDeferred();
      let initial = true;
      const f = fixture(
        (params) => page(params.spawnedBy ? [initial ? old : current] : []),
        (params) => {
          if (params.sessionKey === old.key) {
            started.resolve();
            return blocked.promise;
          }
          return history(current);
        },
      );
      onTestFinished(() => blocked.resolve(history(old, 4)));
      f.open();
      f.data.inspect(old.key);
      await started.promise;
      initial = false;
      if (retirement === "parent") {
        f.open(otherParentKey);
      } else {
        f.connection.publish({ phase: "reconnecting" });
        expect(f.data.rows).toEqual([]);
        f.connection.publish({ phase: "connected" });
      }
      f.data.inspect(current.key);
      await f.when(() => view(f)?.session.key === current.key && view(f)?.callCount?.count === 0);
      blocked.resolve(history(old, 4));
      await blocked.promise;
      expect(f.data.rows.map((row) => [row.session.key, row.callCount])).toEqual([
        [current.key, { count: 0, exact: true }],
      ]);
      expect(f.data.error).toBeNull();
    },
  );

  it("withdraws readable rows and their message subscription when the child list is denied", async () => {
    const row = runningChild("running");
    let denied = false;
    const f = fixture(
      (params) => {
        if (denied && params.spawnedBy) {
          throw new Error("Session read access denied");
        }
        return page(params.spawnedBy ? [row] : []);
      },
      () => history(row),
    );
    await ready(f);
    await vi.waitFor(() => expect(f.subscriptions.has(row.key)).toBe(true));
    denied = true;
    await f.data.refresh();
    await f.released.promise;
    expect(f.data.rows).toEqual([]);
    expect(f.data.error).toContain("Session read access denied");
    expect(f.subscriptions.has(row.key)).toBe(false);

    denied = false;
    // A shared roster refresh recovers the view without explicitly refreshing this panel.
    await f.sessions.refreshList(childSessionListQuery(parentKey));
    await f.when(() => view(f)?.session.key === row.key);
    expect(f.data.error).toBeNull();
  });

  it("loads older running children beyond the first page", async () => {
    const finished = Array.from({ length: 20 }, (_, index) => child(`finished-${index}`));
    const last = runningChild("last", {
      key: "agent:research:subagent:last",
      agentId: "research",
      swarmGroupId: "parallel-audits",
    });
    const persistent = child("persistent", {
      key: "agent:main:dashboard:persistent",
      classification: undefined,
    });
    const f = fixture(
      (params) =>
        !params.spawnedBy
          ? page([])
          : params.offset === 21
            ? page([last], { offset: 21, totalCount: 22 })
            : page([...finished, persistent], { hasMore: true, nextOffset: 21, totalCount: 22 }),
      (params) => history(params.sessionKey === last.key ? last : finished[0]!),
    );
    f.open();
    await f.data.refresh();
    expect(f.data.rows.map((row) => row.session.key)).toEqual([
      ...finished.map((row) => row.key),
      last.key,
    ]);
    expect(f.data.rows.at(-1)?.canStop).toBe(true);
    expect(f.data.loading).toBe(false);
  });

  it("rejects a stale Stop target while allowing the current run to be stopped exactly", async () => {
    let row = runningChild("stop", { activeRunIds: ["original-run"] });
    const f = rowFixture(() => row);
    await ready(f, () => view(f)?.canStop === true);
    const rendered = view(f)!;
    row = { ...row, activeRunIds: ["replacement-run"], updatedAt: 2 };
    await f.data.refresh();
    expect(view(f)).toMatchObject({
      session: { activeRunIds: ["replacement-run"] },
      canStop: true,
    });
    await f.data.stop(rendered);
    expect(f.request.mock.calls.filter(([method]) => method === "sessions.abort")).toEqual([]);
    await f.data.stop(view(f)!);
    expect(f.request.mock.calls.filter(([method]) => method === "sessions.abort")).toEqual([
      ["sessions.abort", { key: row.key, agentId: "worker", runId: "replacement-run" }],
    ]);
  });

  it("shows a stopped child's failed partial save after the Stop answers", async () => {
    const row = runningChild("stop-save", { activeRunIds: ["stopped-run"] });
    const f = rowFixture(() => row);
    await ready(f, () => view(f)?.canStop === true);
    await f.data.stop(view(f)!);
    expect(f.data.stopError).toBeNull();
    const warning = "Stopped, but a reply could not be saved to history.";
    // Another run's failure is not this Stop's outcome.
    f.connection.publishEvent("chat", {
      sessionKey: row.key,
      runId: "other-run",
      state: "error",
      errorMessage: warning,
      stopReason: "aborted-partial-persistence-failed",
    });
    expect(f.data.stopError).toBeNull();
    f.connection.publishEvent("chat", {
      sessionKey: row.key,
      runId: "stopped-run",
      state: "error",
      errorMessage: warning,
      stopReason: "aborted-partial-persistence-failed",
    });
    expect(f.data.stopError).toBe(warning);
    await f.data.refresh();
    expect(f.data.stopError).toBe(warning);
  });

  it("withdraws an exact count on an item-only live frame without losing public activity", async () => {
    let row = runningChild("activity");
    const f = rowFixture(
      () => row,
      () => history(row, row.status === "done" ? 1 : 0),
    );
    await inspectMetrics(f, row);
    const data = readItem();
    const publish = (item: Record<string, unknown>, seq: number) =>
      f.publish(row, item, { event: "session.tool", seq, ts: 1000 + seq });
    publish(data, 1);
    expect(view(f)?.callCount).toBeUndefined();
    expect(view(f)?.activity).toBe(READING);
    publish({ ...data, phase: "update", toolCallId: "call-0" }, 2);
    expect(view(f)).toMatchObject({ callCount: { count: 1, exact: false }, activity: READING });
    row = { ...row, status: "done", hasActiveRun: false, activeRunIds: [] };
    await f.data.refresh();
    await vi.waitFor(() => expect(view(f)?.callCount).toEqual({ count: 1, exact: true }));
  });

  it("prefers public progress and tool purpose over the observer digest while hiding routine calls", async () => {
    const row = runningChild("tool-only", {
      observerDigest: {
        runId: "run-1",
        headline: "Reviewing the benchmark results",
        health: "on-track",
        revision: 1,
        updatedAt: 1,
      },
    });
    const f = rowFixture(() => row);
    await inspectMetrics(f, row, () => view(f)?.callCount !== undefined);
    expect(view(f)?.activity).toBe(row.observerDigest?.headline);
    const item = execItem("exec-item", "Retry failed benchmark targets");
    const publish = (data: Record<string, unknown>) => f.publish(row, data);
    publish(item);
    expect(view(f)?.activity).toBe(item.meta);
    for (const flag of ["hideFromChannelProgress", "suppressChannelProgress"]) {
      publish(execItem(flag, "Hidden purpose", { toolCallId: flag, [flag]: true }));
      expect(view(f)?.activity).toBe(item.meta);
    }
    publish({ ...item, progressText: "Public progress" });
    expect(view(f)?.activity).toBe("Public progress");
    // A read shows its detail like any other tool purpose.
    publish(
      execItem("next-item", "src/benchmark.ts", {
        toolCallId: "next-call",
        name: "read",
        title: "Read",
      }),
    );
    expect(view(f)?.activity).toBe("src/benchmark.ts");
  });

  it("keeps previous-run steps out of a continuation headline while counting the whole session", async () => {
    const row = runningChild("continuation", { activeRunIds: ["continuation-run"] });
    const previous = execItem("previous-item", "Previous attempt", {
      phase: "end",
      status: "failed",
    });
    const f = rowFixture(
      () => row,
      () =>
        history(row, [
          { role: "assistant", runId: "previous-run", content: [], activity: [previous] },
        ]),
    );
    const publish = (runId: string, data: Record<string, unknown>) =>
      f.publish(row, data, { runId });
    await inspectMetrics(f, row, () => view(f)?.callCount?.count === 1);
    expect(view(f)?.activity).toBeUndefined();
    publish("previous-run", previous);
    expect(view(f)?.activity).toBeUndefined();
    expect(view(f)?.callCount).toEqual({ count: 1, exact: true });

    publish("continuation-run", execItem("continuation-item", "Continue the repair"));
    expect(view(f)).toMatchObject({
      activity: "Continue the repair",
      callCount: { count: 2, exact: true },
    });
  });

  it("ignores unrelated deltas without skipping lifecycle activity cleanup", async () => {
    let row = runningChild("streams");
    const f = rowFixture(() => row);
    await inspectMetrics(f, row);
    const publish = (runId: string, stream: string, data: Record<string, unknown>) =>
      f.publish(row, data, { runId, stream });
    publish(
      "run-1",
      "item",
      readItem({ itemId: "read-item", toolCallId: "read-call", title: "Read" }),
    );
    expect(view(f)?.activity).toBe(READING);
    f.changed.mockClear();
    publish("run-1", "assistant", { delta: "The" });
    publish("run-1", "assistant", { delta: " result" });
    publish("run-1", "thinking", { delta: "private reasoning" });
    publish("run-1", "item", {
      itemId: "analysis",
      kind: "analysis",
      phase: "update",
      title: "Thinking",
    });
    expect(f.changed).not.toHaveBeenCalled();
    expect(view(f)?.callCount).toEqual({ count: 1, exact: true });

    row = { ...row, activeRunIds: ["run-2"], updatedAt: 2 };
    await f.data.refresh();
    await f.when(() => view(f)?.callCount?.count === 0);
    f.changed.mockClear();
    publish("run-2", "lifecycle", { phase: "start" });
    expect(view(f)?.activity).toBeUndefined();
    expect(f.changed).toHaveBeenCalledOnce();
  });
});

describe("native observations in the Subagents panel owner", () => {
  const nativeSnapshot = {
    coverage: "live",
    children: [{ id: "native-child", label: "Synthetic helper", status: "running" }],
    truncated: false,
  };
  const nativeParent = { key: parentKey, sessionId: "parent-session", kind: "direct" };
  const nativeResult = (children = nativeSnapshot.children) => ({
    session: nativeParent,
    nativeSubagents: { ...nativeSnapshot, children },
  });
  const nativeFixture = (read: Parameters<typeof fixture>[2] = () => nativeResult()) =>
    fixture(
      () => page([]),
      () => ({}),
      read,
    );

  it("keeps native observations separate from managed sessions and controls", async () => {
    const f = nativeFixture();
    f.open();
    await f.when(() => f.data.nativeSnapshot?.children.length === 1);
    expect(f.data.rows).toEqual([]);
    expect(f.data.nativeSnapshot?.children).toEqual(nativeSnapshot.children);
    expect(f.request).toHaveBeenCalledWith("sessions.describe", {
      key: parentKey,
      includeNativeSubagents: true,
    });
    expect(f.request.mock.calls.some(([method]) => method === "chat.history")).toBe(false);
    expect(f.request.mock.calls.some(([method]) => method === "sessions.abort")).toBe(false);
  });

  it.each(["parent", "connection", "disposal"])(
    "drops a late native read after %s",
    async (change) => {
      const blocked = createDeferred<unknown>();
      let reads = 0;
      const f = nativeFixture(() => (++reads === 1 ? blocked.promise : nativeResult([])));
      f.open();
      await vi.waitFor(() => expect(reads).toBe(1));
      if (change === "parent") {
        f.open(otherParentKey);
      } else if (change === "connection") {
        f.connection.publish({ phase: "reconnecting" });
        expect(f.data.nativeSnapshot?.children).toBeUndefined();
        f.connection.publish({ phase: "connected" });
      } else {
        f.data.dispose();
      }
      if (change !== "disposal") {
        await vi.waitFor(() => expect(reads).toBe(2));
      }
      blocked.resolve(nativeResult());
      await blocked.promise;
      await Promise.resolve();
      if (change === "disposal") {
        expect(f.data.nativeSnapshot).toBeUndefined();
      } else {
        expect(f.data.nativeSnapshot?.children).toEqual([]);
      }
    },
  );

  it.each(["missing", "denied"])(
    "clears prior contents when the parent becomes %s",
    async (outcome) => {
      let allowed = true;
      const f = nativeFixture(() => {
        if (allowed) {
          return nativeResult();
        }
        if (outcome === "denied") {
          throw new Error("Access denied");
        }
        return { session: null };
      });
      f.open();
      await f.when(() => f.data.nativeSnapshot?.children.length === 1);
      allowed = false;
      await f.data.refresh();
      expect(f.data.nativeSnapshot).toBeUndefined();
      expect(Boolean(f.data.nativeError)).toBe(outcome === "denied");
    },
  );

  it("polls only while visible and retires pending reads on disposal", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = nativeFixture();
    f.open();
    await vi.advanceTimersByTimeAsync(0);
    const reads = () =>
      f.request.mock.calls.filter(([method]) => method === "sessions.describe").length;
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(2);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    onTestFinished(() => visibility.mockRestore());
    document.dispatchEvent(new Event("visibilitychange"));
    expect(f.data.nativeSnapshot?.children).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads()).toBe(2);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(3);
    f.data.dispose();
    expect(f.data.nativeSnapshot?.children).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads()).toBe(3);
  });
});
