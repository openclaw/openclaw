/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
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
  list: (params: Record<string, unknown>) => SessionsListResult | Promise<SessionsListResult>,
  readHistory: (params: Record<string, unknown>) => unknown,
  readNative: (params: Record<string, unknown>) => unknown = () => ({ session: null }),
  resolveReference?: (params: Record<string, unknown>) => unknown,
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
    ...(resolveReference ? { "sessions.resolve": resolveReference } : {}),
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
    await f.when(() => f.data.rows.some((row) => row.session.key === reviewer.key));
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

  it("publishes agent, model and thinking facts from the compact child row", async () => {
    const known = child("known", {
      model: "gpt-5.6-sol",
      modelProvider: "openai",
      thinkingLevel: "high",
    });
    const unknown = child("unknown");
    const childRowModes: unknown[] = [];
    const f = fixture((method, params) => {
      if (method === "sessions.list") {
        if (params.spawnedBy) {
          childRowModes.push(params.rowMode);
        }
        return page(params.spawnedBy ? [known, unknown] : []);
      }
      if (method === "chat.history") {
        return history(params.sessionKey === known.key ? known : unknown);
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    f.open();
    await f.when(() => f.data.rows.length === 2);
    // The panel reads compact rows; these facts must survive that projection.
    expect(new Set(childRowModes)).toEqual(new Set(["compact"]));
    expect(f.data.rows.map((row) => row.facts)).toEqual([
      {
        agentId: "worker",
        model: "gpt-5.6-sol",
        provider: "openai",
        thinking: "high",
        badge: { kind: "status", labelKey: "sessionsView.statusDone" },
      },
      {
        agentId: "worker",
        model: undefined,
        provider: undefined,
        thinking: undefined,
        badge: { kind: "status", labelKey: "sessionsView.statusDone" },
      },
    ]);
  });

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
    await Promise.all([
      f.sessions.refreshList({
        ...childSessionListQuery(parentKey),
        subagentView: "working",
        force: true,
      }),
      f.sessions.refreshList({
        ...childSessionListQuery(parentKey, 10),
        subagentView: "finished",
        force: true,
      }),
    ]);
    await f.when(() => view(f)?.session.key === row.key);
    expect(f.data.error).toBeNull();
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

describe("subagent roster pages and selected membership", () => {
  it.each([true, false])(
    "uses the newer sampled child across overlapping windows (completion newer: %s)",
    async (finishedNewer) => {
      const running = runningChild("transition", { snapshotAt: finishedNewer ? 100 : 200 });
      const finished = child("transition", { snapshotAt: finishedNewer ? 200 : 100 });
      const f = fixture(
        ({ subagentView }) => page([subagentView === "working" ? running : finished]),
        () => history(running),
      );
      f.open();
      await f.when(() => f.data.hasCompleteRoster);
      expect(f.data.rows).toHaveLength(1);
      expect(view(f)?.session.status).toBe(finishedNewer ? "done" : "running");
      expect(view(f)?.canStop).toBe(!finishedNewer);
    },
  );

  it("waits for a covering read before admitting a child with equally fresh conflicting runs", async () => {
    const sibling = runningChild("stable");
    const old = runningChild("overlap", { snapshotAt: 100 });
    const replacement = child("overlap", { sessionId: "replacement", snapshotAt: 100 });
    const confirmation = createDeferred();
    onTestFinished(() => confirmation.resolve());
    const reads = { working: 0, finished: 0 };
    const f = fixture(
      async ({ subagentView }) => {
        const bucket = subagentView === "working" ? "working" : "finished";
        if (++reads[bucket] === 1) {
          return page(bucket === "working" ? [sibling, old] : [replacement]);
        }
        await confirmation.promise;
        return page(bucket === "working" ? [sibling] : [replacement], { ts: 201 });
      },
      () => history(old),
    );
    f.open();
    await vi.waitFor(() => expect(reads).toEqual({ working: 2, finished: 2 }));
    expect(f.data.hasCompleteRoster).toBe(false);
    expect(f.data.rows.some((row) => row.session.key === old.key && row.canStop)).toBe(false);
    expect(f.data.rows.find((row) => row.session.key === sibling.key)?.canStop).toBe(true);
    confirmation.resolve();
    await f.when(() => f.data.hasCompleteRoster);
    expect(f.data.rows.map((row) => [row.session.key, row.session.sessionId, row.canStop])).toEqual(
      [
        [sibling.key, sibling.sessionId, true],
        [replacement.key, replacement.sessionId, false],
      ],
    );
    expect(reads).toEqual({ working: 2, finished: 2 });
  });

  it("keeps root controls available when a nested working window initially times out", async () => {
    const reviewer = runningChild("reviewer", { spawnedBy: "agent:worker:subagent:coordinator" });
    const parent = child("coordinator", {
      childSessions: [reviewer.key],
      hasActiveSubagentRun: true,
    });
    const sibling = runningChild("sibling");
    let attempts = 0;
    const f = fixture(
      ({ spawnedBy, subagentView }) => {
        if (subagentView !== "working") {
          return page([]);
        }
        if (spawnedBy === parentKey) {
          return page([parent, sibling]);
        }
        if (++attempts === 1) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Child window unavailable",
            retryable: true,
          });
        }
        return page([reviewer]);
      },
      () => history(reviewer),
    );
    f.data.sync({
      sessionKey: parentKey,
      agentId: "main",
      presented: true,
      includeDescendants: true,
    });
    await f.when(() => Boolean(f.data.pageError || f.data.readError));
    expect(f.data.pageError).toContain("Child window unavailable");
    expect(f.data.readError).toBeNull();
    expect(f.data.rows.find((row) => row.session.key === sibling.key)?.canStop).toBe(true);
    expect(f.data.hasCompleteRoster).toBe(false);
    f.request.mockClear();
    await f.data.retryPage();
    await f.when(() => f.data.hasCompleteRoster);
    expect(f.data.rows.map((row) => row.session.key)).toEqual([
      parent.key,
      reviewer.key,
      sibling.key,
    ]);
    expect(f.data.pageError).toBeNull();
    expect(
      f.request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.list" && asOptionalRecord(params)?.spawnedBy === parentKey,
      ),
    ).toHaveLength(0);
  });

  it.each(["deleted", "moved", "successor"] as const)(
    "confirms a missing inspected child independently of partial finished pages (%s)",
    async (change) => {
      const selected = runningChild("inspected");
      const other = child("finished-page");
      const result = createDeferred<{ session: GatewaySessionRow | null }>();
      const started = createDeferred();
      let listed = true;
      const f = fixture(
        (params) =>
          params.subagentView === "working"
            ? page(listed ? [selected] : [])
            : page([other], { hasMore: true, nextOffset: 1, totalCount: 10 }),
        () => history(selected),
        (params) => {
          if (params.key !== selected.key) {
            return { session: null };
          }
          started.resolve();
          return result.promise;
        },
      );
      await ready(f, () => f.data.rows.some((entry) => entry.session.key === selected.key));
      f.data.selection.select(selected.key);
      listed = false;
      await f.sessions.refreshList({
        ...childSessionListQuery(parentKey),
        subagentView: "working",
        force: true,
      });
      await started.promise;
      if (change === "successor") {
        const deletion = vi
          .spyOn(f.sessions, "deletionState")
          .mockImplementation((key, _agent, id) =>
            key === selected.key && (!id || id === selected.sessionId) ? "confirmed" : undefined,
          );
        onTestFinished(() => deletion.mockRestore());
        expect(f.data.selection.target?.key).toBe(selected.key);
      }
      expect(f.data.hasCompleteRoster).toBe(false);
      expect(f.data.selection.target?.key).toBe(selected.key);
      const descriptor =
        change === "deleted"
          ? null
          : {
              ...selected,
              sessionId: change === "successor" ? "new-incarnation" : selected.sessionId,
              childOwnerSessionKeys: [change === "moved" ? otherParentKey : parentKey],
            };
      const published = f.changed.mock.calls.length;
      result.resolve({ session: descriptor });
      await f.when(() => f.changed.mock.calls.length > published);
      await vi.waitFor(() =>
        expect(f.data.selection.target?.key !== selected.key).toBe(change !== "successor"),
      );
      if (change === "successor") {
        expect(f.data.selection.target?.key).toBe(selected.key);
      }
    },
  );

  it("confirms a shrinking Working group across a pending or cached Finished prefix", async () => {
    const workers = Array.from({ length: 101 }, (_, i) => runningChild(`shrinking-${i}`));
    const done = child("shrinking-0");
    const first = createDeferred<SessionsListResult>();
    onTestFinished(() => first.resolve(page([], { ts: 1 })));
    let settled = false;
    let fresh = false;
    const reads: unknown[] = [];
    const f = fixture(
      ({ subagentView, limit }) => {
        reads.push([subagentView, limit]);
        if (subagentView === "working") {
          return page(settled ? workers.slice(1) : workers.slice(0, 100), {
            ts: settled ? 2 : 1,
            totalCount: settled ? 100 : 101,
            hasMore: !settled,
            nextOffset: settled ? null : 100,
          });
        }
        if (!settled) {
          return first.promise;
        }
        return fresh ? page([done], { ts: 3 }) : page([], { ts: 2 });
      },
      () => history(done),
    );
    await ready(f, () => f.data.rows.length === 100);
    expect(f.data.rows[0]?.canStop).toBe(true);
    expect(reads).toEqual([
      ["working", 100],
      ["finished", 10],
    ]);
    settled = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    first.resolve(page([], { ts: 1 }));
    await vi.waitFor(() => expect(f.data.pageError).toBeTruthy());
    expect(f.data.hasCompleteRoster).toBe(false);
    expect(f.data.rows).toHaveLength(100);
    expect(reads).toEqual([
      ["working", 100],
      ["finished", 10],
      ["working", 100],
      ["finished", 10],
    ]);
    fresh = true;
    await f.data.retryPage();
    expect(f.data.hasCompleteRoster).toBe(true);
    expect(f.data.rows.at(-1)?.session.key).toBe(done.key);
    expect(reads).toHaveLength(5);
  });

  it.each([false, true])(
    "accepts a settled coordinator returned in the same sample (Finished first: %s)",
    async (finishedFirst) => {
      const waiting = child("settling-coordinator", { hasActiveSubagentRun: true, updatedAt: 1 });
      const done = { ...waiting, hasActiveSubagentRun: false };
      let settled = false;
      const f = fixture(
        ({ subagentView }) =>
          page(subagentView === "working" ? (settled ? [] : [waiting]) : settled ? [done] : [], {
            ts: settled ? 2 : 1,
          }),
        () => history(waiting),
      );
      await ready(f, () => f.data.hasCompleteRoster && Boolean(view(f)));
      settled = true;
      if (finishedFirst) {
        await f.sessions.refreshList({
          ...childSessionListQuery(parentKey, 10),
          subagentView: "finished",
          force: true,
        });
      }
      await f.sessions.refreshList({
        ...childSessionListQuery(parentKey),
        subagentView: "working",
        force: true,
      });
      await vi.waitFor(() => expect(f.data.rows[0]?.session.hasActiveSubagentRun).toBe(false));
      expect(f.data.hasCompleteRoster).toBe(true);
      expect(f.data.pageError).toBeNull();
    },
  );

  it("withholds an older Working run and its Stop until a fresh prefix confirms the successor", async () => {
    const old = runningChild("overlap-stop", { activeRunIds: ["old"] });
    const next = { ...old, activeRunIds: ["next"] };
    const done = child("overlap-stop");
    const covering = createDeferred<SessionsListResult>();
    onTestFinished(() => covering.resolve(page([next], { ts: 4 })));
    let moved = false;
    let retried = false;
    const f = fixture(
      ({ subagentView }) => {
        if (subagentView === "working") {
          return retried
            ? page([next], { ts: 4 })
            : moved
              ? covering.promise
              : page([old], { ts: 1 });
        }
        return page(moved ? [] : [done], { ts: moved ? 3 : 2 });
      },
      () => history(old),
    );
    await ready(f, () => view(f)?.canStop === true);
    const stale = view(f)!;
    await f.when(() => f.data.hasCompleteRoster && view(f)?.session.status === "done");
    moved = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 10),
      subagentView: "finished",
      force: true,
    });
    expect(f.data.rows).toEqual([]);
    expect(f.data.hasCompleteRoster).toBe(false);
    await f.data.stop(stale);
    expect(f.request.mock.calls.some(([method]) => method === "sessions.abort")).toBe(false);
    covering.resolve(page([old], { ts: 3 }));
    await f.when(() => Boolean(f.data.pageError));
    expect(f.data.rows).toEqual([]);
    retried = true;
    await f.data.retryPage();
    await f.when(() => f.data.hasCompleteRoster && view(f)?.canStop === true);
    expect(view(f)?.session.activeRunIds).toEqual(["next"]);
  });

  it("a new appended tail cannot confirm a missing child in the Finished prefix", async () => {
    const worker = runningChild("append-handoff");
    const done = child("append-handoff");
    const archive = Array.from({ length: 32 }, (_, i) => child(`archive-${i}`));
    const append = createDeferred<SessionsListResult>();
    const prefix = createDeferred<SessionsListResult>();
    onTestFinished(() => {
      append.resolve(page([]));
      prefix.resolve(page([]));
    });
    let settled = false;
    const reads: number[][] = [];
    const f = fixture(
      ({ subagentView, offset, limit }) => {
        if (subagentView === "working") {
          return page(settled ? [] : [worker], { ts: settled ? 3 : 1 });
        }
        reads.push([Number(offset ?? 0), Number(limit)]);
        if (offset) {
          return append.promise;
        }
        return settled
          ? prefix.promise
          : page(archive.slice(0, 10), { ts: 1, totalCount: 32, hasMore: true, nextOffset: 10 });
      },
      () => history(worker),
    );
    await ready(f, () => f.data.rows.length === 11);
    const more = f.data.loadMore("finished");
    await vi.waitFor(() => expect(reads).toContainEqual([10, 10]));
    settled = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    append.resolve(
      page(archive.slice(10, 20), {
        ts: 4,
        offset: 10,
        totalCount: 32,
        hasMore: true,
        nextOffset: 20,
      }),
    );
    await more;
    await vi.waitFor(() =>
      expect(reads).toEqual([
        [0, 10],
        [10, 10],
        [0, 20],
      ]),
    );
    prefix.resolve(
      page([done, ...archive.slice(0, 19)], {
        ts: 5,
        totalCount: 32,
        hasMore: true,
        nextOffset: 20,
      }),
    );
    await f.when(() => f.data.rows.some((entry) => entry.session.key === done.key));
    expect(f.data.rows).toHaveLength(20);
  });

  it("retries the failed Working continuation after the requested Finished page", async () => {
    const workers = Array.from({ length: 202 }, (_, i) => runningChild(`retry-${i}`));
    const archive = Array.from({ length: 32 }, (_, i) => child(`retry-finished-${i}`));
    const finished = createDeferred<SessionsListResult>();
    onTestFinished(() => finished.resolve(page([])));
    let attempts = 0;
    const f = fixture(
      ({ subagentView, offset, limit }) => {
        const working = subagentView === "working";
        if (working && offset && ++attempts === 1) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Working timed out",
            retryable: true,
          });
        }
        if (!working && offset) {
          return finished.promise;
        }
        const rows = working ? workers : archive;
        const start = Number(offset ?? 0);
        const end = start + Number(limit);
        return page(rows.slice(start, end), {
          offset: start,
          totalCount: rows.length,
          hasMore: true,
          nextOffset: end,
        });
      },
      () => history(workers[0]!),
    );
    await ready(f, () => f.data.rows.length === 110);
    await f.data.loadMore("working");
    expect(f.data.pageError).toContain("Working timed out");
    const more = f.data.loadMore("finished");
    const retry = f.data.retryPage();
    finished.resolve(
      page(archive.slice(10, 20), { offset: 10, totalCount: 32, hasMore: true, nextOffset: 20 }),
    );
    await Promise.all([more, retry]);
    expect(attempts).toBe(2);
    expect(f.data.pageError).toBeNull();
    expect(f.data.rows).toHaveLength(220);
  });

  it.each(["working", "finished"] as const)(
    "rechecks the other window once when unselected siblings depart %s",
    async (source) => {
      const destination = source === "working" ? "finished" : "working";
      const before = ["moving", "deleted"].map((id) =>
        source === "working" ? runningChild(id) : child(id),
      );
      const after = source === "working" ? child("moving") : runningChild("moving");
      const gate = createDeferred<SessionsListResult>();
      onTestFinished(() => gate.resolve(page([after], { ts: 3 })));
      let moved = false;
      const reads: unknown[] = [];
      const f = fixture(
        ({ subagentView }) => {
          reads.push(subagentView);
          if (subagentView === source) {
            return page(moved ? [] : before, { ts: moved ? 2 : 1 });
          }
          return moved ? gate.promise : page([], { ts: 1 });
        },
        () => history(after),
      );
      await ready(f, () => f.data.hasCompleteRoster && f.data.rows.length === 2);
      const refreshWindow = (window: "working" | "finished") =>
        f.sessions.refreshList({
          ...childSessionListQuery(parentKey, window === "working" ? 100 : 10),
          subagentView: window,
          force: true,
        });
      await refreshWindow(destination);
      reads.length = 0;
      moved = true;
      await refreshWindow(source);
      expect(f.data.rows).toEqual([]);
      expect(f.data.hasCompleteRoster).toBe(false);
      expect(reads).toEqual([source, destination]);
      gate.resolve(page([after], { ts: 3 }));
      await f.when(() => f.data.hasCompleteRoster && f.data.rows.length === 1);
      expect(view(f)?.session).toMatchObject({ key: after.key, status: after.status });
      expect(reads).toEqual([source, destination]);
    },
  );

  it("accepts a covering Finished read already in flight without queuing another", async () => {
    const worker = runningChild("pending-finished");
    const done = child("pending-finished");
    const response = createDeferred<SessionsListResult>();
    onTestFinished(() => response.resolve(page([done], { ts: 3 })));
    let moved = false;
    let finishedReads = 0;
    const f = fixture(
      ({ subagentView }) => {
        if (subagentView === "working") {
          return page(moved ? [] : [worker], { ts: moved ? 2 : 1 });
        }
        return ++finishedReads === 1 ? page([], { ts: 1 }) : response.promise;
      },
      () => history(worker),
    );
    await ready(f, () => f.data.hasCompleteRoster && f.data.rows.length === 1);
    const finished = f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 10),
      subagentView: "finished",
      force: true,
    });
    await vi.waitFor(() => expect(finishedReads).toBe(2));
    moved = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    expect(f.data.hasCompleteRoster).toBe(false);
    response.resolve(page([done], { ts: 3 }));
    await finished;
    await f.when(() => f.data.hasCompleteRoster && view(f)?.session.status === "done");
    expect(finishedReads).toBe(2);
  });

  it("keeps the settling inspected worker through a shared opposite-window check", async () => {
    const worker = runningChild("handoff", { childOwnerSessionKeys: [parentKey] });
    const finished = { ...worker, status: "done" as const, hasActiveRun: false, activeRunIds: [] };
    const covering = createDeferred<SessionsListResult>();
    onTestFinished(() => covering.resolve(page([finished], { ts: 2 })));
    let settled = false;
    const f = fixture(
      (params) => {
        if (params.subagentView === "working") {
          return page(settled ? [] : [worker]);
        }
        return settled ? covering.promise : page([]);
      },
      () => history(worker),
    );
    await ready(f, () => f.data.hasCompleteRoster && view(f)?.session.key === worker.key);
    f.data.selection.select(worker.key);
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 10),
      subagentView: "finished",
      force: true,
    });
    f.request.mockClear();
    settled = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    expect(f.data.rows).toEqual([]);
    expect(f.data.hasCompleteRoster).toBe(false);
    expect(f.request.mock.calls.some(([method]) => method === "sessions.describe")).toBe(false);
    expect(f.data.selection.target?.key).toBe(worker.key);
    covering.resolve(page([finished], { ts: 2 }));
    await f.when(() => f.data.hasCompleteRoster && view(f)?.session.status === "done");
    const reads = f.request.mock.calls
      .filter(([method]) => method === "sessions.list")
      .map(([, params]) => asOptionalRecord(params)?.subagentView);
    expect(reads).toEqual(["working", "finished"]);
    f.data.selection.select(null);
    expect(f.data.rows.map((row) => row.session.key)).toEqual([worker.key]);
  });

  it("dismisses an inspected grandchild only after covering reads retire its departed coordinator", async () => {
    const coordinator = child("departing-coordinator", { hasActiveSubagentRun: true });
    const grandchild = runningChild("nested-worker", {
      spawnedBy: coordinator.key,
      childOwnerSessionKeys: [coordinator.key],
    });
    coordinator.childSessions = [grandchild.key];
    const covering = createDeferred<SessionsListResult>();
    const searched = createDeferred();
    let moved = false;
    const f = fixture(
      (params) => {
        if (params.spawnedBy === parentKey) {
          if (moved && params.subagentView === "finished") {
            return covering.promise;
          }
          return page(!moved && params.subagentView === "working" ? [coordinator] : []);
        }
        return page(
          params.spawnedBy === coordinator.key && params.subagentView === "working"
            ? [grandchild]
            : [],
        );
      },
      () => history(grandchild),
      (params) => {
        if (params.key === grandchild.key) {
          searched.resolve();
          return { session: grandchild };
        }
        return { session: null };
      },
    );
    onTestFinished(() => covering.resolve(page([])));
    f.data.sync({
      sessionKey: parentKey,
      agentId: "main",
      presented: true,
      includeDescendants: true,
    });
    await f.when(
      () => f.data.hasCompleteRoster && f.data.rows.some((r) => r.session.key === grandchild.key),
    );
    f.data.selection.select(grandchild.key);
    moved = true;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    expect(f.data.selection.target?.key).toBe(grandchild.key);
    covering.resolve(page([], { ts: 2 }));
    await searched.promise;
    await f.when(() => f.data.hasCompleteRoster && f.data.selection.target?.key !== grandchild.key);
  });

  it.each([
    { change: "archive", initiallyListed: true },
    { change: "reparent", initiallyListed: false },
    { change: "access loss", initiallyListed: false },
    { change: "broad access loss", initiallyListed: false },
  ])(
    "tracks $change of an inspected off-page child (previously listed $initiallyListed)",
    async ({ change, initiallyListed }) => {
      const selected = child("off-page", { childOwnerSessionKeys: [parentKey] });
      const unrelated = child("finished-page");
      let listed = initiallyListed;
      let descriptor: GatewaySessionRow | null = selected;
      let reads = 0;
      const f = fixture(
        (params) =>
          params.subagentView === "finished"
            ? page(listed ? [selected, unrelated] : [unrelated], {
                hasMore: true,
                nextOffset: 2,
                totalCount: 90,
              })
            : page([]),
        () => history(selected),
        (params) => {
          if (params.key === selected.key) {
            reads++;
            return { session: descriptor };
          }
          return { session: null };
        },
      );
      await ready(f, () => f.data.rows.some((r) => r.session.key === unrelated.key));
      f.data.selection.select(selected.key, selected.agentId);
      if (initiallyListed) {
        listed = false;
        await f.sessions.refreshList({
          ...childSessionListQuery(parentKey, 10),
          subagentView: "finished",
          force: true,
        });
      }
      await vi.waitFor(() => expect(reads).toBe(1));
      expect(f.data.selection.target?.key).toBe(selected.key);
      f.connection.publishEvent("sessions.changed", {
        sessionKey: unrelated.key,
        reason: "patch",
        ts: Date.now(),
      });
      expect(reads).toBe(1);
      descriptor =
        change === "archive"
          ? { ...selected, archived: true }
          : change === "reparent"
            ? { ...selected, childOwnerSessionKeys: [otherParentKey] }
            : null;
      if (change === "broad access loss") {
        f.connection.publishEvent("sessions.changed", {
          reason: "patch",
          agentId: "other",
          ts: Date.now(),
        });
        expect(reads).toBe(1);
      }
      f.connection.publishEvent("sessions.changed", {
        ...(change === "broad access loss" ? {} : { sessionKey: selected.key }),
        agentId: selected.agentId,
        reason: change === "access loss" ? "owner" : "patch",
        ts: Date.now(),
      });
      await f.when(() => f.data.selection.target?.key !== selected.key);
      expect(reads).toBe(2);
      expect(f.data.hasCompleteRoster).toBe(false);
    },
  );

  it("confirms hidden exact-read failures through scoped discovery while retaining inconclusive detail", async () => {
    const selected = child("private", { childOwnerSessionKeys: [parentKey] });
    let accessible = true;
    const resolveReference = vi.fn(() =>
      accessible ? { ok: true, key: selected.key, agentId: selected.agentId } : { ok: false },
    );
    const f = fixture(
      ({ subagentView }) =>
        subagentView === "finished"
          ? page([child("held")], { hasMore: true, nextOffset: 1, totalCount: 22 })
          : page([]),
      () => history(selected),
      ({ key }) => {
        if (key === selected.key) {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "Session request rejected",
          });
        }
        return { session: null };
      },
      resolveReference,
    );
    await ready(f, () => Boolean(view(f)));
    f.data.selection.select(selected.key, selected.agentId);
    await vi.waitFor(() =>
      expect(resolveReference).toHaveBeenCalledWith(
        expect.objectContaining({
          reference: { key: selected.key },
          agentId: selected.agentId,
          allowMissing: true,
        }),
      ),
    );
    expect(f.data.selection.target?.key).toBe(selected.key);
    accessible = false;
    f.connection.publishEvent("sessions.changed", {
      sessionKey: selected.key,
      agentId: selected.agentId,
      reason: "owner",
      ts: Date.now(),
    });
    await vi.waitFor(() => expect(f.data.selection.target?.key).not.toBe(selected.key));
  });

  it.each(["foreign root", "cycle"])(
    "follows an off-page coordinator and rechecks a move to a %s",
    async (move) => {
      const coordinator = child("unlisted-coordinator");
      const selected = runningChild("unlisted-worker", {
        childOwnerSessionKeys: [coordinator.key],
      });
      let root = parentKey;
      const owners: string[] = [];
      const f = fixture(
        ({ subagentView }) =>
          subagentView === "finished"
            ? page([child("held")], { hasMore: true, nextOffset: 1, totalCount: 22 })
            : page([]),
        () => history(selected),
        ({ key }) => {
          if (key === selected.key) {
            return { session: selected };
          }
          if (key === coordinator.key) {
            owners.push(key);
            return { session: { ...coordinator, childOwnerSessionKeys: [root] } };
          }
          return { session: null };
        },
      );
      await ready(f, () => Boolean(view(f)));
      f.data.sync({
        sessionKey: parentKey,
        agentId: "main",
        presented: true,
        includeDescendants: true,
      });
      f.data.selection.select(selected.key, selected.agentId);
      await vi.waitFor(() => expect(owners).toHaveLength(1));
      expect(f.data.selection.target?.key).toBe(selected.key);
      root = move === "cycle" ? selected.key : otherParentKey;
      f.connection.publishEvent("sessions.changed", {
        sessionKey: coordinator.key,
        agentId: coordinator.agentId,
        reason: "patch",
        ts: Date.now(),
      });
      await vi.waitFor(() => expect(f.data.selection.target?.key).not.toBe(selected.key));
      expect(f.data.hasCompleteRoster).toBe(false);
      expect(owners).toHaveLength(2);
    },
  );

  it.each(["global", parentKey])(
    "applies the child query's physical agent scope when confirming an absent worker of %s",
    async (root) => {
      const foreign = runningChild("foreign", { spawnedBy: root, childOwnerSessionKeys: [root] });
      const exact = createDeferred();
      let readable = false;
      const f = fixture(
        (params) =>
          page(readable && root !== "global" && params.subagentView === "working" ? [foreign] : []),
        () => history(foreign),
        (params) => {
          if (params.key !== foreign.key) {
            return { session: null };
          }
          readable = true;
          exact.resolve();
          return { session: foreign };
        },
      );
      f.open(root);
      await f.when(() => f.data.hasCompleteRoster);
      f.request.mockClear();
      f.data.selection.select(foreign.key, foreign.agentId);
      await exact.promise;
      if (root === "global") {
        await vi.waitFor(() => expect(f.data.selection.target?.key).not.toBe(foreign.key));
        expect(f.request.mock.calls.filter(([m]) => m === "sessions.list")).toEqual([]);
      } else {
        await f.when(() => view(f)?.session.key === foreign.key);
        expect(f.data.selection.target?.key).toBe(foreign.key);
      }
    },
  );

  it("repairs the containing window once when an exact child belongs to a previously childless coordinator", async () => {
    const coordinator = runningChild("coordinator");
    const nested = runningChild("new-worker", {
      spawnedBy: coordinator.key,
      childOwnerSessionKeys: [coordinator.key],
    });
    let attached = false;
    const f = fixture(
      (params) => {
        if (params.subagentView !== "working") {
          return page([]);
        }
        if (params.spawnedBy === parentKey) {
          return page([{ ...coordinator, childSessions: attached ? [nested.key] : [] }]);
        }
        return page(params.spawnedBy === coordinator.key ? [nested] : []);
      },
      () => history(nested),
      (params) => {
        if (params.key !== nested.key) {
          return { session: null };
        }
        attached = true;
        return { session: nested };
      },
    );
    f.data.sync({
      sessionKey: parentKey,
      agentId: "main",
      presented: true,
      includeDescendants: true,
    });
    await f.when(() => f.data.hasCompleteRoster && view(f)?.session.key === coordinator.key);
    f.request.mockClear();
    f.data.selection.select(nested.key, nested.agentId);
    await vi.waitFor(() =>
      expect(f.data.rows.map((r) => r.session.key)).toEqual([coordinator.key, nested.key]),
    );
    const repaired = f.request.mock.calls.filter(
      ([m, p]) => m === "sessions.list" && asOptionalRecord(p)?.spawnedBy === parentKey,
    );
    expect(repaired.map(([, p]) => asOptionalRecord(p)?.subagentView)).toEqual(["working"]);
    expect(f.data.selection.target?.key).toBe(nested.key);
  });

  it("ignores an old parent's missing-child confirmation after the same key reappears", async () => {
    const first = runningChild("same-key");
    const successor = { ...first, spawnedBy: otherParentKey, sessionId: "successor" };
    const descriptor = createDeferred<{ session: null }>();
    const requested = createDeferred();
    let listed = true;
    const f = fixture(
      (params) =>
        page(
          params.subagentView !== "working"
            ? []
            : params.spawnedBy === otherParentKey
              ? [successor]
              : listed
                ? [first]
                : [],
        ),
      () => history(first),
      (params) => {
        if (params.key !== first.key) {
          return { session: null };
        }
        requested.resolve();
        return descriptor.promise;
      },
    );
    await ready(f, () => Boolean(view(f)));
    f.data.selection.select(first.key);
    listed = false;
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    await requested.promise;
    f.open(otherParentKey);
    f.data.selection.select(successor.key);
    await f.when(() => view(f)?.session.sessionId === successor.sessionId);
    descriptor.resolve({ session: null });
    await descriptor.promise;
    expect(f.data.selection.target?.key).toBe(successor.key);
  });

  it("shows older working children before the finished preview and only appends a requested page", async () => {
    const finished = Array.from({ length: 32 }, (_, i) => child(`finished-${i}`));
    const last = runningChild("last", {
      key: "agent:research:subagent:last",
      agentId: "research",
      swarmGroupId: "parallel-audits",
    });
    const preview = createDeferred<SessionsListResult>();
    const f = fixture(
      (params) => {
        if (params.subagentView === "working") {
          return page([last]);
        }
        if (params.subagentView !== "finished") {
          return page([]);
        }
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit);
        if (!offset) {
          return preview.promise;
        }
        return page(finished.slice(offset, offset + limit), {
          offset,
          hasMore: offset + limit < finished.length,
          nextOffset: offset + limit,
          totalCount: finished.length,
        });
      },
      () => history(last),
    );
    const first = page(finished.slice(0, 10), {
      hasMore: true,
      nextOffset: 10,
      totalCount: finished.length,
    });
    onTestFinished(() => preview.resolve(first));
    f.open();
    await f.when(() => f.data.rows[0]?.session.key === last.key);
    await f.data.readResult;
    expect(f.data.rows).toHaveLength(1);
    expect(f.data.rows[0]?.canStop).toBe(true);
    expect(f.data.hasCompleteRoster).toBe(false);
    preview.resolve(first);
    await f.when(() => f.data.rows.length === 11);
    const offsets = () =>
      f.request.mock.calls.flatMap(([method, params]) =>
        method === "sessions.list" && Number(asOptionalRecord(params)?.offset) > 0
          ? [asOptionalRecord(params)?.offset]
          : [],
      );
    expect(offsets()).toEqual([]);
    expect(f.data.hasMore).toBe(true);
    await Promise.all([f.data.loadMore("finished"), f.data.loadMore("finished")]);
    expect(offsets()).toEqual([10]);
    expect(f.data.rows.map((row) => row.session.key)).toEqual([
      last.key,
      ...finished.slice(0, 20).map((row) => row.key),
    ]);
    expect(f.data.hasMore).toBe(true);
  });

  it.each(["reorder", "remove", "replace"])(
    "verifies every member at the end of paging after a %s",
    async (change) => {
      let finished = Array.from({ length: 12 }, (_, i) => child(`shifted-${i}`));
      const reads: number[][] = [];
      const f = fixture(
        (params) => {
          if (params.subagentView !== "finished") {
            return page([]);
          }
          const start = Number(params.offset ?? 0),
            limit = Number(params.limit),
            end = start + limit;
          reads.push([start, limit]);
          return page(finished.slice(start, end), {
            offset: start,
            totalCount: finished.length,
            hasMore: end < finished.length,
            nextOffset: end < finished.length ? end : null,
          });
        },
        () => history(finished[0]!),
      );
      await ready(f, () => f.data.rows.length === 10);
      if (change === "reorder") {
        finished = [finished[11]!, ...finished.slice(0, 11)];
      } else if (change === "remove") {
        finished = finished.slice(1);
      } else {
        finished = [child("replacement"), ...finished.slice(1)];
      }
      await f.data.loadMore("finished");
      expect(reads).toEqual([
        [0, 10],
        [0, 20],
      ]);
      expect(f.data.rows.map((row) => row.session.key)).toEqual(finished.map((row) => row.key));
      expect(f.data.hasCompleteRoster).toBe(true);
    },
  );

  it("keeps Stop usable and retries the same working continuation after a timeout", async () => {
    let workers = Array.from({ length: 202 }, (_, i) => runningChild(`worker-${i}`));
    let fail = true;
    const reads: number[][] = [];
    const f = fixture(
      (params) => {
        if (params.subagentView !== "working") {
          return page([]);
        }
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit);
        reads.push([offset, limit]);
        if (offset && fail) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Working page timed out",
            retryable: true,
            details: { method: "sessions.list" },
          });
        }
        return page(workers.slice(offset, offset + limit), {
          offset,
          totalCount: workers.length,
          hasMore: offset + limit < workers.length,
          nextOffset: offset + limit < workers.length ? offset + limit : null,
        });
      },
      () => history(workers[0]!),
    );
    await ready(f, () => f.data.rows.length === 100);
    await f.data.loadMore("working");
    expect(f.data.error).toBeNull();
    expect(f.data.pageError).toContain("Working page timed out");
    expect(f.data.rows[0]?.canStop).toBe(true);
    workers = workers.slice(1, 102);
    fail = false;
    await f.data.retryPage();
    expect(reads).toEqual([
      [0, 100],
      [100, 100],
      [100, 100],
      [0, 200],
    ]);
    expect(f.data.rows.map((row) => row.session.key)).toEqual(workers.map((row) => row.key));
    expect(f.data.rows.length).toBe(101);
    expect(f.data.pageError).toBeNull();
  });

  it("retries a failed covering read even after an append consumed the final cursor", async () => {
    let workers = Array.from({ length: 35 }, (_, i) => child(`verify-${i}`));
    const received = createDeferred();
    const verification = createDeferred<SessionsListResult>();
    let fail = true;
    const reads: number[][] = [];
    const f = fixture(
      (params) => {
        if (params.subagentView !== "finished") {
          return page([]);
        }
        const start = Number(params.offset ?? 0),
          limit = Number(params.limit),
          end = start + limit;
        reads.push([start, limit]);
        if (limit > 10 && fail) {
          received.resolve();
          return verification.promise;
        }
        return page(workers.slice(start, end), {
          offset: start,
          totalCount: workers.length,
          hasMore: end < workers.length,
          nextOffset: end < workers.length ? end : null,
        });
      },
      () => history(workers[0]!),
    );
    onTestFinished(() => verification.resolve(page([])));
    await ready(f, () => f.data.rows.length === 10);
    workers = workers.slice(1, 21);
    const continuation = f.data.loadMore("finished");
    await received.promise;
    expect(f.data.hasCompleteRoster).toBe(false);
    verification.reject(
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Verification temporarily unavailable",
        retryable: true,
      }),
    );
    await continuation;
    expect(f.data.hasCompleteRoster).toBe(false);
    expect(f.data.pageError).toContain("Verification temporarily unavailable");
    fail = false;
    await f.data.retryPage();
    expect(reads).toEqual([
      [0, 10],
      [10, 10],
      [0, 20],
      [0, 20],
    ]);
    expect(f.data.rows.map((row) => row.session.key)).toEqual(workers.map((row) => row.key));
    expect(f.data.hasCompleteRoster).toBe(true);
  });

  it.each([false, true])(
    "retains an expanded descendant page when its coordinator settles off-page: %s",
    async (offPage) => {
      const running = runningChild("coordinator");
      const children = Array.from({ length: 12 }, (_, i) =>
        child(`descendant-${i}`, { spawnedBy: running.key }),
      );
      let coord = { ...running, childSessions: children.map((row) => row.key) };
      let done = { ...coord, status: "done" as const, hasActiveRun: false, activeRunIds: [] };
      const others = offPage
        ? Array.from({ length: 10 }, (_, i) => child(`other-family-${i}`))
        : [];
      let settling = false;
      const finishedRead = createDeferred<SessionsListResult>();
      onTestFinished(() => finishedRead.resolve(page([done])));
      const childLimits: number[] = [];
      const f = fixture(
        (params) => {
          if (params.spawnedBy === parentKey) {
            if (params.subagentView === "working") {
              return page(settling ? [] : [coord]);
            }
            if (!settling) {
              return page([]);
            }
            if (Number(params.limit) > 10) {
              return page([...others, done], { ts: 3 });
            }
            return finishedRead.promise;
          }
          if (params.subagentView !== "finished") {
            return page([]);
          }
          const offset = Number(params.offset ?? 0),
            end = offset + Number(params.limit);
          childLimits.push(Number(params.limit));
          return page(children.slice(offset, end), {
            offset,
            hasMore: end < 12,
            nextOffset: end < 12 ? end : null,
            totalCount: 12,
          });
        },
        () => history(coord),
      );
      f.data.sync({
        sessionKey: parentKey,
        agentId: "main",
        presented: true,
        includeDescendants: true,
      });
      await f.when(() => f.data.rows.length === 11);
      if (offPage) {
        coord = { ...coord, sessionId: "new-coordinator", updatedAt: Date.now() + 1 };
        done = { ...done, sessionId: coord.sessionId, updatedAt: coord.updatedAt };
        await f.sessions.refreshList({
          ...childSessionListQuery(parentKey),
          subagentView: "working",
          force: true,
        });
        await f.when(
          () => f.data.rows.length === 11 && f.data.rows[0]?.session.sessionId === coord.sessionId,
        );
      }
      await f.data.loadMore("finished");
      expect(f.data.rows.length).toBe(13);
      settling = true;
      await f.sessions.refreshList({
        ...childSessionListQuery(parentKey),
        subagentView: "working",
        force: true,
      });
      expect(f.data.rows).toEqual([]);
      finishedRead.resolve(
        offPage
          ? page(others, { ts: 2, hasMore: true, nextOffset: 10, totalCount: 11 })
          : page([done], { ts: 2 }),
      );
      if (offPage) {
        const childQuery = {
          ...childSessionListQuery(coord.key, 10),
          subagentView: "finished" as const,
        };
        await vi.waitFor(() => expect(f.sessions.listSnapshot(childQuery).result).toBeNull());
        await f.data.loadMore("finished");
      }
      await f.when(() => f.data.rows.length === others.length + 13);
      expect(childLimits).toEqual(offPage ? [10, 10, 20, 12] : [10, 20]);
    },
  );

  it("keeps an inspected worker while its working and finished windows settle separately", async () => {
    const active = runningChild("settling");
    const done = { ...active, hasActiveRun: false, activeRunIds: [], status: "done" } as const;
    const confirmed = createDeferred<SessionsListResult>();
    let settled = false;
    const f = fixture(
      (params) =>
        params.subagentView === "working"
          ? page(settled ? [] : [active])
          : params.subagentView === "finished" && settled
            ? confirmed.promise
            : page([]),
      () => history(active),
      (params) => ({ session: params.key === active.key ? (settled ? done : active) : null }),
    );
    onTestFinished(() => confirmed.resolve(page([{ ...done, activeRunIds: [] }], { ts: 2 })));
    await ready(f, () => f.data.hasCompleteRoster && view(f)?.session.key === active.key);
    f.data.selection.select(active.key);
    settled = true;
    f.connection.publishEvent("sessions.changed", {
      sessionKey: active.key,
      reason: "run-end",
      ts: Date.now(),
      ancestorSessions: [],
      session: { ...done, updatedAt: Date.now(), childOwnerSessionKeys: [parentKey] },
    });
    expect(view(f)?.session.key).toBe(active.key);
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    const transfer = f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 10),
      subagentView: "finished",
      force: true,
    });
    expect(f.data.selection.target?.key).toBe(active.key);
    confirmed.resolve(page([{ ...done, activeRunIds: [] }], { ts: 2 }));
    await transfer;
    await f.when(() => view(f)?.session.status === "done" && f.data.hasCompleteRoster);
    expect(view(f)?.session.key).toBe(active.key);
  });

  it.each([false, true])(
    "retains a coordinator's runtime sample only across the same window handoff generation (replaced: %s)",
    async (replaced) => {
      const coordinator = child("runtime-handoff", {
        hasActiveSubagentRun: true,
        runtimeMs: 700,
        runtimeSampledAt: 1_000,
      });
      const finished = child("runtime-handoff", {
        sessionId: replaced ? "replacement" : coordinator.sessionId,
        runtimeMs: coordinator.runtimeMs,
      });
      const response = createDeferred<SessionsListResult>();
      onTestFinished(() => response.resolve(page([finished], { ts: 2 })));
      let moved = false;
      const f = fixture(
        ({ subagentView }) => {
          if (subagentView === "working") {
            return page(moved ? [] : [coordinator]);
          }
          return moved ? response.promise : page([]);
        },
        () => history(coordinator),
      );
      await ready(f, () => f.data.hasCompleteRoster && Boolean(view(f)));
      expect(view(f)?.session.runtimeSampledAt).toBe(1_000);
      moved = true;
      const refresh = f.data.refresh();
      await f.when(() => f.data.rows.length === 0);
      response.resolve(page([finished], { ts: 2 }));
      await refresh;
      expect(view(f)?.session.sessionId).toBe(finished.sessionId);
      if (replaced) {
        expect(view(f)?.session.runtimeSampledAt).toBeGreaterThan(1_000);
      } else {
        expect(view(f)?.session.runtimeSampledAt).toBe(1_000);
      }
    },
  );

  it("a restored prefix joins a smaller pending first read and gets one covering page", async () => {
    const rows = Array.from({ length: 35 }, (_, i) => child(`shared-${i}`));
    const gate = createDeferred();
    const started = createDeferred();
    const limits: number[] = [];
    const f = fixture(
      async ({ limit }) => {
        const count = Number(limit);
        limits.push(count);
        if (limits.length === 1) {
          started.resolve();
          await gate.promise;
        }
        return page(rows.slice(0, count), {
          totalCount: rows.length,
          hasMore: count < rows.length,
          nextOffset: count,
        });
      },
      () => ({}),
    );
    const query = { ...childSessionListQuery(parentKey, 10), subagentView: "finished" as const };
    const first = f.sessions.observeList(query, () => {});
    const firstRead = first.refresh();
    await started.promise;
    const restored = f.sessions.observeList(query, () => {});
    onTestFinished(() => {
      gate.resolve();
      restored.dispose();
      first.dispose();
    });
    const covering = restored.refresh({ minimumRows: 20 });
    gate.resolve();
    await Promise.all([firstRead, covering]);
    expect(limits).toEqual([10, 20]);
    expect(f.sessions.listSnapshot(query).result?.sessions).toHaveLength(20);
  });

  it("restores requested page depth across hiding on the same session and connection", async () => {
    const rows = Array.from({ length: 35 }, (_, i) => child(`finished-${i}`));
    const f = fixture(
      (params) => {
        if (params.subagentView !== "finished" || params.spawnedBy !== parentKey) {
          return page([]);
        }
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit);
        return page(rows.slice(offset, offset + limit), {
          offset,
          totalCount: rows.length,
          hasMore: offset + limit < rows.length,
          nextOffset: offset + limit < rows.length ? offset + limit : null,
        });
      },
      () => ({}),
    );
    await ready(f, () => f.data.rows.length === 10);
    await f.data.loadMore("finished");
    await f.when(() => f.data.rows.length === 20);
    const hide = () => f.data.sync({ sessionKey: parentKey, agentId: "main", presented: false });
    hide();
    expect(f.data.rows).toEqual([]);
    f.request.mockClear();
    f.open();
    await vi.waitFor(() => expect(f.data.rows).toHaveLength(20));
    const finishedReads = () =>
      f.request.mock.calls.flatMap(([m, p]) =>
        m === "sessions.list" && asOptionalRecord(p)?.subagentView === "finished"
          ? [asOptionalRecord(p)?.limit]
          : [],
      );
    expect(finishedReads()).toEqual([20]);
    hide();
    f.connection.publish({ phase: "reconnecting" });
    f.connection.publish({ phase: "connected" });
    f.request.mockClear();
    f.open();
    await vi.waitFor(() => expect(f.data.rows).toHaveLength(10));
    expect(finishedReads()).toEqual([10]);
  });
});
