// @vitest-environment jsdom
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createApplicationRouter, startApplicationRouter } from "../../app-routes.ts";
import { selectShellRouteState } from "../../app/app-host-route-state.ts";
import { prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { loadChatRoute } from "./route-loader.ts";
import {
  createSessionRouteContext,
  createSessionRouteRow,
  sessionRouteListResult,
  sessionRouteKey,
  sessionRouteUuid,
} from "./route-resolution.test-support.ts";
import * as database from "./session-snapshot-database.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { readPrewarmedChatSnapshot, SessionSnapshotStore } from "./session-snapshot-store.ts";
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";

const prefix = 'scope:["ws://snapshot.example","account-a"]\u0000';
const snapshot = {
  messages: [{ role: "assistant", content: "Remembered transcript" }],
  sessionId: "stored-session",
  pagination: { hasMore: false, completeSnapshot: true } as const,
};

beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(async () => {
  await clearStoredChatSnapshots();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function setup(key = sessionRouteKey, storedPrefix = prefix) {
  const store = new SessionSnapshotStore();
  writeSnapshotFixture(store, storedPrefix + key, snapshot);
  await store.flush();
  void prewarmChatSnapshot(storedPrefix + key);
  const fixture = createSessionRouteContext();
  Object.defineProperty(fixture.context.gateway, "connection", {
    value: { gatewayUrl: "ws://snapshot.example" },
  });
  Object.assign(fixture.context.gateway.snapshot.client!, { offlineRecoveryScope: "account-a" });
  return fixture;
}

it("keeps cached roster admission ahead of a prewarmed full-UUID snapshot", async () => {
  const { context, request } = await setup();
  await context.sessions.whenCachedRosterSettled();
  context.gateway.snapshot.phase = "connecting";
  context.sessions.state.result = sessionRouteListResult([createSessionRouteRow()]);
  context.sessions.state.resultCached = true;
  Object.defineProperty(context.sessions, "cachedRoutingDefaults", {
    value: { mainKey: "main", scope: "per-sender" },
  });
  const result = await loadChatRoute(
    context,
    { pathname: `/chat/roboclaw/${sessionRouteUuid.replaceAll("-", "")}`, search: "", hash: "" },
    "chat",
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    kind: "session",
    sessionKey: sessionRouteKey,
    sessionResolutionFromCache: "roster",
  });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [sessionRouteUuid, { kind: "session", sessionResolutionFromCache: "snapshot" }],
  [
    sessionRouteUuid.replaceAll("-", ""),
    { kind: "session", sessionResolutionFromCache: "snapshot" },
  ],
  [
    `remembered-transcript-${sessionRouteUuid.replaceAll("-", "")}`,
    { kind: "session", sessionResolutionFromCache: "snapshot" },
  ],
  ["12345678", { kind: "preview", cacheKey: prefix + sessionRouteKey, snapshot }],
  [
    "remembered-transcript-12345678",
    { kind: "preview", cacheKey: prefix + sessionRouteKey, snapshot },
  ],
])(
  "admits an off-roster address %s from the scoped snapshot and leaves it for the pane",
  async (id, expected) => {
    const { context, request } = await setup();
    const resolving = createDeferred<"waiting for resolve">();
    request.mockImplementation(() => {
      resolving.resolve("waiting for resolve");
      return new Promise(() => {});
    });
    const result = await Promise.race([
      loadChatRoute(
        context,
        { pathname: `/chat/roboclaw/${id}`, search: "", hash: "" },
        "chat",
        new AbortController().signal,
      ),
      resolving.promise,
    ]);
    expect(result).toMatchObject({ sessionKey: sessionRouteKey, ...expected });
    expect(result).not.toHaveProperty("canonicalLocation");
    expect(request).not.toHaveBeenCalled();
    const prewarmed = await readPrewarmedChatSnapshot(prefix + sessionRouteKey);
    expect(prewarmed).toEqual(snapshot);
    expect(await new SessionSnapshotStore().read(prefix + sessionRouteKey)).toBe(prewarmed);
  },
);

it.each([
  [
    "other account",
    sessionRouteKey,
    'scope:["ws://snapshot.example","account-b"]\u0000',
    sessionRouteUuid,
  ],
  [
    "other account with a short ID",
    sessionRouteKey,
    'scope:["ws://snapshot.example","account-b"]\u0000',
    "12345678",
  ],
  [
    "other host",
    sessionRouteKey,
    'scope:["ws://other.example","account-a"]\u0000',
    sessionRouteUuid,
  ],
  ["other agent", sessionRouteKey.replace("roboclaw", "other"), prefix, sessionRouteUuid],
  ["different UUID", sessionRouteKey.replace("12345678", "87654321"), prefix, sessionRouteUuid],
  ["different short ID", sessionRouteKey, prefix, "87654321"],
  ["slug only", sessionRouteKey, prefix, "remembered-transcript"],
])("waits for authority with %s", async (_name, key, storedPrefix, id) => {
  const { context, request } = await setup(key, storedPrefix);
  request.mockResolvedValue({ ok: false });
  const result = await loadChatRoute(
    context,
    { pathname: `/chat/roboclaw/${id}`, search: "", hash: "" },
    "chat",
    new AbortController().signal,
  );
  expect(result).toMatchObject({ kind: "missing-session" });
  expect(request).toHaveBeenCalled();
});

it.each([
  { response: { ok: false }, expected: { kind: "missing-session" } },
  {
    response: {
      ok: true,
      key: "agent:roboclaw:chat:87654321-90ab-cdef-1234-567890abcdef",
      agentId: "roboclaw",
    },
    expected: {
      kind: "session",
      sessionKey: "agent:roboclaw:chat:87654321-90ab-cdef-1234-567890abcdef",
      agentId: "roboclaw",
    },
  },
  {
    response: { ok: true, key: `agent:other:thread:${sessionRouteUuid}`, agentId: "other" },
    expected: {
      kind: "session",
      sessionKey: `agent:other:thread:${sessionRouteUuid}`,
      agentId: "other",
    },
  },
])("replaces cached admission with $response", async ({ response, expected }) => {
  const { context, request } = await setup();
  const location = { pathname: `/chat/roboclaw/${sessionRouteUuid}`, search: "", hash: "" };
  const initial = await loadChatRoute(context, location, "chat", new AbortController().signal);
  expect(initial).toMatchObject({ kind: "session", sessionKey: sessionRouteKey });
  request.mockResolvedValue(response);
  const result = await loadChatRoute(context, location, "chat", new AbortController().signal, {
    sessionKey: sessionRouteKey,
  });
  expect(result).toMatchObject(expected);
  expect(result).not.toHaveProperty("sessionResolutionFromCache");
});

it.each(["reconnect", "account change"])(
  "does not admit a snapshot across %s during its read",
  async (change) => {
    const held = createDeferred<unknown>();
    const read = database.readStoredChatSnapshotRecord;
    vi.spyOn(database, "readStoredChatSnapshotRecord").mockReturnValueOnce(held.promise);
    const { context, request } = await setup();
    let revision = 0;
    Object.defineProperty(context.gateway, "connectionRevision", { get: () => revision });
    const loading = loadChatRoute(
      context,
      { pathname: `/chat/roboclaw/${sessionRouteUuid}`, search: "", hash: "" },
      "chat",
      new AbortController().signal,
    );
    await vi.dynamicImportSettled();
    if (change === "reconnect") {
      revision++;
    } else {
      Object.assign(context.gateway.snapshot.client!, { offlineRecoveryScope: "account-b" });
    }
    held.resolve(await read(prefix + sessionRouteKey));
    expect(await loading).toMatchObject({ kind: "missing-session" });
    expect(request).toHaveBeenCalled();
  },
);

it.each(
  (["snapshot", "roster"] as const).flatMap((source) =>
    (["same", "deleted", "moved"] as const).map((outcome) => ({ source, outcome })),
  ),
)(
  "keeps $source admission provisional until $outcome authority settles",
  async ({ source, outcome }) => {
    const { context, request, publishGateway } = await setup();
    if (source === "roster") {
      context.gateway.snapshot.phase = "connecting";
      context.sessions.state.result = sessionRouteListResult([createSessionRouteRow()]);
      context.sessions.state.resultCached = true;
      Object.defineProperty(context.sessions, "cachedRoutingDefaults", {
        value: { mainKey: "main", scope: "per-sender" },
      });
    }
    const answer = createDeferred<unknown>();
    request.mockImplementation((method) =>
      method === "sessions.resolve" ? answer.promise : new Promise(() => {}),
    );
    const router = createApplicationRouter();
    context.router = router;
    onTestFinished(() => router.stop());
    vi.spyOn(router.getRoute("chat")!, "component").mockResolvedValue({ renderSolid: () => null });
    const location = {
      pathname: `/chat/roboclaw/${sessionRouteUuid.replaceAll("-", "")}`,
      search: "",
      hash: "",
    };
    const startup = startApplicationRouter(
      router,
      {
        location: () => location,
        push: () => {},
        replace: () => {},
        listen: () => () => {},
      },
      "",
      context,
    );
    await startup;
    await vi.dynamicImportSettled();
    const initial = router.getState().matches[0]?.data;
    expect(initial).toMatchObject({
      kind: "session",
      sessionKey: sessionRouteKey,
      sessionResolutionFromCache: source,
    });
    expect(initial).not.toHaveProperty("canonicalLocation");
    expect(selectShellRouteState(router.getState()).sessionUrlPending).toBe(true);
    if (source === "roster") {
      publishGateway({ phase: "connected" });
      await vi.dynamicImportSettled();
    }
    expect(request.mock.calls.filter(([method]) => method === "sessions.resolve")).toHaveLength(1);
    const resolvedKey =
      outcome === "moved" ? `agent:other:chat:${sessionRouteUuid}` : sessionRouteKey;
    answer.resolve(outcome === "deleted" ? { ok: false } : { ok: true, key: resolvedKey });
    await vi.dynamicImportSettled();
    expect(router.getState().matches[0]?.data).toMatchObject(
      outcome === "deleted"
        ? { kind: "missing-session" }
        : {
            kind: "session",
            sessionKey: resolvedKey,
            ...(outcome === "moved"
              ? { canonicalLocation: { pathname: "/chat/other/1234567890abcdef1234567890abcdef" } }
              : {}),
          },
    );
    expect(router.getState().matches[0]?.data).not.toHaveProperty("sessionResolutionFromCache");
    expect(request.mock.calls.filter(([method]) => method === "sessions.resolve")).toHaveLength(1);
  },
);

it.each([
  {
    link: "budget-review-12345678",
    hint: { slugHint: "budget-review" },
    answer: {
      ok: true,
      key: "agent:roboclaw:chat:12345678-0000-4000-8000-000000000000",
      agentId: "roboclaw",
    },
    expected: {
      kind: "session",
      sessionKey: "agent:roboclaw:chat:12345678-0000-4000-8000-000000000000",
    },
  },
  {
    link: "12345678",
    hint: {},
    answer: {
      ok: false,
      candidates: [
        createSessionRouteRow(),
        createSessionRouteRow({ key: "agent:roboclaw:chat:12345678-0000-4000-8000-000000000000" }),
      ],
    },
    expected: { kind: "ambiguous", shortId: "12345678" },
  },
])(
  "opens a $link link previewed from the saved chat only once the Gateway names it",
  async ({ link, hint, answer, expected }) => {
    const { context, request } = await setup();
    const resolved = createDeferred<unknown>();
    request.mockImplementation((method) =>
      method === "sessions.resolve" ? resolved.promise : new Promise(() => {}),
    );
    const router = createApplicationRouter();
    context.router = router;
    onTestFinished(() => router.stop());
    vi.spyOn(router.getRoute("chat")!, "component").mockResolvedValue({ renderSolid: () => null });
    const location = { pathname: `/chat/roboclaw/${link}`, search: "", hash: "" };
    await startApplicationRouter(
      router,
      { location: () => location, push: () => {}, replace: () => {}, listen: () => () => {} },
      "",
      context,
    );
    await vi.dynamicImportSettled();
    expect(router.getState().matches[0]?.data).toMatchObject({
      kind: "preview",
      sessionKey: sessionRouteKey,
    });
    expect(selectShellRouteState(router.getState()).committedPreview).toBe(true);
    const resolves = request.mock.calls.filter(([method]) => method === "sessions.resolve");
    expect(resolves).toHaveLength(1);
    expect(resolves[0]?.[1]).toEqual({
      shortId: "12345678",
      ...hint,
      agentId: "roboclaw",
      allowMissing: true,
    });
    resolved.resolve(answer);
    await vi.dynamicImportSettled();
    expect(router.getState().matches[0]?.data).toMatchObject(expected);
    expect(router.getState().matches[0]?.data).not.toHaveProperty("sessionResolutionFromCache");
    expect(selectShellRouteState(router.getState()).committedPreview).toBe(false);
  },
);
