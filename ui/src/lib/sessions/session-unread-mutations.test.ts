// @vitest-environment node
import { expect, it } from "vitest";
import type { SessionsPatchManyResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import { sessionRpcHarness, patchReceipt } from "./session-rpc.test-support.ts";

const key = "agent:main:unread-contract";
const sessionId = `${key}:session`;
const receipt = (entry: Partial<GatewaySessionRow> = { updatedAt: 3, lastReadAt: 3 }) =>
  patchReceipt(key, { sessionId, ...entry }, "");
function rowUnread(result: SessionsListResult | null): boolean {
  const row = result?.sessions.find((candidate) => candidate.key === key);
  expect(row).toBeDefined();
  return row?.unread === true;
}

async function unreadHarness() {
  let listTs = 0;
  const response = createDeferred<unknown>();
  const requestStarted = createDeferred();
  const server = { unread: true };
  const harness = sessionRpcHarness({
    "sessions.patch": () => {
      requestStarted.resolve();
      return response.promise;
    },
    "sessions.list": () =>
      sessionsResult(
        [
          {
            key,
            sessionId,
            kind: "direct",
            updatedAt: 1,
            unread: server.unread,
            agentStatus: server.unread
              ? { note: "Synthetic attention", expiresAt: Number.MAX_SAFE_INTEGER }
              : undefined,
          },
        ],
        ++listTs,
      ),
    "sessions.subscribe": () => ({ subscribed: true }),
  });
  await harness.sessions.refresh({ force: true });
  return { ...harness, requestStarted, response, server };
}

it("clears unread before the request settles and rolls a rejection back", async () => {
  const { sessions, requestStarted, response } = await unreadHarness();
  const operation = sessions.patch(key, { unread: false }, { deferListRefresh: true });
  const rejected = expect(operation).rejects.toThrow("read rejected");
  const unreadWhilePending = rowUnread(sessions.state.result);

  await requestStarted.promise;
  response.reject(new Error("read rejected"));
  await rejected;
  expect(unreadWhilePending).toBe(false);
  expect(rowUnread(sessions.state.result)).toBe(true);
});

it("settles a read receipt without reloading and retains it through stale events and reads", async () => {
  const { sessions, changed, request, response, server } = await unreadHarness();
  const operation = sessions.patch(key, { unread: false });
  expect(request).toHaveBeenCalledWith("sessions.patch", { key, unread: false });
  expect(rowUnread(sessions.state.result)).toBe(false);

  changed({
    key,
    sessionId,
    kind: "direct",
    reason: "send",
    sessionKey: key,
    unread: true,
    updatedAt: 2,
  });
  expect(rowUnread(sessions.state.result)).toBe(false);

  await sessions.refresh({ force: true });
  expect(rowUnread(sessions.state.result)).toBe(false);

  server.unread = false;
  response.resolve(receipt());
  await expect(operation).resolves.toBeTruthy();
  expect(rowUnread(sessions.state.result)).toBe(false);
  expect(sessions.state.result?.sessions[0]?.agentStatus).toBeUndefined();
  expect(request.mock.calls.filter(([method]) => method === "sessions.list")).toHaveLength(2);
});

it.each([
  [
    "newer manual marker",
    {
      markedUnreadAt: 99,
      updatedAt: 99,
      agentStatus: { note: "New attention", expiresAt: Number.MAX_SAFE_INTEGER },
    },
  ],
  [
    "activity after another reader cleared the marker",
    { createdAt: 1, lastReadAt: 50, lastActivityAt: 100, updatedAt: 100 },
  ],
] as const)(
  "restores unread after a stale acknowledgement: %s",
  async (_name, entry: Partial<GatewaySessionRow>) => {
    const { sessions, response, request } = await unreadHarness();
    const operation = sessions.patch(
      key,
      { unread: false },
      { expectedMarkedUnreadAt: 41, deferListRefresh: true },
    );
    expect(rowUnread(sessions.state.result)).toBe(false);
    expect(request).toHaveBeenCalledWith("sessions.patch", {
      key,
      unread: false,
      expectedMarkedUnreadAt: 41,
    });

    response.resolve(receipt(entry));
    await expect(operation).resolves.toBeTruthy();
    expect(rowUnread(sessions.state.result)).toBe(true);
    expect(sessions.state.result?.sessions[0]?.agentStatus).toEqual(entry.agentStatus);
  },
);

async function batchReadHarness() {
  const rows = [key, "agent:main:failed", "agent:main:unselected"].map((rowKey, index) => ({
    key: rowKey,
    agentId: "main",
    sessionId: rowKey + ":session",
    kind: "direct" as const,
    updatedAt: 100 + index,
    lastActivityAt: 50,
    markedUnreadAt: 100 + index,
    unread: true,
  }));
  const response = createDeferred<SessionsPatchManyResult>();
  const repeatResponse = createDeferred<SessionsPatchManyResult>();
  const requestStarted = createDeferred();
  let attempts = 0;
  const harness = sessionRpcHarness({
    "sessions.patchMany": () => {
      requestStarted.resolve();
      return (++attempts === 1 ? response : repeatResponse).promise;
    },
    "sessions.list": () => sessionsResult(rows),
  });
  await harness.sessions.refresh({ force: true });
  const targets = rows.slice(0, 2).map((row) => ({
    key: row.key,
    agentId: row.agentId,
    expectedSessionId: row.sessionId,
    expectedMarkedUnreadAt: row.markedUnreadAt,
  }));
  const start = () =>
    harness.sessions.patchMany(targets, { unread: false }, { previewSidebarRead: true });
  const previews = () => rows.map((row) => harness.sessions.previewsSidebarRead(row));
  return { ...harness, rows, targets, response, repeatResponse, requestStarted, previews, start };
}

it("previews only held targets and rolls back only the rejected bulk outcome", async () => {
  const {
    sessions,
    rows,
    targets,
    response,
    repeatResponse,
    requestStarted,
    previews,
    start,
    request,
  } = await batchReadHarness();
  const write = start();
  expect(previews()).toEqual([true, true, false]);
  expect(sessions.previewsSidebarRead(rows[0]!, true)).toBe(false);
  expect(sessions.state.result?.sessions.map((row) => row.unread)).toEqual([true, true, true]);
  expect(sessions.previewsSidebarRead({ ...rows[0]!, sessionId: "replacement" })).toBe(false);
  await requestStarted.promise;
  expect(request).toHaveBeenCalledWith("sessions.patchMany", { targets, patch: { unread: false } });
  response.resolve({
    outcomes: [
      { ok: true, key },
      { ok: false, key: rows[1]!.key, error: { code: "FORBIDDEN", message: "No write access" } },
    ],
  });
  await write;
  expect(previews()).toEqual([true, false, false]);

  // No canonical read arrived yet. A subsequent refusal cannot restore the
  // already accepted row or turn its preview into a canonical roster mutation.
  const repeat = expect(start()).rejects.toThrow("repeat refused");
  repeatResponse.reject(new Error("repeat refused"));
  await repeat;
  await sessions.refresh({ force: true });
  expect(previews()).toEqual([true, false, false]);
  expect(sessions.previewsSidebarRead(rows[0]!, true)).toBe(true);
  expect(sessions.previewsSidebarRead(rows[1]!, true)).toBe(false);
  expect(sessions.state.result?.sessions.map((row) => row.unread)).toEqual([true, true, true]);
});

it("does not hide a newer unread marker or settle over it on whole refusal", async () => {
  const { sessions, changed, rows, response, requestStarted, previews, start } =
    await batchReadHarness();
  const write = start();
  const rejected = expect(write).rejects.toThrow("batch refused");
  await requestStarted.promise;
  const newer = { ...rows[0]!, updatedAt: 999, markedUnreadAt: 999 };
  changed({ ...newer, sessionKey: key, reason: "patch", session: newer });
  expect(sessions.previewsSidebarRead(newer)).toBe(false);
  expect(previews()).toEqual([false, true, false]);
  response.reject(new Error("batch refused"));
  await rejected;
  expect(previews()).toEqual([false, false, false]);
  expect(sessions.state.result?.sessions.find((row) => row.key === key)?.markedUnreadAt).toBe(999);
});
