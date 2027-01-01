/* @vitest-environment jsdom */
import type { ControlUiHost, ControlUiPanel } from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerSessionPanel } from "./session-panel.js";

function mountPanel({ activityFails = false } = {}) {
  const sessionKey = "agent:main:main";
  return mountSessionPanel({ sessionKey, activityFails });
}

function mountSessionPanel({
  activityFails = false,
  cold = false,
  pending,
  sessionKey = "agent:main:review",
  agentId = "main",
}: {
  activityFails?: boolean;
  cold?: boolean;
  pending?: Promise<void>;
  sessionKey?: string;
  agentId?: string | null;
}) {
  const detail = Promise.withResolvers<unknown>();
  const events = [3, 2, 1].map((sequence) => ({
    sequence,
    id: "notes",
    title: "Field notes",
    at: "2026-01-01T12:00:00Z",
    action: "read",
    operation: "record",
  }));
  const row = { key: sessionKey, sessionId: "session", agentId: "main" };
  const request = vi.fn(async (method: string, params: { payload: { operation: string } }) => {
    if (method === "sessions.describe") {
      const session = row.sessionId ? { ...row } : null;
      await pending;
      return { session };
    }
    switch (params.payload.operation) {
      case "status":
        return { ok: true, result: { store: "ready", vault: "test" } };
      case "session_activity":
        return activityFails
          ? { ok: false, error: "Synthetic activity read failure" }
          : { ok: true, result: { items: events, upper: 3, nextBefore: null } };
      case "record_detail":
        return { ok: true, result: await detail.promise };
      default:
        throw new Error("Unexpected operation");
    }
  });
  const registerPanel = vi.fn<(panel: ControlUiPanel) => () => void>(() => () => {});
  const onEvent = vi.fn<ControlUiHost["onEvent"]>(() => () => {});
  const subscribe = vi.fn<ControlUiHost["subscribe"]>(() => () => {});
  const readRows = vi.fn(() => (cold ? [] : [row]));
  const observe = vi.fn<ControlUiHost["sessions"]["observe"]>((query, publish) => {
    const sessions = [3, 2, 1].map((n) => ({
      agentId: row.agentId,
      key: n === 1 ? row.key : `${row.key}-${n}`,
      sessionId: n === 1 ? row.sessionId : `other-${n}`,
      kind: "direct" as const,
      updatedAt: n,
    }));
    publish({ result: { sessions: sessions.slice(0, query.limit) }, loading: false, error: null });
    return { refresh: vi.fn(async () => undefined), dispose: vi.fn() };
  });
  const controller = new AbortController();
  const host = {
    pluginId: "knowledge",
    signal: controller.signal,
    connection: { connected: true, canRead: true },
    sessions: {
      observe,
      get rows() {
        return readRows();
      },
      normalizeKey: (key: string) => key,
    },
    navigation: { pageHref: () => "/plugin", openPage: vi.fn() },
    redact: (text: string) => text,
    request,
    onEvent,
    subscribe,
    ui: { registerPanel },
  } as unknown as ControlUiHost;
  registerSessionPanel(host);
  const context = {
    host: { ...host, navigation: { ...host.navigation, openPage: vi.fn() } },
    props: { sessionKey, agentId: agentId ?? undefined },
    signal: controller.signal,
    presented: true,
    mountDefault: () => () => {},
  };
  const view = registerPanel.mock.calls[0]![0].mount(document.body, context);
  onTestFinished(() => {
    controller.abort();
    view?.dispose?.();
    document.body.replaceChildren();
  });
  return {
    detail,
    request,
    events,
    onEvent,
    subscribe,
    row,
    readRows,
    view,
    context,
    observe,
  };
}
const cards = () => document.querySelectorAll<HTMLButtonElement>(".knowledge-session-card");
const preview = () => document.querySelector<HTMLElement>(".knowledge-session-preview")!;
const back = () => preview().querySelector<HTMLButtonElement>("button")!;

it("loads the exact chat even when newer substring matches fill the search window", async () => {
  const { row, observe, request } = mountSessionPanel({ cold: true });
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  expect(observe).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith(
    "sessions.describe",
    expect.objectContaining({ key: row.key }),
  );
  expect(request).toHaveBeenLastCalledWith(
    "plugins.sessionAction",
    expect.objectContaining({
      payload: expect.objectContaining({
        operation: "session_activity",
        input: expect.objectContaining({ sessionId: row.sessionId, sessionKey: row.key }),
      }),
    }),
  );
});

it("follows same-key resets and deletion without a navigation roster", async () => {
  const { onEvent, request, row } = mountSessionPanel({ cold: true });
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  const changed = onEvent.mock.calls.find(([name]) => name === "sessions.changed")![1];
  request.mockClear();
  changed({ sessionKey: "agent:main:other", reason: "reset", sessionId: "other" });
  changed({ sessionKey: row.key, reason: "patch", sessionId: row.sessionId, session: { ...row } });
  expect(request).not.toHaveBeenCalled();

  row.sessionId = "replacement";
  changed({ sessionKey: row.key, reason: "reset", sessionId: row.sessionId });
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      "plugins.sessionAction",
      expect.objectContaining({
        payload: expect.objectContaining({
          operation: "session_activity",
          input: expect.objectContaining({ sessionId: "replacement" }),
        }),
      }),
    ),
  );
  expect(cards()).toHaveLength(3);
  request.mockClear();
  const deletedId = row.sessionId;
  row.sessionId = "";
  changed({ sessionKey: row.key, reason: "delete", sessionId: deletedId });
  await vi.waitFor(() => expect(cards()).toHaveLength(0));
  expect(request).toHaveBeenCalledOnce();
});

it("refreshes a cached description when a change has no current session snapshot", async () => {
  const { onEvent, request, row } = mountSessionPanel({ cold: true });
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  const changed = onEvent.mock.calls.find(([name]) => name === "sessions.changed")![1];
  request.mockClear();
  row.sessionId = "current";
  changed({ sessionKey: row.key, reason: "send", sessionId: "unconfirmed" });
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      "plugins.sessionAction",
      expect.objectContaining({
        payload: expect.objectContaining({
          operation: "session_activity",
          input: expect.objectContaining({ sessionId: "current" }),
        }),
      }),
    ),
  );
  expect(request.mock.calls.filter(([method]) => method === "sessions.describe")).toHaveLength(1);
});

it("keeps the preview open when another agent resets its global session", async () => {
  const { onEvent, request } = mountSessionPanel({ cold: true, sessionKey: "global" });
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  cards()[0]!.click();
  expect(preview().hidden).toBe(false);
  request.mockClear();
  const changed = onEvent.mock.calls.find(([name]) => name === "sessions.changed")![1];
  changed({ sessionKey: "global", agentId: "work", reason: "reset", sessionId: "other" });
  expect(preview().hidden).toBe(false);
  expect(request).not.toHaveBeenCalled();
});

it("resolves the global session owner before using a snapshot from another agent", async () => {
  const pending = Promise.withResolvers<void>();
  const { onEvent, request, row } = mountSessionPanel({
    cold: true,
    pending: pending.promise,
    sessionKey: "global",
    agentId: null,
  });
  const changed = onEvent.mock.calls.find(([name]) => name === "sessions.changed")![1];
  changed({
    sessionKey: row.key,
    agentId: "work",
    reason: "send",
    session: { key: row.key, agentId: "work", sessionId: "other" },
  });
  pending.resolve();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  expect(
    request.mock.calls.filter(([, params]) => params.payload?.operation === "session_activity"),
  ).toHaveLength(1);
  expect(request).toHaveBeenLastCalledWith(
    "plugins.sessionAction",
    expect.objectContaining({
      payload: expect.objectContaining({
        operation: "session_activity",
        input: expect.objectContaining({ sessionId: row.sessionId }),
      }),
    }),
  );
});

it.each(["session", "replacement"])(
  "uses the current %s snapshot without waiting for a stale description",
  async (id) => {
    const pending = Promise.withResolvers<void>();
    const { onEvent, request, row } = mountSessionPanel({ cold: true, pending: pending.promise });
    const initialRead = request.mock.results[0]!.value;
    const changed = onEvent.mock.calls.find(([name]) => name === "sessions.changed")![1];
    row.sessionId = id;
    const snapshot = {
      sessionKey: row.key,
      agentId: row.agentId,
      sessionId: id,
      session: { ...row },
    };
    changed({ ...snapshot, reason: "patch" });
    changed({ ...snapshot, reason: "send" });
    await vi.waitFor(() => expect(cards()).toHaveLength(3));
    pending.resolve();
    await initialRead;
    await Promise.resolve();
    expect(request.mock.calls.filter(([method]) => method === "sessions.describe")).toHaveLength(1);
    expect(
      request.mock.calls.filter(([, params]) => params.payload?.operation === "session_activity"),
    ).toEqual([
      [
        "plugins.sessionAction",
        expect.objectContaining({
          payload: expect.objectContaining({ input: expect.objectContaining({ sessionId: id }) }),
        }),
      ],
    ]);
  },
);

it("ignores an exact lookup that finishes while the panel is hidden", async () => {
  const pending = Promise.withResolvers<void>();
  const { view, context, request } = mountSessionPanel({ cold: true, pending: pending.promise });
  view?.update?.({ ...context, presented: false });
  pending.resolve();
  await Promise.all(request.mock.results.map((result) => result.value));
  expect(request).toHaveBeenCalledOnce();
  view?.update?.(context);
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  expect(request.mock.calls.filter(([method]) => method === "sessions.describe")).toHaveLength(2);
});

it("reuses the mounted session on render updates and loads its replacement on return", async () => {
  const { view, context, row, readRows, subscribe, request } = mountPanel();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  readRows.mockClear();
  request.mockClear();
  view?.update?.({ ...context, props: { ...context.props } });
  view?.update?.({ ...context, presented: false });
  expect(readRows).not.toHaveBeenCalled();

  row.sessionId = "replacement";
  subscribe.mock.calls[0]![0]();
  expect(readRows).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
  view?.update?.(context);
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  expect(request).toHaveBeenLastCalledWith(
    "plugins.sessionAction",
    expect.objectContaining({
      payload: expect.objectContaining({
        operation: "session_activity",
        input: expect.objectContaining({ sessionId: "replacement" }),
      }),
    }),
  );
  expect(readRows).toHaveBeenCalledOnce();
});

it("describes the failed activity read without prescribing a recovery action", async () => {
  mountPanel({ activityFails: true });
  await vi.waitFor(() =>
    expect(document.querySelector('.knowledge-session-panel [role="status"]')?.textContent).toBe(
      "OpenClaw couldn’t load the requested session activity.",
    ),
  );
});

it("opens the full record in the panel’s own view", async () => {
  const { detail, context } = mountPanel();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  cards()[0]!.click();
  detail.resolve({
    record: { title: "Field notes", body: "sample" },
    content: { nextOffset: null },
  });
  const link = await vi.waitFor(() => {
    const anchor = preview().querySelector("a");
    expect(anchor).not.toBeNull();
    return anchor!;
  });
  link.click();
  expect(context.host.navigation.openPage).toHaveBeenCalledWith({
    id: "overview",
    params: { agent: "main", vault: "test", record: "notes" },
  });
});

it("returns from an unavailable preview to the activity event that opened it, not the first matching record", async () => {
  const { detail } = mountPanel();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  const origin = cards()[2]!;
  origin.focus();
  origin.click();
  detail.resolve({ record: null });
  await vi.waitFor(() =>
    expect(preview().querySelector("p")?.textContent).toBe(
      "This record isn’t available in the current store. Choose Back to activity to return to the list.",
    ),
  );
  back().focus();
  back().click();
  expect(preview().hidden).toBe(true);
  expect(document.activeElement).toBe(origin);
});

it("offers Back while loading and does not reopen the preview after its late response", async () => {
  const { detail, request } = mountPanel();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  const origin = cards()[1]!;
  origin.click();
  expect(back()).not.toBeNull();
  expect(document.activeElement).toBe(back());
  back().click();
  detail.resolve({
    record: { title: "Late notes", body: "sample" },
    content: { nextOffset: null },
  });
  await Promise.all(request.mock.results.map((result) => result.value));
  expect(preview().hidden).toBe(true);
  expect(preview().textContent).not.toContain("Late notes");
  expect(document.activeElement).toBe(origin);
});

it("keeps focus on the same event when an activity refresh inserts another read of the same record", async () => {
  const { events, onEvent } = mountPanel();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  cards()[1]!.focus();
  events.unshift({ ...events[0]!, sequence: 4 });
  const changed = onEvent.mock.calls.find(([name]) => name === "plugin.knowledge.changed");
  expect(changed).toBeDefined();
  changed![1]({});
  await vi.waitFor(() => expect(cards()).toHaveLength(4), { timeout: 2000 });
  expect(document.activeElement).toBe(cards()[2]);
});
