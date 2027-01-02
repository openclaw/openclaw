// @vitest-environment node
import { setImmediate as flushRead } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewayDeferredIntent } from "../../app/gateway.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import { patchReceipt, sessionRow, sessionRpcHarness } from "./session-rpc.test-support.ts";

const initial = sessionRow("category-test", {
  sessionId: "category-incarnation",
  updatedAt: 1,
  category: "Alpha",
});
const preview = { key: initial.key, agentId: "main", sessionId: initial.sessionId };
const result = (overrides: Partial<GatewaySessionRow>, ts = 2) =>
  sessionsResult([{ ...initial, ...overrides }], ts);
const receipt = (overrides: Partial<GatewaySessionRow>, updatedAt = 2) =>
  patchReceipt(initial.key, { ...initial, updatedAt, ...overrides }, "");
function setup(readList?: (params: unknown) => Promise<ReturnType<typeof sessionsResult>>) {
  const replies = [createDeferred<unknown>(), createDeferred<unknown>()];
  const list = createDeferred<ReturnType<typeof sessionsResult>>();
  const listStarted = createDeferred();
  const describeSession = vi.fn(async (): Promise<unknown> => ({ session: null }));
  let reads = 0;
  let writes = 0;
  const harness = sessionRpcHarness(
    {
      "sessions.subscribe": () => ({ subscribed: true }),
      "sessions.describe": () => describeSession(),
      "sessions.patch": () => replies[writes++]!.promise,
      "sessions.list": (params) => {
        if (readList) {
          return readList(params);
        }
        if (++reads === 1) {
          return result({}, 1);
        }
        listStarted.resolve();
        return list.promise;
      },
    },
    createTestGatewayClient,
  );
  const { sessions } = harness;
  const confirm = (index: number, category: string | undefined, updatedAt = index + 2) =>
    replies[index]!.resolve(receipt({ category }, updatedAt));
  return {
    ...harness,
    replies,
    describe: describeSession,
    list,
    listStarted,
    confirm,
    row: () => sessions.state.result?.sessions[0],
    category: () => sessions.state.result?.sessions[0]?.category,
    move: (category: string | null, previewPinnedMove = false) =>
      sessions.patch(
        initial.key,
        { category },
        {
          ...options,
          deferListRefresh: true,
          ...(previewPinnedMove ? { previewPinnedMove: true as const } : {}),
        },
      ),
    categoryEvent: (category: string, updatedAt: number) => {
      const session = { ...initial, category, updatedAt, archived: false };
      harness.changed({ ...session, sessionKey: initial.key, reason: "patch", session });
    },
  };
}

const options = { agentId: "main", expectedSessionId: initial.sessionId };

describe("session category mutations", () => {
  let h: ReturnType<typeof setup>;
  beforeEach(async () => {
    h = setup();
    await h.sessions.refresh({ agentId: "main", force: true });
  });

  it.each([false, true])(
    "settles a cleared category before its list refresh (pin=%s)",
    async (pin) => {
      const changes = { category: null, ...(pin ? { pinned: true } : {}) };
      const pending = h.sessions.patch(initial.key, changes, {
        ...options,
        ...(pin ? { previewPinnedMove: true as const } : {}),
      });
      if (pin) {
        expect(h.row()).toMatchObject({ pinned: true });
      }
      expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(pin);
      expect(h.category()).toBeUndefined();
      h.replies[0]!.resolve(
        receipt({ category: undefined, ...(pin ? { pinnedAt: 7 } : {}) }, pin ? 7 : 2),
      );
      await h.listStarted.promise;
      expect(h.category()).toBeUndefined();
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
      if (pin) {
        expect(h.row()).toMatchObject({ pinned: true, pinnedAt: 7 });
        h.list.resolve(result({ category: undefined, pinned: true, pinnedAt: 7, updatedAt: 7 }, 7));
      } else {
        h.list.reject(new Error("injected list failure"));
        await h.list.promise.catch(() => undefined);
        await flushRead();
        expect(h.category()).toBeUndefined();
        expect(h.sessions.state.error).toContain("The move was saved");
        expect(h.sessions.state.error).toContain("injected list failure");
      }
    },
  );

  it("keeps the latest A→B→A intent through out-of-order receipts and stale events", async () => {
    const first = h.move("Beta");
    const second = h.move("Alpha");
    expect(h.category()).toBe("Alpha");
    h.confirm(1, "Alpha", 3);
    await second;
    h.confirm(0, "Beta", 2);
    await first;
    expect(h.category()).toBe("Alpha");
    h.categoryEvent("Beta", 2);
    expect(h.category()).toBe("Alpha");
    h.categoryEvent("External", 9);
    expect(h.category()).toBe("External");
  });

  it.each([
    [1, null, "INVALID_REQUEST", "move rejected", "Beta"],
    [0, "Gamma", "FORBIDDEN", "first denied", "Gamma"],
  ] as const)(
    "rolls back only rejected intent %i",
    async (rejected, newest, code, message, kept) => {
      const moves = [h.move("Beta", true), h.move(newest, true)];
      expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(true);
      if (rejected === 1) {
        h.confirm(0, "Beta");
        await moves[0];
        expect(h.category()).toBeUndefined();
        expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(true);
      }
      h.replies[rejected]!.reject(new GatewayRequestError({ code, message }));
      await expect(moves[rejected]).rejects.toThrow(message);
      expect(h.category()).toBe(kept);
      if (rejected === 0) {
        expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(true);
        h.confirm(1, "Gamma");
        await moves[1];
        expect(h.category()).toBe("Gamma");
      }
      expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
    },
  );
  it.each(["Alpha", "Beta"])(
    "finishes a move whose answer was lost while the chat is saved in %s",
    async (saved) => {
      h.describe.mockResolvedValue({ session: { ...initial, category: saved } });
      const pending = h.move("Beta");
      h.replies[0]!.reject(new Error("answer lost"));
      h.confirm(1, "Beta");
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(h.category()).toBe("Beta");
      expect(h.sessions.state.error).toBeNull();
      expect(h.request).toHaveBeenLastCalledWith(
        "sessions.patch",
        expect.objectContaining({ category: "Beta", expectedCategory: saved }),
      );
    },
  );

  it("does not overwrite a move someone else made while the answer was lost", async () => {
    h.describe.mockResolvedValue({ session: { ...initial, category: "Gamma" } });
    const pending = h.move("Beta", true);
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(true);
    expect(
      h.sessions.sidebarPinnedMovePreview({ ...preview, sessionId: "replacement-incarnation" }),
    ).toBe(false);
    h.replies[0]!.reject(new Error("answer lost"));
    await expect(pending).rejects.toThrow("Couldn’t move the session. Try again. answer lost");
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
    h.categoryEvent("Gamma", 9);
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
    expect(h.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(1);
  });

  it("retires a pending pinned move preview immediately on demand", async () => {
    const pending = h.move("Beta", true);
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(true);
    h.sessions.retirePinnedMovePreview(initial.key, "main");
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
    h.confirm(0, "Beta");
    await pending;
    expect(h.sessions.sidebarPinnedMovePreview(preview)).toBe(false);
  });

  it("does not repeat a lost move after the person chose another group", async () => {
    const first = h.move("Beta");
    const second = h.move("Gamma");
    h.replies[0]!.reject(new Error("answer lost"));
    await expect(first).resolves.toBeNull();
    expect(h.sessions.state.error).toBeNull();
    h.confirm(1, "Gamma");
    await second;
    expect(h.category()).toBe("Gamma");
    expect(h.describe).not.toHaveBeenCalled();
  });

  describe("after the connection drops", () => {
    const drop = async () => {
      const queue: ApplicationGatewayDeferredIntent[] = [];
      Object.assign(h.gateway, {
        defer: (intent: ApplicationGatewayDeferredIntent) => queue.push(intent) > 0,
      });
      const onConfirmed = vi.fn();
      const pending = h.sessions.patch(
        initial.key,
        { category: "Beta" },
        { ...options, deferListRefresh: true, onConfirmed },
      );
      h.publish(false);
      h.replies[0]!.reject(new Error("connection lost"));
      await expect(pending).resolves.toBeNull();
      h.publish(true);
      expect(queue).toHaveLength(1);
      return { queue, onConfirmed };
    };

    it.each(["Alpha", "Beta"])(
      "finishes the move and its follow-up when the chat is saved in %s",
      async (saved) => {
        const { queue, onConfirmed } = await drop();
        h.describe.mockResolvedValue({ session: { ...initial, category: saved } });
        h.confirm(1, "Beta");
        await queue[0]!.run(h.client);
        expect(onConfirmed).toHaveBeenCalledOnce();
        expect(h.request).toHaveBeenCalledWith(
          "sessions.patch",
          expect.objectContaining({ category: "Beta", expectedCategory: saved }),
        );
      },
    );

    it("lets a newer move win over the check, even if the connection drops again", async () => {
      const { queue } = await drop();
      const read = createDeferred<unknown>();
      h.describe.mockReturnValue(read.promise);
      const finishing = queue[0]!.run(h.client);
      const newer = h.move("Gamma");
      h.confirm(1, "Gamma");
      await newer;
      h.publish(false);
      read.reject(new Error("connection lost"));
      await finishing;
      expect(queue).toHaveLength(1);
      expect(h.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
        2,
      );
    });
  });

  it("does not take over a hidden parent that changed after the first request", async () => {
    const hidden = { ...initial, sidebarParentHidden: true };
    h.sessions.dispose();
    h = setup(async () => sessionsResult([hidden], 1));
    await h.sessions.refresh({ agentId: "main", force: true });
    h.describe.mockResolvedValue({ session: { ...hidden, updatedAt: 9 } });
    h.replies[0]!.reject(new Error("answer lost"));
    h.confirm(1, "Alpha");
    await h.sessions
      .patch(initial.key, { sidebarRoot: true }, { ...options, deferListRefresh: true })
      .catch(() => undefined);
    const patches = h.request.mock.calls.filter(([method]) => method === "sessions.patch");
    expect(patches.map(([, params]) => params)).not.toContainEqual(
      expect.objectContaining({ expectedSidebarParentKey: { hiddenAt: 9 } }),
    );
  });

  it("keeps the place a drag started from when it is sent again", async () => {
    h.describe.mockResolvedValue({ session: initial });
    h.replies[0]!.reject(new Error("answer lost"));
    h.confirm(1, "Beta");
    await h.sessions.patch(
      initial.key,
      { category: "Beta", expectedCategory: "Before the drag" },
      { ...options, deferListRefresh: true },
    );
    const patches = h.request.mock.calls.filter(([method]) => method === "sessions.patch");
    expect(patches).toHaveLength(2);
    expect(patches[1]?.[1]).toMatchObject({
      category: "Beta",
      expectedCategory: "Before the drag",
    });
  });

  it.each(["session", "connection"])(
    "retires placement intent when its %s is replaced",
    async (owner) => {
      const pending = h.move("Beta");
      if (owner === "session") {
        const reading = h.sessions.refresh({ agentId: "main", force: true });
        h.list.resolve(
          result({ sessionId: "replacement", category: "Replacement", updatedAt: 9 }, 9),
        );
        await reading;
      } else {
        h.publish(false, null);
      }
      h.confirm(0, "Beta");
      if (owner === "session") {
        await pending;
        expect(h.category()).toBe("Replacement");
      } else {
        await expect(pending).resolves.toBeNull();
        expect(h.sessions.state.error).toBeNull();
      }
    },
  );
});

it.each(["different", "returned"] as const)(
  "does not publish an old scoped category refresh failure into the %s foreground",
  async (selection) => {
    const oldRead = createDeferred<ReturnType<typeof sessionsResult>>();
    let committed = false;
    let scopedReads = 0;
    const writer = { ...initial, key: "agent:writer:main", sessionId: "writer" };
    const { sessions, confirm } = setup(async (raw) => {
      if ((raw as { agentId?: string }).agentId === "writer") {
        return sessionsResult([writer], 3);
      }
      if (committed && ++scopedReads === 1) {
        return oldRead.promise;
      }
      return result({ category: committed ? "External" : "Alpha" }, 4);
    });
    await sessions.refresh({ agentId: "main", force: true });
    const move = sessions.patch(initial.key, { category: "Beta" }, options);
    await sessions.refresh({ agentId: "writer", force: true });
    committed = true;
    confirm(0, "Beta");
    await move;
    await vi.waitFor(() => expect(scopedReads).toBe(1));
    if (selection === "returned") {
      await sessions.refresh({ agentId: "main", force: true });
    }
    oldRead.reject(new Error("old agent read failed"));
    await flushRead();
    expect(sessions.state).toMatchObject({
      agentId: selection === "returned" ? "main" : "writer",
      error: null,
    });
  },
);
