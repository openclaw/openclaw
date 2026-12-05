// @vitest-environment node
import "../../test/host.setup.ts";
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { expect, it } from "vitest";
import { getWorkboardDependencyState } from "./card-state.ts";
import { getWorkboardLifecycle, indexWorkboardSessions } from "./lifecycle.ts";
import { loadWorkboard, refreshWorkboard } from "./loading.ts";
import { moveWorkboardCard, updateWorkboardCardProperties } from "./mutations.ts";
import { getWorkboardState, resetWorkboardConnectionState } from "./runtime.ts";
import {
  createGatewaySession,
  createWorkboardCard,
  createWorkboardTestClient,
} from "./test/index-helpers.ts";

function setup(responses: Parameters<typeof createWorkboardTestClient>[0] = {}) {
  const host = {};
  const client = createWorkboardTestClient(responses);
  const methods = () => client.request.mock.calls.map(([method]) => method);
  return { ctx: { host, client }, state: getWorkboardState(host), methods };
}

it("loads another bounded page on demand and refreshes the held window", async () => {
  const first = createWorkboardCard();
  const second = createWorkboardCard({ id: "card-2", position: 2000 });
  const cursor = { id: first.id, position: first.position, createdAt: first.createdAt };
  let firstTitle = first.title;
  const { ctx, state, methods } = setup((_method, params) => {
    // SAFETY: this fixture receives only the cards-list request shape.
    const { after } = params as { after?: typeof cursor };
    return after
      ? { cards: [second], boards: [] }
      : { cards: [{ ...first, title: firstTitle }], boards: [], nextCursor: cursor };
  });
  expect(await loadWorkboard(ctx)).toBe(true);
  expect(state.cards).toEqual([first]);
  expect(state.nextCursor).toEqual(cursor);
  expect(methods()).toEqual(["workboard.cards.list"]);
  await loadWorkboard({ ...ctx, more: true });
  expect(state.cards.map((card) => card.id)).toEqual([first.id, second.id]);
  expect(state.nextCursor).toBeNull();
  firstTitle = "Fresh title";
  await refreshWorkboard({ ...ctx, source: "manual" });
  expect(state.cards.map((card) => card.title)).toEqual([firstTitle, second.title]);
  expect(state.nextCursor).toBeNull();
});

it("opens and refreshes a linked card outside the held page without walking the other pages", async () => {
  const first = createWorkboardCard();
  const linked = createWorkboardCard({ id: "linked", position: 50000 });
  const cursor = { id: first.id, position: first.position, createdAt: first.createdAt };
  let unavailable = false;
  let deleted = false;
  const { ctx, state } = setup((method, params) => {
    if (method === "workboard.cards.runs") {
      expect(params).toEqual({ id: linked.id });
      if (unavailable) {
        throw new Error("Card details temporarily unavailable");
      }
      if (deleted) {
        throw new GatewayProtocolRequestError({
          code: "workboard_error",
          details: { type: "workboard_card_not_found", cardId: linked.id },
        });
      }
      return { card: linked, attempts: [] };
    }
    expect(params).toEqual({});
    return { cards: [first], nextCursor: cursor };
  });
  await loadWorkboard({ ...ctx, includeCardId: linked.id });
  expect(state.cards.map((card) => card.id)).toEqual([first.id, linked.id]);
  state.detailCardId = linked.id;
  unavailable = true;
  const held = state.cards;
  expect(await refreshWorkboard({ ...ctx, source: "manual" })).toBe(false);
  expect(state.cards).toBe(held);
  expect(state.detailCardId).toBe(linked.id);
  expect(state.nextCursor).toEqual(cursor);
  expect(state.error).toContain("Card details temporarily unavailable");
  expect(state.lastRefreshError).toBe(state.error);
  unavailable = false;
  expect(await refreshWorkboard({ ...ctx, source: "manual" })).toBe(true);
  expect(state.error).toBeNull();
  expect(state.nextCursor).toEqual(cursor);
  expect(state.cards.map((card) => card.id)).toEqual([first.id, linked.id]);
  deleted = true;
  expect(await refreshWorkboard({ ...ctx, source: "live" })).toBe(true);
  expect(state.cards).toEqual([first]);
  expect(state.detailCardId).toBeNull();
  expect(state.nextCursor).toEqual(cursor);
});

it("shares dependency lookup work without mixing interleaved card arrays", () => {
  const reads = { first: 0, second: 0 };
  const children = ["first-child", "second-child"].map((id) =>
    createWorkboardCard({
      id,
      metadata: {
        links: [{ id: `${id}-parent`, type: "parent", targetCardId: "parent", createdAt: 1 }],
      },
    }),
  );
  const source = (side: "first" | "second", title: string, status: "todo" | "done") =>
    Object.freeze(
      [createWorkboardCard({ id: "parent", title, status }), ...children].map((card) =>
        Object.defineProperty(Object.assign({}, card), "id", {
          get() {
            reads[side]++;
            return card.id;
          },
        }),
      ),
    );
  const first = source("first", "First parent", "todo");
  const second = source("second", "Second parent", "done");
  expect(getWorkboardDependencyState(first[0]!, first).parents).toEqual([]);
  expect(reads).toEqual({ first: 0, second: 0 });
  const results = [
    getWorkboardDependencyState(first[1]!, first),
    getWorkboardDependencyState(second[1]!, second),
    getWorkboardDependencyState(first[2]!, first),
    getWorkboardDependencyState(second[2]!, second),
  ];
  expect(
    results.map(({ parents, blockedParents }) => [
      parents[0]?.title,
      parents[0]?.status,
      blockedParents.length,
    ]),
  ).toEqual([
    ["First parent", "todo", 1],
    ["Second parent", "done", 0],
    ["First parent", "todo", 1],
    ["Second parent", "done", 0],
  ]);
  expect(reads).toEqual({ first: 3, second: 3 });
});

it("does not mark a dependency outside the loaded page missing or block its card", () => {
  const card = createWorkboardCard({
    metadata: {
      links: [{ id: "parent-link", type: "parent", targetCardId: "not-loaded", createdAt: 1 }],
    },
  });
  const partial = getWorkboardDependencyState(card, [card], false);
  expect(partial.parents).toEqual([expect.objectContaining({ missing: false })]);
  expect(partial.blockedParents).toEqual([]);
  expect(getWorkboardDependencyState(card, [card]).blockedParents).toHaveLength(1);
});

it("refreshes server diagnostics before reading cards", async () => {
  const { ctx, methods } = setup({ "workboard.cards.list": { cards: [], boards: [] } });
  expect(await refreshWorkboard({ ...ctx, source: "manual", refreshDiagnostics: true })).toBe(true);
  expect(methods()).toEqual(["workboard.cards.diagnostics.refresh", "workboard.cards.list"]);
});

it("requires a canonical reload after disconnect before writes", () => {
  const { ctx, state } = setup();
  state.loaded = true;
  state.cards = [createWorkboardCard()];
  resetWorkboardConnectionState(ctx.host);
  expect(state).toMatchObject({ loaded: false, mutationReadiness: "canonical_reload_required" });
  expect(state.cards).toHaveLength(1);
});

it.each(["success", "conflict"])(
  "keeps a newer card when an inline %s arrives late",
  async (outcome) => {
    const pending = createDeferred<unknown>();
    const { ctx, state } = setup(() => pending.promise);
    const card = createWorkboardCard();
    const peer = createWorkboardCard({ id: "peer" });
    state.cards = [card, peer];
    const saving = updateWorkboardCardProperties({
      ...ctx,
      card,
      patch: { priority: "high" },
      previewInline: true,
    });
    expect(state.cards).toEqual([card, peer]);
    const newer = { ...card, labels: ["reviewed"], updatedAt: 3 };
    state.cards = [newer, peer];
    const receipt = { ...card, priority: "high", updatedAt: 2 };
    if (outcome === "success") {
      pending.resolve({ card: receipt });
    } else {
      pending.reject(
        new GatewayProtocolRequestError({
          code: "workboard_conflict",
          message: "Card changed",
          details: { type: "workboard_card_conflict", card: receipt },
        }),
      );
    }
    expect(await saving).toBe(outcome === "success");
    expect(state.cards).toEqual([newer, peer]);
  },
);

it("reserves every reordered card until the ordered move settles", async () => {
  const moving = createWorkboardCard({ id: "moving", position: 2000 });
  const peer = createWorkboardCard({ id: "peer", position: 0 });
  const shifted = { ...peer, position: 1999, updatedAt: 2 };
  const moved = { ...moving, position: 999, updatedAt: 2 };
  const pending = createDeferred<{ card: typeof peer }>();
  const { ctx, state, methods } = setup((method) =>
    method === "workboard.cards.update" ? pending.promise : { card: moved },
  );
  state.cards = [peer, moving];
  const move = moveWorkboardCard({
    ...ctx,
    cardId: moving.id,
    status: "todo",
    beforeCardId: peer.id,
    boardFilter: "__all__",
  });
  expect(await updateWorkboardCardProperties({ ...ctx, card: peer, patch: { title: "X" } })).toBe(
    false,
  );
  expect(ctx.client.request).toHaveBeenCalledTimes(1);
  pending.resolve({ card: shifted });
  await move;
  expect(state.cards).toEqual([moved, shifted]);
  expect(state.busyCardIds.size).toBe(0);
  expect(methods()).toEqual(["workboard.cards.update", "workboard.cards.move"]);
});

it.each([
  ["running", "running"],
  ["queued", "queued"],
  ["done", "succeeded"],
  ["failed", "failed"],
] as const)("derives %s lifecycle from the native session", (status, expected) => {
  const session = createGatewaySession({ status, hasActiveRun: status === "running" });
  const card = createWorkboardCard({ sessionKey: session.key });
  expect(getWorkboardLifecycle(card, indexWorkboardSessions([session])).state).toBe(expected);
});
