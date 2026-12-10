import { expect, it, onTestFinished, vi } from "vitest";
// @vitest-environment node
import type { SessionsDeleteResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import { sessionRpcHarness, sessionRow, patchReceipt } from "./session-rpc.test-support.ts";

type RpcHandler = () => unknown;

function archiveRow(id: string, updatedAt: number, fields: Partial<GatewaySessionRow> = {}) {
  return sessionRow(id, { archived: false, updatedAt, ...fields });
}
function expectUnpinned(row: GatewaySessionRow | null | undefined, sessionId?: string) {
  expect(row).toMatchObject({ archived: true, pinned: false, ...(sessionId ? { sessionId } : {}) });
  expect(row?.pinnedAt).toBeUndefined();
}

function createMutationHarness(handlers: Record<string, RpcHandler>) {
  const harness = sessionRpcHarness({
    "sessions.list": () => sessionsResult([], 2),
    ...handlers,
    "sessions.subscribe": () => ({ subscribed: true }),
  });
  const { request, sessions } = harness;
  return {
    ...harness,
    expectPreviousConnection: () => {
      expect(sessions.state.error).toContain("completed on the previous connection");
      expect(
        request.mock.calls.filter(([method]) => method === "sessions.list").length,
      ).toBeGreaterThan(0);
    },
  };
}

function reconnectSameClient(publish: (connected: boolean) => void) {
  publish(false);
  publish(true);
}

function pendingCreation(handlers: Record<string, RpcHandler> = {}, observeCreated = false) {
  const createResponse = createDeferred<{ key: string }>();
  const harness = createMutationHarness({
    "sessions.create": () => createResponse.promise,
    ...handlers,
  });
  const created = vi.fn();
  if (observeCreated) {
    harness.sessions.subscribeCreated(created);
  }
  const operation = harness.sessions.create({ agentId: "main" });
  return { ...harness, createResponse, created, operation };
}

function archiveRows(
  sessions: ReturnType<typeof createMutationHarness>["sessions"],
  ...rows: Pick<GatewaySessionRow, "key" | "sessionId">[]
) {
  return sessions.patchMany(
    rows.map(({ key, sessionId }) => ({ key, agentId: "main", expectedSessionId: sessionId })),
    { archived: true },
  );
}

it.each(["none", "refused", "read"] as const)(
  "previews a held category batch and retains the correct placement (later move=%s)",
  async (laterMove) => {
    const rows = ["first", "second", "neighbor"].map((id) =>
      sessionRow(`dashboard:${id}`, {
        category: "Planning",
        updatedAt: 1,
        archived: false,
        agentId: "main",
      }),
    );
    const [first, second] = rows;
    const receipt = {
      outcomes: [
        { ok: true, key: first!.key, agentId: "main" },
        {
          ok: false,
          key: second!.key,
          agentId: "main",
          error: { code: "INVALID_REQUEST", message: "Refused" },
        },
      ],
    };
    const reply = createDeferred<typeof receipt>();
    const later = createDeferred<never>();
    let rejectRefresh = false;
    let readLaterMove = false;
    const { request, sessions } = sessionRpcHarness(
      {
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.list": () => {
          if (rejectRefresh) {
            throw new Error("Could not read sessions");
          }
          return readLaterMove
            ? sessionsResult(
                [{ ...first!, category: undefined, updatedAt: 3 }, second!, rows[2]!],
                3,
              )
            : sessionsResult(rows, 1);
        },
        "sessions.patchMany": () => reply.promise,
        "sessions.patch": () => later.promise,
      },
      createTestGatewayClient,
    );
    const query = { agentId: "main", source: "sidebar", rowMode: "sidebar", limit: 50 } as const;
    const list = sessions.observeList(query, () => {});
    onTestFinished(list.dispose);
    await sessions.refreshList(query);
    const targets = rows.slice(0, 2).map(({ key, sessionId }) => ({
      key,
      agentId: "main",
      expectedSessionId: sessionId,
    }));
    const patch = { category: "Launch review" };
    const categories = () =>
      sessions.listSnapshot(query).result?.sessions.map((row) => row.category);
    expect(categories()).toEqual(["Planning", "Planning", "Planning"]);
    const operation = sessions.patchMany(targets, patch, true);
    let next: ReturnType<typeof sessions.patch> | undefined;
    try {
      await waitForFast(() =>
        expect(request.mock.calls.some(([method]) => method === "sessions.patchMany")).toBe(true),
      );
      expect(categories()).toEqual(["Launch review", "Launch review", "Planning"]);
      if (laterMove === "refused") {
        next = sessions.patch(
          first!.key,
          { category: "Next" },
          { ...targets[0], deferListRefresh: true },
        );
        expect(categories()).toEqual(["Next", "Launch review", "Planning"]);
      } else if (laterMove === "read") {
        readLaterMove = true;
        await sessions.refreshList({ ...query, force: true });
      }
    } finally {
      reply.resolve(receipt);
      await operation;
    }
    if (next) {
      const rejected = expect(next).rejects.toThrow("Later move refused");
      expect(categories()).toEqual(["Next", "Planning", "Planning"]);
      later.reject(
        new GatewayRequestError({ code: "INVALID_REQUEST", message: "Later move refused" }),
      );
      await rejected;
    }
    const settled = [laterMove === "read" ? undefined : "Launch review", "Planning", "Planning"];
    expect(categories()).toEqual(settled);
    rejectRefresh = true;
    await sessions.reconcileMutation("main");
    expect(categories()).toEqual(settled);
  },
);

it.each(["none", "before acknowledgement"] as const)(
  "settles only accepted archives after an intervening read: %s",
  async (interveningRead) => {
    const rows = ["accepted", "rejected"].map((id) => ({
      key: `agent:main:batch-${id}`,
      sessionId: id,
      kind: "direct" as const,
      archived: false,
    }));
    const result = {
      outcomes: [
        { ok: true, key: rows[0]!.key, agentId: "main" },
        {
          ok: false,
          key: rows[1]!.key,
          error: { code: "UNAVAILABLE", message: "Cleanup failed" },
        },
      ],
    };
    const response = createDeferred<typeof result>();
    let failReadback = false;
    const { sessions } = createMutationHarness({
      "sessions.list": () => {
        if (failReadback) {
          throw new Error("Archive list refresh unavailable");
        }
        return sessionsResult(
          rows.map((row) => ({ ...row })),
          1,
        );
      },
      "sessions.patchMany": () => response.promise,
    });
    let archive: ReturnType<typeof sessions.patchMany> | undefined;
    let reading: ReturnType<typeof sessions.refresh> | undefined;
    const archived = () => sessions.state.result?.sessions.map((row) => row.archived);
    const visibility = () => rows.map((row) => sessions.archiveVisibility(row.key));
    try {
      await sessions.refresh();
      const finishes = rows.map((row) => sessions.beginArchive(row.key, row.sessionId));
      archive = archiveRows(sessions, ...rows);
      if (interveningRead !== "none") {
        reading = sessions.refresh({ force: true });
        await reading;
        expect(archived()).toEqual([false, false]);
      }
      response.resolve(result);
      await expect(archive).resolves.toEqual(result);
      await reading;
      failReadback = true;
      await expect(sessions.reconcileMutation("main")).resolves.toEqual({
        status: "failed",
        error: "Archive list refresh unavailable",
      });
      expect(sessions.state.error).toContain("Archive list refresh unavailable");
      expect(archived()).toEqual([true, false]);
      expect(sessions.state.result?.sessions[0]?.archivedAt).toBeUndefined();
      expect(visibility()).toEqual(["pending", "pending"]);
      finishes.forEach((finish) => finish?.());
      expect(visibility()).toEqual(["archived", undefined]);
      failReadback = false;
      await sessions.refresh({ force: true });
      expect(archived()).toEqual([false, false]);
      expect(visibility()).toEqual([undefined, undefined]);
    } finally {
      sessions.dispose();
      response.resolve(result);
      await Promise.allSettled([archive, reading]);
    }
  },
);

it.each([
  { readUpdatedAt: 30, archived: true },
  { readUpdatedAt: 40, archived: false },
])(
  "reconciles archive ack after read at $readUpdatedAt and failed readback",
  async ({ readUpdatedAt, archived }) => {
    const row = archiveRow("archive-equal-time", 30);
    // The stored future timestamp survives the archive's earlier wall-clock time.
    const result = patchReceipt(
      row.key,
      {
        sessionId: row.sessionId,
        updatedAt: 30,
        archivedAt: 20,
        archiveReason: "manual",
      },
      "(multiple)",
    );
    const response = createDeferred<typeof result>();
    let listCalls = 0;
    let failReadback = false;
    const { sessions } = createMutationHarness({
      "sessions.list": () => {
        listCalls += 1;
        if (failReadback) {
          throw new Error("Archive list refresh unavailable");
        }
        return sessionsResult(
          [{ ...row, updatedAt: listCalls === 1 ? row.updatedAt : readUpdatedAt }],
          listCalls,
        );
      },
      "sessions.patch": () => response.promise,
    });
    let archive: ReturnType<typeof sessions.patch> | undefined;
    let finishArchive: (() => void) | null = null;
    try {
      await sessions.refresh({ force: true });
      finishArchive = sessions.beginArchive(row.key, row.sessionId);
      expect(finishArchive).not.toBeNull();
      archive = sessions.patch(
        row.key,
        { archived: true },
        { agentId: "main", expectedSessionId: row.sessionId },
      );
      await sessions.refresh({ force: true });
      expect(sessions.state.result?.sessions[0]).toMatchObject({
        archived: false,
        updatedAt: readUpdatedAt,
      });
      failReadback = true;
      response.resolve(result);
      await expect(archive).resolves.toEqual(result);
      expect(sessions.state.error).toContain("Archive list refresh unavailable");
      expect(sessions.state.result?.sessions[0]).toMatchObject({ archived });
      expect(sessions.state.result?.sessions[0]?.archivedAt).toBe(archived ? 20 : undefined);
      finishArchive?.();
      expect(sessions.archiveVisibility(row.key)).toBe(archived ? "archived" : undefined);
    } finally {
      finishArchive?.();
      sessions.dispose();
      response.resolve(result);
      await archive;
    }
  },
);

it("confirms a replacement archive held only by a row observer", async () => {
  const previous = archiveRow("archive-successor", 10, { sessionId: "archive-previous" });
  let rows = [previous];
  const { sessions, client } = createMutationHarness({
    "sessions.list": () => sessionsResult(rows, 1),
    "sessions.describe": () => ({
      session: { ...previous, sessionId: "archive-successor", updatedAt: 30 },
    }),
    "sessions.patchMany": () => ({
      outcomes: [{ ok: true, key: previous.key, agentId: "main" }],
    }),
  });
  const target = { key: previous.key, agentId: "main" };
  await sessions.refresh({ force: true, archivedFilter: "all" });
  await archiveRows(sessions, previous);
  expect(sessions.archiveVisibility(previous.key)).toBe("archived");
  rows = [];
  await sessions.refresh({ force: true, archivedFilter: "all" });
  rows = [{ ...previous, sessionId: "archive-successor", updatedAt: 30 }];
  // The canonical list owns incarnation admission; a descriptor cannot replace it.
  expect(
    (await sessions.list({ agentId: "main", archivedFilter: "all" }))?.sessions[0]?.sessionId,
  ).toBe("archive-successor");
  rows = [];
  const observer = sessions.observeRow(target, () => {});
  expect(observer.row).toBeNull();
  const reconcile = observer.captureReconcile();
  const described = await client.request<{ session: typeof previous }>("sessions.describe", target);
  expect(reconcile(described.session)).toMatchObject({
    status: "current",
    row: { sessionId: "archive-successor" },
  });
  expect(observer.row?.sessionId).toBe("archive-successor");
  expect(sessions.archiveVisibility(previous.key)).toBeUndefined();

  await archiveRows(sessions, { ...previous, sessionId: "archive-successor" });
  expect(observer.row?.archived).toBe(true);
  expect(sessions.archiveVisibility(previous.key)).toBe("archived");
});

it("retires an archived descriptor on canonical succession", async () => {
  const row = archiveRow("archive-read-fence", 10, { pinned: true, pinnedAt: 10 });
  const result = { outcomes: [{ ok: true, key: row.key, agentId: "main" }] };
  const response = createDeferred<typeof result>();
  const readResponse = createDeferred<typeof row | null>();
  let listCalls = 0;
  const { sessions } = createMutationHarness({
    "sessions.list": async () => {
      if (++listCalls === 1) {
        return sessionsResult([{ ...row }], 10);
      }
      const next = await readResponse.promise;
      return sessionsResult(next ? [next] : [], 30);
    },
    "sessions.patchMany": () => response.promise,
  });
  const target = { key: row.key, agentId: "main" };
  let archive: ReturnType<typeof sessions.patchMany> | undefined;
  let reading: Promise<unknown> | undefined;
  try {
    await sessions.refresh({ force: true });
    expect(sessions.state.result?.sessions[0]).toMatchObject({ pinned: true, pinnedAt: 10 });
    archive = archiveRows(sessions, row);
    const observer = sessions.observeRow(target, () => {});
    reading = sessions.refresh({ force: true });
    response.resolve(result);
    await expect(archive).resolves.toEqual(result);
    expectUnpinned(observer.row);
    readResponse.resolve({ ...row, sessionId: "successor", updatedAt: 30, pinnedAt: 30 });
    await reading;
    expect(observer.isCurrent()).toBe(false);
    expect(observer.row).toBeNull();
    expect(sessions.state.result?.sessions[0]).toMatchObject({
      sessionId: "successor",
      archived: false,
      pinned: true,
      pinnedAt: 30,
    });
  } finally {
    sessions.dispose();
    response.resolve(result);
    readResponse.resolve(null);
    await Promise.allSettled([archive, reading]);
  }
});

it("retains archive fields when an invalidated descriptor refresh fails", async () => {
  vi.useFakeTimers();
  const row = archiveRow("invalidated-archive", 10, { pinned: true, pinnedAt: 10 });
  const unrelated = { ...row, key: "agent:main:unrelated", sessionId: "unrelated" };
  const target = { key: row.key, agentId: "main" };
  const result = { outcomes: [{ ok: true, ...target }] };
  const response = createDeferred<typeof result>();
  const readResponse = createDeferred<{ session: typeof row | null }>();
  const describeDispatched = createDeferred();
  const { sessions, client, changed } = createMutationHarness({
    "sessions.list": () => sessionsResult([{ ...row }, { ...unrelated }], 10),
    "sessions.patchMany": () => response.promise,
    "sessions.describe": () => {
      describeDispatched.resolve();
      return readResponse.promise;
    },
  });
  let reading: Promise<unknown> | undefined;
  let archive: ReturnType<typeof sessions.patchMany> | undefined;
  const invalidated = vi.fn(() => {
    const reconcile = observer.captureReconcile();
    reading = client
      .request<{ session: typeof row | null }>("sessions.describe", target)
      .then((value) => reconcile(value.session ?? undefined))
      .catch((error: unknown) => error);
  });
  const observer = sessions.observeRow(target, () => {}, { onInvalidate: invalidated });
  const otherObserver = sessions.observeRow({ key: unrelated.key, agentId: "main" }, () => {});
  try {
    await sessions.refresh({ force: true });
    expect(observer.row).toMatchObject(row);
    archive = archiveRows(sessions, row);
    changed({ ...target, sessionKey: row.key, sessionId: row.sessionId, reason: "patch" });
    await describeDispatched.promise;
    expect(observer.row).toMatchObject(row);

    response.resolve(result);
    await expect(archive).resolves.toEqual(result);
    expectUnpinned(sessions.state.result?.sessions[0], row.sessionId);
    expect(sessions.archiveVisibility(row.key)).toBe("archived");
    readResponse.reject(new Error("Descriptor refresh unavailable"));
    await expect(reading).resolves.toMatchObject({ message: "Descriptor refresh unavailable" });
    expect(otherObserver.row).toMatchObject(unrelated);
    expect(observer.isCurrent()).toBe(true);
    expectUnpinned(observer.row, row.sessionId);
  } finally {
    try {
      sessions.dispose();
      response.resolve(result);
      readResponse.resolve({ session: row });
      await Promise.allSettled([archive, reading]);
    } finally {
      vi.useRealTimers();
    }
  }
});

it("retires archive progress without letting old completion clear a retry", async () => {
  const key = "agent:main:archive-retry";
  const sessionId = "archive-retry";
  const { publish, sessions, changed } = createMutationHarness({
    "sessions.list": () => sessionsResult([{ key, sessionId, kind: "direct" }], 1),
  });
  await sessions.refresh();
  const finishPrevious = sessions.beginArchive(key, sessionId);
  expect(finishPrevious).not.toBeNull();
  expect(sessions.archiveVisibility(key)).toBe("pending");
  expect(sessions.beginArchive(key, sessionId)).toBeNull();

  changed({ key, sessionKey: key, archived: false, reason: "update" });
  expect(sessions.archiveVisibility(key)).toBe("pending");
  publish(false);
  expect(sessions.archiveVisibility(key)).toBeUndefined();
  publish(true);
  await waitForFast(() => expect(sessions.state.result).not.toBeNull());
  const finishRetry = sessions.beginArchive(key, sessionId);
  expect(finishRetry).not.toBeNull();
  finishPrevious?.();
  expect(sessions.archiveVisibility(key)).toBe("pending");
  changed({
    key,
    sessionKey: key,
    sessionId,
    archived: true,
    archivedAt: 2,
    reason: "patch",
  });
  expect(sessions.archiveVisibility(key)).toBe("archived");
  finishRetry?.();
  expect(sessions.archiveVisibility(key)).toBe("archived");
});

it.each(["before-response", "after-response"] as const)(
  "retains a create without stale publication after reconnect %s",
  async (reconnectOrder) => {
    const { publish, expectPreviousConnection, createResponse, created, operation } =
      pendingCreation({}, true);
    if (reconnectOrder === "before-response") {
      reconnectSameClient(publish);
      createResponse.resolve({ key: "agent:main:stale" });
    } else {
      // Resolving queues the RPC continuation; retire its epoch before that microtask runs.
      createResponse.resolve({ key: "agent:main:stale" });
      reconnectSameClient(publish);
    }

    await expect(operation).resolves.toBe("agent:main:stale");
    expect(created).not.toHaveBeenCalled();
    expectPreviousConnection();
  },
);

it("reports both confirmed completion and replacement refresh failure", async () => {
  let failRefresh = false;
  const { publish, sessions, createResponse, operation } = pendingCreation({
    "sessions.list": () => {
      if (failRefresh) {
        throw new Error("replacement roster unavailable");
      }
      return sessionsResult([], 1);
    },
  });

  reconnectSameClient(publish);
  await waitForFast(() => expect(sessions.state.result).not.toBeNull());
  failRefresh = true;
  createResponse.resolve({ key: "agent:main:refresh-failed" });

  await expect(operation).resolves.toBe("agent:main:refresh-failed");
  expect(sessions.state.error).toContain("completed on the previous connection");
  expect(sessions.state.error).toContain("replacement roster unavailable");
});

it("revalidates the same-client owner after replacement reconciliation", async () => {
  const reconciliation = createDeferred<ReturnType<typeof sessionsResult>>();
  let listCalls = 0;
  const { publish, request, sessions, createResponse, created, operation } = pendingCreation(
    {
      "sessions.list": () => {
        listCalls += 1;
        return listCalls === 2 ? reconciliation.promise : sessionsResult([], listCalls);
      },
    },
    true,
  );
  reconnectSameClient(publish);
  await waitForFast(() => expect(listCalls).toBe(1));
  createResponse.resolve({ key: "agent:main:stale-owner" });
  await waitForFast(() => expect(listCalls).toBe(2));
  publish(false);
  publish(true, { request } as unknown as GatewayBrowserClient);
  reconciliation.resolve(sessionsResult([], 2));

  await expect(operation).resolves.toBeNull();
  expect(created).not.toHaveBeenCalled();
  expect(sessions.state.error).toBeNull();
});

it("keeps a rejected create uncertain across a same-client reconnect", async () => {
  const { publish, sessions, createResponse, operation } = pendingCreation();
  reconnectSameClient(publish);
  createResponse.reject(new Error("transport closed before response"));

  await expect(operation).resolves.toBeNull();
  expect(sessions.state.error).toBeNull();
});

it.each(["delete", "deleteMany"] as const)(
  "retains a confirmed %s without stale publication after reconnect",
  async (operationName) => {
    const deleteResponse = createDeferred<SessionsDeleteResult>();
    const deleteDispatched = createDeferred();
    const { publish, expectPreviousConnection, sessions } = createMutationHarness({
      "sessions.delete": () => {
        deleteDispatched.resolve();
        return deleteResponse.promise;
      },
    });
    const key = "agent:main:deleted-on-previous-connection";

    const operation =
      operationName === "delete" ? sessions.delete(key) : sessions.deleteMany([{ key }]);
    await deleteDispatched.promise;
    reconnectSameClient(publish);
    const worktreePreserved = {
      id: "wt-busy",
      branch: "openclaw/busy",
      path: "/worktrees/busy",
      reason: "busy" as const,
    };
    deleteResponse.resolve({
      ok: true,
      key,
      deleted: true,
      archived: [],
      worktreePreserved,
    });

    await expect(operation).resolves.toEqual(
      operationName === "delete"
        ? { deleted: true, worktreePreserved }
        : { deleted: [key], errors: [], preservedWorktrees: [worktreePreserved] },
    );
    expect(sessions.state.deletedSessions).toEqual([]);
    expectPreviousConnection();
  },
);

it.each(["no-op", "transport rejection"] as const)(
  "keeps earlier confirmed batch deletions when a later %s follows reconnect",
  async (laterOutcome) => {
    const laterDelete = createDeferred<{ deleted: boolean }>();
    const error = new Error("transport closed before response");
    let deleteCalls = 0;
    const { publish, sessions } = createMutationHarness({
      "sessions.delete": () => {
        deleteCalls += 1;
        return deleteCalls === 1 ? { deleted: true } : laterDelete.promise;
      },
    });

    const operation = sessions.deleteMany([
      { key: "agent:main:confirmed" },
      { key: "agent:main:unchanged" },
    ]);
    await waitForFast(() => expect(deleteCalls).toBe(2));
    reconnectSameClient(publish);
    if (laterOutcome === "no-op") {
      laterDelete.resolve({ deleted: false });
    } else {
      laterDelete.reject(error);
    }

    await expect(operation).resolves.toEqual({
      deleted: ["agent:main:confirmed"],
      errors: laterOutcome === "no-op" ? [] : [{ target: { key: "agent:main:unchanged" }, error }],
      preservedWorktrees: [],
    });
    expect(sessions.state.deletedSessions).toEqual([]);
    expect(sessions.state.error).toContain("completed on the previous connection");
  },
);
