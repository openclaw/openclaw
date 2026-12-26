import { describe, expect, it, vi } from "vitest";
import { activityForSession, watchCrabboxCalls } from "./auto-panel.js";

function setup() {
  const open = vi.fn();
  const key = "agent:lab:one";
  const current = {
    sessionKey: key,
    agentId: "lab",
    presented: true,
    visible: true,
    placement: undefined as unknown,
  };
  const receive = watchCrabboxCalls(() => current, open);
  const tool = (name: string, runId = "a", args: unknown = {}) => ({
    sessionKey: key,
    agentId: "lab",
    stream: "tool",
    runId,
    data: { phase: "start", name, args, toolCallId: "call-" + name },
  });
  return { open, current, receive, tool };
}
describe("automatic Crabbox panel", () => {
  it.each(["result", "end"])(
    "settles an existing call while hidden on %s without opening a panel",
    (phase) => {
      const { current, tool, open } = setup();
      const notify = vi.fn();
      const view = {
        ...current,
        sessionId: "same",
        lifecycleRevision: "first",
        placement: { providerId: "crabbox", state: "active" },
      };
      const receive = watchCrabboxCalls(() => view, open, notify);
      const start = tool("exec");
      receive(start);
      view.visible = false;
      receive(tool("exec", "not-visible"));
      receive({ ...start, sessionId: "replacement", data: { ...start.data, phase } });
      expect(notify).toHaveBeenCalledTimes(1);
      receive({ ...start, data: { ...start.data, phase, isError: phase === "end" } });
      view.visible = true;
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "exec",
          state: phase === "result" ? "finished" : "failed",
        }),
      );
      expect(open).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    { sessionId: "previous" },
    { lifecycleRevision: "previous" },
    { sessionId: "same", lifecycleRevision: "previous" },
  ])("does not relabel an off-roster event using a replacement identity: %o", async (identity) => {
    const { current, tool, open } = setup();
    const notify = vi.fn();
    const read = vi.fn(async () => ({
      session: {
        key: current.sessionKey,
        sessionId: "same",
        lifecycleRevision: "current",
        placement: { providerId: "crabbox", state: "active" },
      },
    }));
    const receive = watchCrabboxCalls(() => current, open, notify, read);
    receive({ ...tool("exec", "worker"), ...identity });
    await Promise.resolve();
    await Promise.resolve();
    receive({ ...tool("crabbox_run", "direct"), ...identity });
    await Promise.resolve();
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    receive({ ...tool("exec", "matching"), sessionId: "same", lifecycleRevision: "current" });
    await Promise.resolve();
    await Promise.resolve();
    expect(open).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "same", lifecycleRevision: "current", name: "exec" }),
    );
  });
  it.each(["before", "after"])(
    "retains a running call when a stale start resolves %s its completion",
    async (order) => {
      const { current, open, tool } = setup();
      const row = {
        ...current,
        sessionId: "current",
        lifecycleRevision: "live",
        placement: { providerId: "crabbox", state: "active" },
      };
      const notify = vi.fn();
      const lookup = Promise.withResolvers<unknown>();
      let filtered = false;
      const receive = watchCrabboxCalls(
        () => (filtered ? current : row),
        open,
        notify,
        () => lookup.promise,
      );
      const active = tool("exec", "current-run");
      receive(active);
      filtered = true;
      receive({ ...tool("crabbox_run", "old-run"), sessionId: "old" });
      const finish = () => receive({ ...active, data: { ...active.data, phase: "result" } });
      if (order === "after") {
        finish();
      }
      lookup.resolve({ session: { ...row, key: row.sessionKey } });
      await lookup.promise;
      if (order === "before") {
        finish();
      }
      filtered = false;
      expect(open).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(activityForSession(notify.mock.calls.at(-1)?.[0], row)).toMatchObject({
        name: "exec",
        state: "finished",
        sessionId: "current",
      });
    },
  );
  it("retains a candidate's terminal state when it finishes before placement verification", async () => {
    const { current, open, tool } = setup();
    const notify = vi.fn();
    const lookup = Promise.withResolvers<unknown>();
    const receive = watchCrabboxCalls(
      () => current,
      open,
      notify,
      () => lookup.promise,
    );
    const call = tool("exec");
    receive(call);
    receive({ ...call, data: { ...call.data, phase: "result", isError: true } });
    expect(notify).not.toHaveBeenCalled();
    lookup.resolve({
      session: {
        key: current.sessionKey,
        sessionId: "same",
        lifecycleRevision: "first",
        placement: { providerId: "crabbox", state: "active" },
      },
    });
    await lookup.promise;
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "exec", state: "failed" }),
    );
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("does not discard a pending current call when a later lookup rejects an old conversation", async () => {
    const { current, open, tool } = setup();
    const notify = vi.fn();
    const first = Promise.withResolvers<unknown>();
    const row = {
      session: {
        sessionId: "live",
        lifecycleRevision: "current",
        placement: { providerId: "crabbox", state: "active" },
      },
    };
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(row);
    const receive = watchCrabboxCalls(() => current, open, notify, read);
    receive({ ...tool("exec", "one"), sessionId: "live" });
    receive({ ...tool("crabbox_run", "two"), sessionId: "old" });
    await Promise.resolve();
    first.resolve(row);
    await first.promise;
    expect(open).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "exec", sessionId: "live" }),
    );
  });
  it("keeps tool status and dismissal isolated across a reset of the same conversation", () => {
    const { current, open, tool } = setup();
    let sessionId = "first";
    const notify = vi.fn();
    const receive = watchCrabboxCalls(() => ({ ...current, sessionId }), open, notify);
    const message = tool("crabbox");
    receive(message);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "first" }));
    sessionId = "second";
    receive({ ...message, data: { ...message.data, phase: "result" } });
    expect(notify).toHaveBeenCalledTimes(1);
    receive({ ...message, sessionId: "first" });
    expect(notify).toHaveBeenCalledTimes(1);
    receive(message);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "second" }));
    expect(open).toHaveBeenCalledTimes(2);
  });
  it("drops results and lookups from before an in-place reset", async () => {
    const { current, open, tool } = setup();
    const notify = vi.fn();
    const view = { ...current, sessionId: "same", lifecycleRevision: "before" };
    const lookup = vi.fn(async () => ({
      session: { ...view, placement: { providerId: "crabbox", state: "active" } },
    }));
    const receive = watchCrabboxCalls(() => view, open, notify, lookup);
    const first = tool("crabbox");
    receive(first);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ lifecycleRevision: "before" }),
    );
    view.lifecycleRevision = "next";
    receive({ ...first, data: { ...first.data, phase: "result" } });
    expect(notify).toHaveBeenCalledTimes(1);
    receive(tool("exec", "another"));
    view.lifecycleRevision = "after";
    await Promise.resolve();
    await Promise.resolve();
    expect(open).toHaveBeenCalledTimes(1);
    receive(first);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ lifecycleRevision: "after" }),
    );
    expect(open).toHaveBeenCalledTimes(2);
  });
  it("opens once per active run and respects manual dismissal during later tool calls", () => {
    const { current, receive, open, tool } = setup();
    current.placement = { providerId: "crabbox", state: "active" };
    receive(tool("exec"));
    receive(tool("exec"));
    receive(tool("read"));
    receive(tool("crabbox"));
    expect(open).toHaveBeenCalledExactlyOnceWith({
      sessionKey: current.sessionKey,
      agentId: "lab",
    });
    receive(tool("read", "b"));
    expect(open).toHaveBeenCalledTimes(2);
  });
  it("distinguishes real plugin tool starts from text, results, and unrelated tool names", () => {
    const { receive, open, tool } = setup();
    receive(tool("exec"));
    receive(tool("crabbox_not_a_tool"));
    receive({ ...tool("crabbox"), stream: "assistant" });
    receive({ ...tool("crabbox"), data: { name: "crabbox", phase: "result" } });
    expect(open).not.toHaveBeenCalled();
    receive(tool("crabbox_lease"));
    expect(open).toHaveBeenCalledTimes(1);
  });
  it.each(["desktop", "portal"])(
    "gives a newer %s presentation precedence over older pending runs",
    async (presentation) => {
      const { current, open, tool } = setup();
      const notify = vi.fn();
      const lookup = Promise.withResolvers<unknown>();
      const receive = watchCrabboxCalls(
        () => current,
        open,
        notify,
        () => lookup.promise,
      );
      receive(tool("exec", "pending"));
      receive(tool("crabbox", "presenting", { presentation }));
      lookup.resolve({
        session: {
          key: current.sessionKey,
          sessionId: "one",
          lifecycleRevision: "first",
          placement: { providerId: "crabbox", state: "active" },
        },
      });
      await lookup.promise;
      expect(open).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      receive(tool("crabbox_run", "pending"));
      expect(open).not.toHaveBeenCalled();
      receive(tool("crabbox_run", "new"));
      expect(open).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    { identity: { sessionId: "old" }, opens: 1 },
    { identity: { lifecycleRevision: "old" }, opens: 1 },
    { identity: { sessionId: "live", lifecycleRevision: "old" }, opens: 1 },
    { identity: { sessionId: "live" }, opens: 0 },
    { identity: { lifecycleRevision: "current" }, opens: 0 },
    { identity: { sessionId: "live", lifecycleRevision: "current" }, opens: 0 },
  ])(
    "checks a filtered conversation's presentation against its resolved identity: $identity",
    async ({ identity, opens }) => {
      const { current, open, tool } = setup();
      const lookup = Promise.withResolvers<unknown>();
      const notify = vi.fn();
      const receive = watchCrabboxCalls(
        () => current,
        open,
        notify,
        () => lookup.promise,
      );
      receive(tool("exec", "pending"));
      receive({ ...tool("crabbox", "other", { presentation: "desktop" }), ...identity });
      receive({ ...tool("portal", "retired"), sessionId: "stale" });
      lookup.resolve({
        session: {
          key: current.sessionKey,
          sessionId: "live",
          lifecycleRevision: "current",
          placement: { providerId: "crabbox", state: "active" },
        },
      });
      await lookup.promise;
      expect(open).toHaveBeenCalledTimes(opens);
      expect(notify).toHaveBeenCalledTimes(opens);
      receive({
        ...tool("exec", "pending"),
        data: { ...tool("exec", "pending").data, phase: "result" },
      });
      expect(notify).toHaveBeenCalledTimes(opens * 2);
      expect(open).toHaveBeenCalledTimes(opens);
    },
  );
  it.each([
    { owner: "current", opens: 0 },
    { owner: "retired", opens: 1 },
  ])(
    "holds subsequent starts in the run until the $owner presentation is checked",
    async ({ owner, opens }) => {
      const { current, open, tool } = setup();
      const notify = vi.fn();
      const lookup = Promise.withResolvers<unknown>();
      const read = vi.fn(() => lookup.promise);
      const receive = watchCrabboxCalls(() => current, open, notify, read);
      receive(tool("exec", "worker"));
      receive({ ...tool("crabbox", "desktop", { presentation: "desktop" }), sessionId: owner });
      receive(tool("crabbox_run", "worker"));
      receive(tool("crabbox", "worker"));
      expect(open).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      const row = {
        sessionId: "current",
        lifecycleRevision: "first",
        placement: { providerId: "crabbox", state: "active" },
      };
      lookup.resolve({ session: row });
      await lookup.promise;
      expect(read).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(opens);
      if (opens) {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ name: "crabbox", sessionId: "current" }),
        );
      } else {
        expect(notify).not.toHaveBeenCalled();
      }
      Object.assign(current, row);
      receive(tool("exec", "worker"));
      expect(open).toHaveBeenCalledTimes(opens);
    },
  );
  it.each([
    { owner: "retired", response: "stale", opens: 1 },
    { owner: "retired", response: "failed", opens: 1 },
    { owner: "current", response: "stale", opens: 0 },
    { owner: "current", response: "failed", opens: 0 },
  ])(
    "uses the restored roster before a $response lookup for the $owner session",
    async ({ owner, response, opens }) => {
      const { current, open, tool } = setup();
      const lookup = Promise.withResolvers<unknown>();
      const notify = vi.fn();
      const receive = watchCrabboxCalls(
        () => current,
        open,
        notify,
        () => lookup.promise,
      );
      receive(tool("exec", "worker"));
      receive({ ...tool("crabbox", "desktop", { presentation: "desktop" }), sessionId: owner });
      Object.assign(current, {
        sessionId: "current",
        lifecycleRevision: "new",
        placement: { providerId: "crabbox", state: "active" },
      });
      receive(tool("crabbox_run", "worker"));
      expect(open).toHaveBeenCalledTimes(opens);
      if (response === "failed") {
        lookup.reject(new Error("Unavailable"));
      } else {
        lookup.resolve({
          session: { sessionId: "retired", lifecycleRevision: "old", placement: current.placement },
        });
      }
      await lookup.promise.catch(() => undefined);
      await Promise.resolve();
      await Promise.resolve();
      receive(tool("read", "worker"));
      expect(open).toHaveBeenCalledTimes(opens);
      if (opens) {
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({ name: "crabbox_run", sessionId: "current" }),
        );
      }
    },
  );
  it.each(["current", "retired"])(
    "retains the focus claim beyond lookup settlement: %s",
    async (owner) => {
      for (const response of ["failed", "stale"]) {
        for (const restoreFirst of [true, false]) {
          const { current, open, tool } = setup();
          const lookup = Promise.withResolvers<unknown>();
          const receive = watchCrabboxCalls(
            () => current,
            open,
            undefined,
            () => lookup.promise,
          );
          receive(tool("exec", "worker"));
          receive({ ...tool("crabbox", "desktop", { presentation: "desktop" }), sessionId: owner });
          const restore = () =>
            Object.assign(current, {
              sessionId: "current",
              lifecycleRevision: "new",
              placement: { providerId: "crabbox", state: "active" },
            });
          if (restoreFirst) {
            restore();
          }
          if (response === "failed") {
            lookup.reject(new Error("Unavailable"));
          } else {
            lookup.resolve({
              session: {
                sessionId: "retired",
                lifecycleRevision: "old",
                placement: { providerId: "other", state: "idle" },
              },
            });
          }
          await lookup.promise.catch(() => undefined);
          await Promise.resolve();
          await Promise.resolve();
          if (!restoreFirst) {
            restore();
          }
          receive(tool("crabbox_run", "worker"));
          receive(tool("read", "worker"));
          expect(open).toHaveBeenCalledTimes(owner === "current" ? 0 : 1);
          receive(tool("exec", "new"));
          expect(open).toHaveBeenCalledTimes(owner === "current" ? 1 : 2);
        }
      }
    },
  );
  it("rejects a conflicting revision even while the roster lacks a session ID", () => {
    const { current, open, receive, tool } = setup();
    receive({ ...tool("portal"), sessionId: "previous", lifecycleRevision: "old" });
    Object.assign(current, { lifecycleRevision: "old" });
    receive(tool("crabbox"));
    expect(open).not.toHaveBeenCalled();
    Object.assign(current, { lifecycleRevision: "new" });
    receive(tool("crabbox"));
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("rechecks unresolved focus after an inactive lookup settles while off roster", async () => {
    const { current, open, tool } = setup();
    const first = Promise.withResolvers<unknown>();
    const read = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({
        session: {
          sessionId: "current",
          lifecycleRevision: "active",
          placement: { providerId: "crabbox", state: "active" },
        },
      });
    const notify = vi.fn();
    const receive = watchCrabboxCalls(() => current, open, notify, read);
    receive(tool("exec", "worker"));
    receive({ ...tool("crabbox", "desktop", { presentation: "desktop" }), sessionId: "current" });
    first.resolve({
      session: {
        sessionId: "retired",
        lifecycleRevision: "old",
        placement: { providerId: "other", state: "idle" },
      },
    });
    await first.promise;
    receive(tool("crabbox_run", "worker"));
    await Promise.resolve();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
  it("reports the next explicit call and completion after rejecting an old presentation", async () => {
    const { current, open, tool } = setup();
    const read = vi.fn(async () => ({
      session: {
        sessionId: "current",
        lifecycleRevision: "active",
        placement: { providerId: "crabbox", state: "active" },
      },
    }));
    const notify = vi.fn();
    const receive = watchCrabboxCalls(() => current, open, notify, read);
    receive(tool("exec", "worker"));
    receive({ ...tool("crabbox", "desktop", { presentation: "desktop" }), sessionId: "retired" });
    await Promise.resolve();
    await Promise.resolve();
    const next = tool("crabbox_run", "worker");
    receive(next);
    receive({ ...next, data: { ...next.data, phase: "result" } });
    expect(notify.mock.calls.map(([item]) => [item.name, item.state])).toEqual([
      ["exec", "running"],
      ["crabbox_run", "running"],
      ["crabbox_run", "finished"],
    ]);
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("does not steal focus from desktop or portal presentation", () => {
    const { current, receive, open, tool } = setup();
    current.placement = { providerId: "crabbox", state: "active" };
    for (const presentation of ["desktop", "portal"]) {
      receive(tool("crabbox", presentation, { action: "create", presentation }));
      receive(tool("exec", presentation));
    }
    expect(open).not.toHaveBeenCalled();
  });
  it("ignores other agents and conversations, background views, hidden events and inactive placements", () => {
    const { current, receive, open, tool } = setup();
    receive({ ...tool("crabbox"), sessionKey: "agent:lab:two" });
    receive({ ...tool("crabbox"), agentId: "other" });
    current.presented = false;
    receive(tool("crabbox"));
    current.presented = true;
    current.visible = false;
    receive(tool("crabbox"));
    current.visible = true;
    receive({ ...tool("crabbox"), data: { ...tool("crabbox").data, display: false } });
    for (const state of ["failed", "reclaimed", "local"]) {
      current.placement = { providerId: "crabbox", state };
      receive(tool("exec"));
    }
    current.placement = { providerId: "other", state: "active" };
    receive(tool("read"));
    expect(open).not.toHaveBeenCalled();
    receive(tool("crabbox"));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
it("accepts native tool items and ignores late results, without forwarding arguments or output", () => {
  const { current, tool } = setup();
  current.placement = { state: "active", providerId: "crabbox" };
  const notify = vi.fn(),
    open = vi.fn();
  const receive = watchCrabboxCalls(() => current, open, notify);
  receive(tool("exec", "turn", { text: "sensitive" }));
  const first = tool("exec", "turn");
  const second = tool("read", "turn");
  receive({ ...second, stream: "item", data: { ...second.data, kind: "tool" } });
  receive({ ...first, data: { ...first.data, phase: "result" } });
  expect(notify.mock.calls.map((x) => x[0].state)).toEqual(["running", "running"]);
  receive({
    ...second,
    data: { ...second.data, phase: "result", isError: true, output: "sensitive" },
  });
  expect(notify).toHaveBeenLastCalledWith({
    agentId: "lab",
    sessionKey: "agent:lab:one",
    name: "read",
    state: "failed",
  });
  expect(JSON.stringify(notify.mock.calls)).not.toContain("sensitive");
  expect(open).toHaveBeenCalledTimes(1);
});

it("resolves a filtered-out session once per run and drops a late result after navigation", async () => {
  const { current, open, tool } = setup();
  const read = vi.fn(async () => ({
    session: { sessionId: "one", placement: { providerId: "crabbox", state: "active" } },
  }));
  const receive = watchCrabboxCalls(() => current, open, undefined, read);
  receive(tool("exec"));
  receive(tool("read"));
  await Promise.resolve();
  await Promise.resolve();
  expect(read).toHaveBeenCalledExactlyOnceWith("agent:lab:one");
  expect(open).toHaveBeenCalledTimes(1);
  receive(tool("exec", "b"));
  current.sessionKey = "agent:lab:two";
  await Promise.resolve();
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
});
it("opens an off-roster panel but never reuses status without a matching session revision", async () => {
  const { current, open, tool } = setup();
  const notify = vi.fn();
  const row = {
    ...current,
    sessionId: "saved",
    lifecycleRevision: "before",
    placement: { providerId: "crabbox", state: "active" },
  };
  const read = vi.fn(async () => ({ session: row }));
  const receive = watchCrabboxCalls(() => current, open, notify, read);
  receive(tool("exec", "worker"));
  await Promise.resolve();
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
  expect(activityForSession(notify.mock.calls.at(-1)?.[0], current)).toBeUndefined();
  row.lifecycleRevision = "after";
  receive(tool("crabbox", "explicit"));
  expect(open).toHaveBeenCalledTimes(2);
  expect(activityForSession(notify.mock.calls.at(-1)?.[0], current)).toBeUndefined();
  const activity = { ...row, name: "exec", state: "running" as const };
  expect(activityForSession(activity, row)).toBe(activity);
  expect(activityForSession(activity, { ...row, lifecycleRevision: "new" })).toBeUndefined();
  expect(activityForSession(activity, current)).toBeUndefined();
});
it("finishes a looked-up call after the session returns to the roster without reopening it", async () => {
  const { current, open, tool } = setup();
  const notify = vi.fn();
  const worker = {
    ...current,
    sessionId: "same",
    lifecycleRevision: "original",
    placement: { providerId: "crabbox", state: "active" },
  };
  const receive = watchCrabboxCalls(
    () => current,
    open,
    notify,
    async () => ({ session: worker }),
  );
  const start = tool("exec");
  receive(start);
  await Promise.resolve();
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
  Object.assign(current, worker);
  receive({ ...start, data: { ...start.data, phase: "result" } });
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "finished", lifecycleRevision: "original" }),
  );
  receive(tool("read"));
  expect(open).toHaveBeenCalledTimes(1);
  Object.assign(current, { lifecycleRevision: "next" });
  receive(tool("read"));
  expect(open).toHaveBeenCalledTimes(2);
});
it("does not consult placement on explicit tool calls or when unneeded", () => {
  const { current, open, tool } = setup();
  const lookup = vi.fn();
  const receive = watchCrabboxCalls(() => current, open, undefined, lookup);
  receive(tool("crabbox"));
  current.placement = { providerId: "other", state: "active" };
  receive(tool("exec", "b"));
  expect(lookup).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
});
