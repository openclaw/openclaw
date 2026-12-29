import { DatabaseSync, StatementSync } from "node:sqlite";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { describe, expect, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { createKernelStores } from "./test/sqlite-kernel.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

const setup = () => createWorkboardSqliteTestHarness({ createStores: createKernelStores });

function observeReads(onRows: (sql: string, rows: Record<string, unknown>[]) => void) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Retain native methods for the same receiver.
  const all = StatementSync.prototype.all;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Retain native methods for the same receiver.
  const get = StatementSync.prototype.get;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Retain native methods for the same receiver.
  const iterate = StatementSync.prototype.iterate;
  const allSpy = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (
    this: StatementSync,
    ...params: Parameters<typeof all>
  ) {
    const rows = all.apply(this, params);
    onRows(this.sourceSQL, rows);
    return rows;
  });
  const getSpy = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...params: Parameters<typeof get>
  ) {
    const row = get.apply(this, params);
    onRows(this.sourceSQL, row ? [row] : []);
    return row;
  });
  const iterateSpy = vi.spyOn(StatementSync.prototype, "iterate").mockImplementation(function (
    this: StatementSync,
    ...params: Parameters<typeof iterate>
  ) {
    const rows = Array.from(iterate.apply(this, params));
    onRows(this.sourceSQL, rows);
    return rows.values();
  });
  return () => {
    allSpy.mockRestore();
    getSpy.mockRestore();
    iterateSpy.mockRestore();
  };
}

async function captureRead<T>(
  read: () => Promise<T>,
  onRows?: (sql: string, rows: Record<string, unknown>[]) => void,
) {
  const ids: unknown[] = [];
  let queries = 0;
  let rowCount = 0;
  const restore = observeReads((sql, rows) => {
    ids.push(...rows.filter((row) => "notes" in row).map((row) => row.id));
    if (/^select\b/iu.test(sql) && /\bfrom "?workboard_/iu.test(sql)) {
      queries++;
      rowCount += rows.length;
    }
    onRows?.(sql, rows);
  });
  try {
    const value = await read();
    return { value, ids, queries, rowCount };
  } finally {
    restore();
  }
}

function fixtureCard(id: string, overrides: Partial<WorkboardCard> = {}): WorkboardCard {
  return {
    id,
    title: id,
    status: "done",
    priority: "normal",
    labels: [],
    notes: `Payload for ${id}`,
    position: 1,
    createdAt: 100,
    updatedAt: 200,
    metadata: { automation: { boardId: "ops", summary: `${id} result` } },
    ...overrides,
  };
}

async function captureWrite<T>(write: () => Promise<T>) {
  const cardIds = new Set<unknown>();
  const childCardIds = new Set<unknown>();
  let cardSelects = 0;
  const { value } = await captureRead(write, (sql, rows) => {
    if (/^select\b.*\bfrom "?workboard_cards"?\b/isu.test(sql)) {
      cardSelects++;
    }
    for (const row of rows) {
      if ("card_id" in row) {
        childCardIds.add(row.card_id);
      } else if (/\bfrom "?workboard_cards"?\b/iu.test(sql) && "id" in row) {
        cardIds.add(row.id);
      }
    }
  });
  return { value, cardIds, childCardIds, cardSelects };
}

describe("Workboard scoped write reads", () => {
  test("creates at the column maximum and reuses only the matching board and tenant", async () => {
    const { store } = setup();
    const input = { boardId: "ops", title: "Scoped", idempotencyKey: "same" };
    await store.create({ ...input, boardId: "other", position: 9000 });
    await store.create({ ...input, tenant: "other", position: 327 });
    await store.create({ ...input, idempotencyKey: "other", status: "done", position: 7000 });

    const created = await captureWrite(() => store.create(input));
    expect(created.value.position).toBe(1327);
    expect(created.cardIds).toEqual(new Set());
    expect(created.childCardIds).toEqual(new Set());

    const expected = await store.addComment(created.value.id, { body: "Retain on retry" });
    const reused = await captureWrite(() => store.create({ ...input, status: "done" }));
    expect(reused.value).toEqual(expected);
    expect(reused.cardIds).toEqual(new Set([expected.id]));
    expect(reused.childCardIds).toEqual(new Set([expected.id]));
  });

  test("checks escaped candidates in one replay query without loading their children", async () => {
    const { store } = setup();
    const input = { title: "Replay", boardId: "ops", tenant: "ours", idempotencyKey: "same" };
    const otherTenant = await store.create({ ...input, tenant: "other\0tenant" });
    const otherKey = await store.create({ ...input, idempotencyKey: "other\0key" });
    const original = await store.create(input);
    expect(new Set([original.id, otherTenant.id, otherKey.id]).size).toBe(3);
    const expected = await store.addComment(original.id, { body: "Keep on replay" });
    const replay = await captureWrite(() => store.create(input));
    expect(replay.value).toEqual(expected);
    expect(replay.childCardIds).toEqual(new Set([original.id]));
    expect(replay.cardSelects).toBe(1);
  });

  test("checks transitive parent links across boards without loading ancestor history", async () => {
    const { store } = setup();
    const root = await store.create({ title: "Root", boardId: "other" });
    const parent = await store.create({ title: "Parent", parents: [root.id] });
    const child = await store.create({ title: "Child" });
    await store.create({ title: "Unrelated", boardId: "other" });
    await store.addLink(root.id, { type: "relates_to", targetCardId: child.id });

    const linked = await captureWrite(() => store.linkCards(parent.id, child.id));
    expect(linked.value.status).toBe("todo");
    await expect(store.linkCards(child.id, root.id)).rejects.toThrow(/cycle/);
    expect(linked.cardIds).toEqual(new Set([parent.id, child.id]));
    expect(linked.childCardIds).toEqual(new Set([parent.id, child.id]));
  });

  test("dispatch respects occupied slots on other boards without loading their history", async () => {
    const { store } = setup();
    await store.create({ title: "Running", status: "running", boardId: "other", agentId: "busy" });
    const ready = { status: "ready", boardId: "ops" } as const;
    const busy = await store.create({
      ...ready,
      title: "Busy",
      agentId: "busy",
      priority: "urgent",
    });
    const free = await store.create({ ...ready, title: "Free", agentId: "free" });
    const dispatched = await captureWrite(() =>
      dispatchAndStartWorkboardCards({
        store,
        options: { boardId: "ops", maxStarts: 1 },
        subagent: { run: async () => ({ runId: "started" }) },
      }),
    );
    expect(dispatched.value.startFailures).toEqual([]);
    expect(dispatched.value.started.map((run) => run.cardId)).toEqual([free.id]);
    expect(dispatched.childCardIds).toEqual(new Set([busy.id, free.id]));
  });

  test("deletes incoming links across boards without reading unrelated cards or children", async () => {
    const { store } = setup();
    const target = await store.create({ title: "Target" });
    const unrelated = await store.create({ title: "Unrelated" });
    await store.addComment(unrelated.id, { body: "Unrelated payload" });
    const link = (id: string, targetCardId: string) => ({
      id,
      targetCardId,
      type: "relates_to" as const,
      createdAt: 1,
    });
    const keep = link("keep", unrelated.id);
    const source = await store.create({
      boardId: "other",
      title: "Cross-board source",
      metadata: { links: [link("first", target.id), keep, link("second", target.id)] },
    });
    const changes = vi.fn();
    store.onChange = changes;
    const removed = await captureWrite(() => store.delete(target.id));
    const after = await store.get(source.id);
    expect(after?.metadata?.links).toEqual([keep]);
    expect(removed.value).toEqual({
      deleted: true,
      referenceUpdates: [
        {
          id: source.id,
          previousUpdatedAt: source.updatedAt,
          updatedAt: after?.updatedAt,
        },
      ],
    });
    expect(changes).toHaveBeenCalledOnce();
    expect(removed.cardIds).toEqual(new Set([source.id]));
    expect(removed.childCardIds).toEqual(new Set([source.id]));
  });
});

describe("Workboard context and session-scoped reads", () => {
  test("normalizes structural session casing without hydrating colliding opaque identities", async () => {
    const { store, stores, dbPath } = setup();
    const cases = [
      {
        kind: "direct",
        stored: " Agent:Main:Matrix:Channel:!Room:example.org ",
        key: "agent:main:matrix:channel:!Room:example.org",
        other: "agent:main:matrix:channel:!room:example.org",
      },
      {
        kind: "execution",
        stored: "Agent:Main:Matrix:Channel:!Room:example.org:THREAD:$Event",
        key: "agent:main:matrix:channel:!Room:example.org:thread:$Event",
        other: "agent:main:matrix:channel:!Room:example.org:thread:$event",
      },
      {
        kind: "attempt",
        stored: "Agent:Main:Signal:Group: OpaqueGroup :THREAD:REPLY",
        key: "agent:main:signal:group:OpaqueGroup:thread:reply",
        other: "agent:main:signal:group:opaquegroup:thread:reply",
      },
      {
        kind: "event",
        stored: "Agent:Main:Agent:Worker:catalog:SourceID",
        key: "agent:main:agent:worker:catalog:SourceID",
        other: "agent:main:agent:worker:catalog:sourceid",
      },
      {
        kind: "unicode-direct",
        stored: "Agent:Main:ChÄt",
        key: "agent:main:chät",
        other: "agent:main:chât",
      },
      {
        kind: "unicode-event",
        stored: "Agent:Main:catalog:Ä",
        key: "agent:main:catalog:Ä",
        other: "agent:main:catalog:ä",
      },
      {
        kind: "long-event",
        stored: "Agent:Main:catalog:" + "x".repeat(3000) + "A",
        key: "agent:main:catalog:" + "x".repeat(3000) + "A",
        other: "agent:main:catalog:" + "x".repeat(3000) + "B",
      },
      {
        kind: "kelvin-event",
        stored: "Agent:Main:Key",
        key: "agent:main:key",
        other: "agent:main:other",
      },
    ];
    for (const scenario of cases) {
      for (const [suffix, sessionKey] of [
        ["selected", scenario.stored],
        ["collision", scenario.other],
      ] as const) {
        const id = `${scenario.kind}-${suffix}`;
        const link = scenario.kind.endsWith("direct")
          ? { sessionKey }
          : scenario.kind === "execution"
            ? {
                sessionKey: "another-session",
                execution: {
                  id,
                  kind: "agent-session" as const,
                  mode: "autonomous" as const,
                  status: "done" as const,
                  sessionKey,
                  startedAt: 1,
                  updatedAt: 2,
                },
              }
            : scenario.kind === "attempt"
              ? {
                  metadata: {
                    attempts: [{ id, status: "succeeded" as const, startedAt: 1, sessionKey }],
                  },
                }
              : { events: [{ id, kind: "created" as const, at: 1, sessionKey }] };
        await stores.cards.register(id, { version: 1, card: fixtureCard(id, link) });
      }
    }
    using raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE workboard_cards SET automation_json = '{' WHERE id LIKE '%-collision'")
      .run();
    const { ids } = await captureRead(async () => {
      for (const scenario of cases) {
        expect(
          (await store.listCards(undefined, scenario.key)).cards.map((card) => card.id),
        ).toEqual([`${scenario.kind}-selected`]);
      }
    });
    expect(new Set(ids)).toEqual(new Set(cases.map((scenario) => `${scenario.kind}-selected`)));
    expect((await store.listCards("other", cases[0]!.key)).cards).toEqual([]);
    expect((await store.listCards(undefined, "missing-session")).cards).toEqual([]);
    await expect(store.listCards(undefined)).rejects.toThrow(SyntaxError);
  });

  test("hydrates only the completed parents and recent assignee work included in context", async () => {
    const { store, stores, dbPath } = setup();
    const parents = Array.from({ length: 8 }, (_, index) =>
      fixtureCard(`parent-${index}`, {
        metadata: { automation: { boardId: "other", summary: `Parent result ${index}` } },
      }),
    );
    const unfinished = fixtureCard("unfinished-parent", { status: "running" });
    const links = [
      parents[0]!.id,
      "missing-parent",
      parents[1]!.id,
      unfinished.id,
      ...parents.slice(2).map((card) => card.id),
    ].map((targetCardId, index) => ({
      id: `link-${index}`,
      type: "parent" as const,
      targetCardId,
      createdAt: 1,
    }));
    const current = fixtureCard("current", {
      status: "ready",
      agentId: "agent-a",
      metadata: { automation: { boardId: "ops" }, links },
    });
    const siblings = [
      fixtureCard("sibling-z", { agentId: "agent-a" }),
      fixtureCard("sibling-a", { agentId: "agent-a" }),
      fixtureCard("sibling-earlier", { agentId: "agent-a", createdAt: 50 }),
      fixtureCard("sibling-archived", {
        agentId: "agent-a",
        position: 0,
        metadata: {
          archivedAt: 1,
          automation: { boardId: "ops", summary: "sibling-archived result" },
        },
      }),
      fixtureCard("sibling-newest", { agentId: "agent-a", updatedAt: 300 }),
      fixtureCard("sibling-too-old", { agentId: "agent-a", updatedAt: 190 }),
      fixtureCard("other-agent", { agentId: "agent-b", updatedAt: 400 }),
      fixtureCard("other-board", {
        agentId: "agent-a",
        updatedAt: 400,
        metadata: { automation: { boardId: "other" } },
      }),
      fixtureCard("not-done", { agentId: "agent-a", status: "review", updatedAt: 400 }),
    ];
    for (const card of [...parents, unfinished, ...siblings, current]) {
      await stores.cards.register(card.id, { version: 1, card });
    }
    using raw = new DatabaseSync(dbPath);
    let changedParent = false;
    const { value: context, ids } = await captureRead(
      () => store.buildWorkerContext(current.id),
      (_sql, rows) => {
        if (!changedParent && rows.some((row) => row.id === parents[7]!.id)) {
          changedParent = true;
          raw
            .prepare("UPDATE workboard_cards SET status = 'review' WHERE id = ?")
            .run(parents[7]!.id);
        }
      },
    );
    const selectedParents = parents.slice(2);
    const selectedSiblings = [
      "sibling-newest",
      "sibling-archived",
      "sibling-earlier",
      "sibling-a",
      "sibling-z",
    ];
    expect(context).toContain(
      [
        "## Parent results",
        ...selectedParents.map(
          (parent, index) => `- ${parent.id} ${parent.title}: Parent result ${index + 2}`,
        ),
      ].join("\n"),
    );
    expect(context).toContain(
      [
        "## Recent done work by agent-a",
        ...selectedSiblings.map((id) => `- ${id} ${id}: ${id} result`),
      ].join("\n"),
    );
    expect(new Set(ids)).toEqual(
      new Set([current.id, ...selectedParents.map((parent) => parent.id), ...selectedSiblings]),
    );
    expect(ids.length).toBeLessThanOrEqual(12);
    expect(changedParent).toBe(true);
    await expect(store.get(parents[7]!.id)).resolves.toMatchObject({ status: "review" });
  });

  test("scopes session capture while preserving existing IDs, match preference, and execution fallback", async () => {
    const { store, stores, dbPath } = setup();
    const cases: Array<{
      name: string;
      left: Partial<WorkboardCard>;
      right: Partial<WorkboardCard>;
    }> = [
      {
        name: "active",
        left: { updatedAt: 1 },
        right: { updatedAt: 999, metadata: { archivedAt: 1 } },
      },
      {
        name: "status",
        left: { status: "ready", position: 99 },
        right: { status: "done", position: 0 },
      },
      { name: "position", left: { position: 0 }, right: { position: 1 } },
      { name: "created", left: { createdAt: 1 }, right: { createdAt: 2 } },
      { name: "id", left: {}, right: {} },
    ];
    for (const { name, left, right } of cases) {
      const sessionKey = `session-${name}`;
      const cards = [
        fixtureCard(`arbitrary-${name}-z`, { sessionKey, ...right }),
        fixtureCard(`arbitrary-${name}-a`, { sessionKey, ...left }),
      ];
      for (const card of cards) {
        await stores.cards.register(card.id, { version: 1, card });
      }
    }
    const execution = (sessionKey: string): NonNullable<WorkboardCard["execution"]> => ({
      id: `execution-${sessionKey}`,
      kind: "agent-session",
      mode: "autonomous",
      status: "idle",
      sessionKey,
      startedAt: 1,
      updatedAt: 2,
    });
    const direct = fixtureCard("direct", {
      sessionKey: "direct-session",
      execution: execution("shadowed-session"),
    });
    const nullFallback = fixtureCard("null-fallback", { execution: execution("null-session") });
    const emptyFallback = fixtureCard("empty-fallback", { execution: execution("empty-session") });
    const absentExecution = fixtureCard("absent-execution", {
      execution: execution("absent-session"),
    });
    for (const card of [direct, nullFallback, emptyFallback, absentExecution]) {
      await stores.cards.register(card.id, { version: 1, card });
    }
    using raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE workboard_cards SET session_key = '' WHERE id = ?").run(emptyFallback.id);
    raw
      .prepare("UPDATE workboard_cards SET execution_id = NULL WHERE id = ?")
      .run(absentExecution.id);
    for (const { name } of cases) {
      const { value: captured, ids } = await captureRead(() =>
        store.captureSession({
          title: "Reuse",
          sessionKey: `session-${name}`,
          boardId: "elsewhere",
        }),
      );
      expect(captured).toMatchObject({ id: `arbitrary-${name}-a` });
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.length).toBeLessThanOrEqual(2);
      expect(ids.every((id) => id === `arbitrary-${name}-a` || id === `arbitrary-${name}-z`)).toBe(
        true,
      );
    }
    for (const [sessionKey, id] of [
      ["direct-session", direct.id],
      ["null-session", nullFallback.id],
      ["empty-session", emptyFallback.id],
    ]) {
      await expect(store.captureSession({ title: "Reuse", sessionKey })).resolves.toMatchObject({
        id,
      });
    }
    const shadowed = await store.captureSession({
      title: "New shadowed",
      sessionKey: "shadowed-session",
    });
    expect(shadowed.id).not.toBe(direct.id);
    expect(shadowed.sessionKey).toBe("shadowed-session");
    for (const executionId of [null, ""]) {
      const sessionKey = `absent-session-${executionId === null ? "null" : "empty"}`;
      raw
        .prepare(
          "UPDATE workboard_cards SET execution_id = ?, execution_session_key = ? WHERE id = ?",
        )
        .run(executionId, sessionKey, absentExecution.id);
      const absent = await store.captureSession({ title: "New absent", sessionKey });
      expect(absent.id).not.toBe(absentExecution.id);
      expect(absent.sessionKey).toBe(sessionKey);
    }
  });
});

describe("Workboard board-scoped SQLite hydration", () => {
  test("prunes empty legacy automation fields without losing persisted details", async () => {
    const { store, stores, dbPath } = setup();
    const card = await store.create({ title: "Legacy automation" });
    const automation = {
      summary: "Keep persisted details",
      skills: [],
      createdCardIds: [],
      workspace: {},
      workspaceAccess: {},
    };
    {
      using raw = new DatabaseSync(dbPath);
      raw
        .prepare("UPDATE workboard_cards SET automation_json = ? WHERE id = ?")
        .run(JSON.stringify(automation), card.id);
    }
    expect((await store.get(card.id))?.metadata?.automation).toEqual(automation);

    const updated = await store.update(card.id, { metadata: {} });
    expect(updated.metadata?.automation).toEqual({ summary: "Keep persisted details" });
    expect((await stores.cards.lookup(card.id))?.card.metadata?.automation).toEqual({
      summary: "Keep persisted details",
    });
  });

  test("reads only the requested board while preserving complete cards and order", async () => {
    const { store } = setup();
    const later = await store.create({ title: "Later", boardId: "ops", labels: ["one", "two"] });
    await store.addComment(later.id, { body: "Retain this comment" });
    const earlier = await store.create({ title: "Earlier", boardId: "ops", position: 0 });
    const other = await store.create({ title: "Other board", boardId: "product" });
    await store.addComment(other.id, { body: "Unrelated payload" });
    await store.create({ title: "Default board" });
    const expected = [await store.get(earlier.id), await store.get(later.id)];
    const { value, rowCount, queries } = await captureRead(() => store.list({ boardId: " OPS " }));
    expect(value).toEqual(expected);
    expect(rowCount).toBeGreaterThan(0);
    expect(rowCount).toBeLessThanOrEqual(8);
    expect(queries).toBeGreaterThan(0);
    expect(queries).toBeLessThanOrEqual(13);
    await expect(store.list({ boardId: "missing" })).resolves.toEqual([]);
    await expect(store.list({ boardId: "default" })).resolves.toEqual([
      expect.objectContaining({ title: "Default board" }),
    ]);
    await expect(store.list()).resolves.toHaveLength(4);
  });

  test("hydrates captured card IDs even if another connection moves the card after selection", async () => {
    const { store, dbPath } = setup();
    const created = await store.create({ title: "Moving card", boardId: "ops", labels: ["keep"] });
    const expected = await store.addComment(created.id, { body: "Keep across the move" });
    using raw = new DatabaseSync(dbPath);
    let moved = false;
    const { value } = await captureRead(
      () => store.list({ boardId: "ops" }),
      (sql) => {
        if (!moved && /^select\b.*\bfrom "?workboard_cards"?(?:\s|$)/iu.test(sql)) {
          moved = true;
          raw
            .prepare("UPDATE workboard_cards SET board_id = ?, automation_json = ? WHERE id = ?")
            .run(
              "other",
              JSON.stringify({ ...expected.metadata?.automation, boardId: "other" }),
              expected.id,
            );
        }
      },
    );
    expect(value).toEqual([expected]);
    expect(moved).toBe(true);
    await expect(store.list({ boardId: "ops" })).resolves.toEqual([]);
    await expect(store.list({ boardId: "other" })).resolves.toEqual([
      {
        ...expected,
        metadata: {
          ...expected.metadata,
          automation: { ...expected.metadata?.automation, boardId: "other" },
        },
      },
    ]);
  });
});

describe("Workboard card-scoped notification reads", () => {
  test("bounds fetched rows and preserves card scope, missing cards, and cursor advancement", async () => {
    const { store } = setup();
    const selected = await store.create({
      title: "Selected notifications",
      boardId: "ops",
      sessionKey: "session-1",
      runId: "run-1",
      metadata: {
        notifications: [
          { id: "later", kind: "completed", createdAt: 101, sequence: 101000, message: "Later" },
          {
            id: "earlier",
            kind: "completed",
            createdAt: 100,
            sequence: 100000,
            message: "Earlier",
          },
        ],
      },
    });
    const other = await store.create({
      title: "Unrelated",
      boardId: "ops",
      metadata: {
        notifications: [
          { id: "unrelated", kind: "completed", createdAt: 99, message: "Unrelated" },
        ],
      },
    });
    await store.addComment(other.id, { body: "Unrelated payload" });
    await store.create({ title: "Another board", boardId: "other" });
    const subscription = await store.subscribeNotifications({
      cardId: selected.id,
      boardId: "other",
      sessionKey: "session-1",
      runId: "run-1",
      eventKinds: ["completed"],
    });
    const { value, rowCount } = await captureRead(() =>
      store.notificationEvents({ subscriptionId: subscription.id, cardId: other.id, limit: 1 }),
    );
    expect(value).toMatchObject({ events: [{ id: "earlier" }] });
    expect(rowCount).toBeGreaterThan(0);
    expect(
      rowCount,
      "card notification reads must not hydrate unrelated cards",
    ).toBeLessThanOrEqual(5);
    await expect(store.notificationEvents({ cardId: ` ${selected.id} ` })).resolves.toMatchObject({
      events: [{ id: "earlier" }, { id: "later" }],
    });
    await expect(store.notificationEvents({ cardId: "missing" })).resolves.toEqual({ events: [] });
    await expect(
      store.advanceNotificationEvents({ subscriptionId: subscription.id, limit: 1 }),
    ).resolves.toMatchObject({ events: [{ id: "earlier" }] });
    await expect(
      store.advanceNotificationEvents({ subscriptionId: subscription.id, limit: 1 }),
    ).resolves.toMatchObject({ events: [{ id: "later" }] });
    await expect(
      store.notificationEvents({ subscriptionId: subscription.id }),
    ).resolves.toMatchObject({ events: [] });
  });
});

describe("Workboard dependency status reads", () => {
  test("prepares a card with fifty parents without hydrating each parent's tree", async () => {
    const { store, stores } = setup();
    const parents = [];
    for (let index = 0; index < 50; index++) {
      parents.push(
        await store.create({
          title: `Parent ${index}`,
          status: "done",
          notes: "Parent payload".repeat(100),
        }),
      );
    }
    const child = await store.create({ title: "Ready child", status: "ready" });
    const linked = {
      ...child,
      metadata: {
        ...child.metadata,
        links: parents.map((parent, index) => ({
          id: `parent-${index}`,
          type: "parent" as const,
          targetCardId: parent.id,
          createdAt: 1,
        })),
      },
    };
    await stores.cards.register(child.id, { version: 1, card: linked });
    const expected = await store.get(child.id);
    const { value, queries, rowCount } = await captureRead(() => store.prepareStart(child.id));
    expect(value).toEqual(expected);
    expect(queries).toBeLessThanOrEqual(14);
    expect(rowCount).toBeLessThanOrEqual(102);
    expect(queries).toBeGreaterThan(0);
    expect(rowCount).toBeGreaterThan(0);
  });
});
