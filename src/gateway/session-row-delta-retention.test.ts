import { expect, it } from "vitest";
import { SESSION_ROW_DELTA_MAX_ENTRIES } from "../../packages/gateway-protocol/src/session-row-deltas.js";
import { GatewaySessionRowEvents } from "../../ui/src/api/gateway-session-row-events.js";
import { ConnectionSessionRows, prepareSessionAncestor } from "./session-ancestor-references.js";
import { observeSessionEventRowRetention } from "./session-event-row-retention.test-support.js";
import { createSessionRowDeltaDiffer } from "./session-row-delta-fields.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

function row(key: string, extra: Record<string, unknown> = {}): GatewaySessionRow {
  return Object.freeze({
    key,
    sessionId: key,
    agentId: "main",
    kind: "direct",
    updatedAt: 1,
    ...extra,
  });
}

async function fixture(connectionCount = 1) {
  const resets: Array<{ cause: string; count: number }> = [];
  const read = observeSessionEventRowRetention(({ cause, count }) => resets.push({ cause, count }));
  const owners = Array.from({ length: connectionCount }, () => new ConnectionSessionRows());
  const owner = owners[0]!;
  owner.clear();
  const before = await read();
  const diff = createSessionRowDeltaDiffer();
  const prepare = (
    value: GatewaySessionRow,
    ancestors?: ReturnType<typeof prepareSessionAncestor>[],
    revision?: Parameters<ConnectionSessionRows["prepareDelivery"]>[2],
    connection = owner,
  ) => connection.prepareDelivery(value, ancestors, revision, diff);
  const deliver = (value: GatewaySessionRow, connection = owner) =>
    connection.deliver(prepare(value, undefined, undefined, connection));
  const close = async () => {
    owners.forEach((value) => value.clear());
    expect(await read()).toEqual(before);
  };
  return { owner, owners, resets, read, before, prepare, deliver, close };
}

it("retains only handed-off vectors, separates ancestor admission, and restarts generations in full", async () => {
  const { owner, resets, read, before, prepare, deliver, close } = await fixture();
  const first = row("agent:main:one", { label: "a".repeat(500), lastRunError: "old" });
  try {
    prepare(first);
    expect(await read()).toEqual(before);
    deliver(first);
    expect((await read()).entries - before.entries).toBe(1);
    owner.clearAncestors();
    const changed = prepare(row(first.key, { label: first.label, updatedAt: 2 }));
    expect(changed.rows?.encoded[0]).toBe(
      '{"key":"agent:main:one","agentId":"main","version":2,"base":1,"set":{"updatedAt":2},"remove":["lastRunError"]}',
    );
    owner.deliver(changed);
    const replacement = prepare(row(first.key, { sessionId: "replacement" }));
    expect(replacement.rows?.wire[0]).toHaveProperty("full");
    await read();
    expect(resets).toEqual([]);
    owner.deliver(replacement);
    owner.clear("projection");
    expect(prepare(first).rows?.wire[0]).toMatchObject({
      version: 4,
      full: first,
    });
  } finally {
    await close();
  }
  expect(resets).toEqual([
    { cause: "generation", count: 1 },
    { cause: "projection", count: 1 },
  ]);
});

it("keeps cyclic overflow from evicting established rows across the count cap", async () => {
  const { owners, resets, read, before, prepare, deliver, close } = await fixture(25);
  const rows = Array.from({ length: SESSION_ROW_DELTA_MAX_ENTRIES }, (_, i) =>
    row(`agent:main:memory-${i}`, { label: "reusable".repeat(100) }),
  );
  try {
    for (const connection of owners) {
      for (const value of rows) {
        deliver(value, connection);
      }
    }
    const retained = await read();
    expect(retained.entries - before.entries).toBe(25 * SESSION_ROW_DELTA_MAX_ENTRIES);
    expect(retained.estimatedBytes - before.estimatedBytes).toBeLessThanOrEqual(
      25 * 2 * 1024 * 1024,
    );
    const overflow = row("agent:main:overflow", { label: "overflow".repeat(100) });
    for (let cycle = 0; cycle < 3; cycle++) {
      const missed = prepare(overflow);
      expect(missed.rows?.wire[0]).toMatchObject({ full: overflow, retain: false });
      owners[0]!.deliver(missed);
      for (const value of rows) {
        const hit = prepare(value);
        expect(hit.rows?.wire[0]).toHaveProperty("base");
        owners[0]!.deliver(hit);
      }
    }
    expect(await read()).toEqual(retained);
    expect(resets).toEqual([]);

    deliver(rows[0]!);
    deliver(overflow);
    deliver(overflow);
    expect(prepare(overflow).rows?.wire[0]).toHaveProperty("base");
    expect(prepare(rows[0]!).rows?.wire[0]).toHaveProperty("base");
    expect(prepare(rows[1]!).rows?.wire[0]).toHaveProperty("full");
    await read();
    expect(resets).toEqual([{ cause: "evicted", count: 1 }]);
  } finally {
    await close();
  }
  expect(resets).toEqual([
    { cause: "evicted", count: 1 },
    { cause: "close", count: 25 * SESSION_ROW_DELTA_MAX_ENTRIES },
  ]);
});

it("keeps cyclic overflow from evicting established rows across the byte cap", async () => {
  const { owner, read, before, resets, prepare, close } = await fixture();
  const wide = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`field${i}`, i]));
  const retained: GatewaySessionRow[] = [];
  let rejected: GatewaySessionRow | undefined;
  try {
    for (let i = 0; i < SESSION_ROW_DELTA_MAX_ENTRIES; i++) {
      const next = row(`agent:main:wide-${i}`, wide);
      const delivery = prepare(next);
      owner.deliver(delivery);
      if ("retain" in delivery.rows!.wire[0]!) {
        rejected = next;
        break;
      }
      retained.push(next);
    }
    expect((await read()).estimatedBytes - before.estimatedBytes).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
    if (!rejected) {
      throw new Error("Expected the vector byte limit");
    }
    for (let cycle = 0; cycle < 2; cycle++) {
      for (const value of retained) {
        const hit = prepare(value);
        expect(hit.rows?.wire[0]).toHaveProperty("base");
        owner.deliver(hit);
      }
      const miss = prepare(rejected);
      expect(miss.rows?.wire[0]).toMatchObject({ full: rejected, retain: false });
      owner.deliver(miss);
    }
    expect((await read()).entries - before.entries).toBe(retained.length);
    expect(resets).toEqual([]);
  } finally {
    await close();
  }
});

it("releases a newer row without overwriting a slot still occupied on the client", async () => {
  const { owner, read, before, prepare, close } = await fixture();
  const decoder = new GatewaySessionRowEvents();
  const send = (value: GatewaySessionRow) => {
    const plan = prepare(value);
    owner.deliver(plan);
    return decoder.project({
      event: "sessions.changed",
      payload: { session: plan.rows?.wire[0] },
    });
  };
  const first = row("agent:main:kept", { label: "kept".repeat(100) });
  const newest = row("agent:main:removed");
  try {
    send(first);
    for (let index = 0; index < SESSION_ROW_DELTA_MAX_ENTRIES - 2; index++) {
      send(row(`agent:main:slot-${index}`));
    }
    send(newest);
    owner.retire(newest.key, newest.agentId);
    expect((await read()).entries - before.entries).toBe(SESSION_ROW_DELTA_MAX_ENTRIES - 1);
    send(row("agent:main:after-removal"));
    const updated = { ...first, updatedAt: 2 };
    expect(send(updated)).toEqual({
      event: { event: "sessions.changed", payload: { session: updated } },
      missingBaseline: false,
    });
  } finally {
    await close();
  }
});

function rosterDelivery(owner: ConnectionSessionRows) {
  const decoder = new GatewaySessionRowEvents();
  const diff = createSessionRowDeltaDiffer();
  const prepare = (value: GatewaySessionRow, ancestors: GatewaySessionRow[], exact = false) =>
    owner.prepareDelivery(
      value,
      ancestors.map(prepareSessionAncestor),
      undefined,
      diff,
      true,
      undefined,
      exact ? "primary" : "roster",
    );
  const deliver = (value: GatewaySessionRow, ancestors: GatewaySessionRow[], exact: boolean) => {
    const plan = prepare(value, ancestors, exact);
    const message = exact ? { role: "assistant", content: "Synthetic exact message" } : undefined;
    const wire = plan.rows!.wire;
    owner.deliver(plan);
    const decoded = decoder.project({
      event: "session.message",
      payload: {
        session: wire[0],
        message,
        ancestorSessions: wire.slice(1),
        ancestorSessionRefs: plan.ancestor?.ancestorSessionRefs,
      },
    });
    expect(decoded.missingBaseline).toBe(false);
    expect(decoded.event.payload.session).toEqual(value);
    expect(decoded.event.payload.message).toEqual(message);
    if (ancestors.length) {
      expect(decoded.event.payload.ancestorSessions).toMatchObject(ancestors);
      expect(decoded.event.payload.ancestorSessionRefs).toBeUndefined();
    }
    return wire;
  };

  return {
    prepare,
    send: (value: GatewaySessionRow, ...ancestors: GatewaySessionRow[]) =>
      deliver(value, ancestors, false),
    exact: (value: GatewaySessionRow, ...ancestors: GatewaySessionRow[]) =>
      deliver(value, ancestors, true),
  };
}

it.each([
  "single",
  "held sibling",
  "cold siblings",
  "oldest reference",
  "blocked first",
  "blocked middle",
  "blocked last",
])("recovers a repeated roster parent at capacity: %s", async (scenario) => {
  const { owner, resets, read, before, close } = await fixture();
  const { prepare, send } = rosterDelivery(owner);
  const child = row("agent:main:child", { label: "Active".repeat(40) });
  const sibling = row("agent:main:new-child", { label: "New".repeat(80) });
  const parent = row("agent:main:parent", {
    snapshotAt: 1,
    childSessions: Array.from({ length: 5000 }, (_, i) => `agent:main:subagent:synthetic-${i}`),
  });
  const grandparent = row("agent:main:grandparent", { snapshotAt: 1 });
  try {
    const cold = scenario === "cold siblings";
    const alternating = cold || scenario === "held sibling";
    const blocked = ["blocked first", "blocked middle", "blocked last"].indexOf(scenario);
    const refs =
      blocked >= 0
        ? [
            grandparent,
            row("agent:main:root", { snapshotAt: 1 }),
            row("agent:main:outer", { snapshotAt: 1 }),
          ]
        : scenario === "oldest reference"
          ? [grandparent]
          : [];
    if (!cold) {
      const start = Math.max(0, blocked);
      send(child, ...refs.slice(start), ...refs.slice(0, start));
      if (refs.length) {
        send(child);
      }
    }
    for (let i = cold ? 0 : 1 + refs.length; i < SESSION_ROW_DELTA_MAX_ENTRIES; i++) {
      send(row(`agent:main:slot-${i}`));
    }
    const first = alternating ? sibling : child;
    prepare(first, [parent, ...refs]);
    const initial = send(first, parent, ...refs);
    expect(initial[1]).toHaveProperty("retain", false);
    expect(initial).toHaveLength(2);
    if (alternating) {
      expect(initial[0]).toHaveProperty("retain", false);
    }
    if (refs.length) {
      const pending = prepare(child, [parent, ...refs]);
      expect(pending.rows!.wire[2]).toHaveProperty("base");
    }
    const retry = send(child, parent, ...refs);
    if (refs.length) {
      expect(retry[2]).toHaveProperty("base");
      expect(retry[1]).toHaveProperty("retain", false);
    }
    if (alternating) {
      const next = send(first, parent);
      if (!cold) {
        expect(next[0]).not.toHaveProperty("retain");
      }
    }
    if (alternating || refs.length) {
      send(child, parent, ...refs);
    }
    const changed = send(first, { ...parent, snapshotAt: 2, unread: true }, ...refs);
    if (!cold) {
      expect(changed[0]).toHaveProperty("base");
      expect(send(child)[0]).toHaveProperty("base");
    }
    expect(changed[1]).toHaveProperty("base");
    expect(changed[1]).not.toHaveProperty("set.childSessions");
    expect(changed).toHaveLength(2);
    expect(send(row("agent:main:slot-10"))[0]).toHaveProperty("base");
    expect((await read()).entries - before.entries).toBe(SESSION_ROW_DELTA_MAX_ENTRIES);
    expect(resets).toEqual([{ cause: "evicted", count: scenario === "held sibling" ? 2 : 1 }]);
  } finally {
    await close();
  }
});

it.each([
  { count: 2, held: true },
  { count: 2, held: false },
  { count: 7, held: true },
])(
  "admits independently repeating parents across $count rotating families (held: $held)",
  async ({ count, held }) => {
    const { owner, read, before, close } = await fixture();
    const { prepare, send } = rosterDelivery(owner);
    const families = Array.from({ length: count }, (_, i) => ({
      child: row("agent:main:child-" + i),
      parent: row("agent:main:parent-" + i, { snapshotAt: 1, label: "Wide ".repeat(27000) }),
    }));
    try {
      for (let i = 0; i < SESSION_ROW_DELTA_MAX_ENTRIES - (held ? count : 0); i++) {
        send(row("agent:main:slot-" + i));
      }
      if (held) {
        for (const { child } of families) {
          send(child);
        }
      }
      for (const { child, parent } of families) {
        prepare(child, [parent]);
        expect(send(child, parent)[1]).toHaveProperty("retain", false);
      }
      for (const { child, parent } of families) {
        expect(send(child, parent)[1]).not.toHaveProperty("retain");
      }
      for (const { child, parent } of families) {
        const next = send(child, { ...parent, unread: true, snapshotAt: 2 });
        expect(next[1]).toHaveProperty("base");
        expect(next[1]).not.toHaveProperty("set.label");
      }
      const after = await read();
      expect(after.entries - before.entries).toBe(SESSION_ROW_DELTA_MAX_ENTRIES);
      expect(after.estimatedBytes - before.estimatedBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    } finally {
      await close();
    }
  },
);

it.each([
  { count: 129, width: 1 },
  { count: 35, width: 2048 },
])(
  "bounds delivered miss evidence across $count families with key width $width",
  async ({ count, width }) => {
    const { owner, owners, before, read, close } = await fixture(2);
    const first = rosterDelivery(owner);
    const second = rosterDelivery(owners[1]!);
    const child = row("agent:main:shared-child");
    const parents = Array.from({ length: count }, (_, i) =>
      row("agent:main:parent-" + i + "p".repeat(width), { snapshotAt: 1 }),
    );
    try {
      for (const peer of [first, second]) {
        for (let i = 1; i < SESSION_ROW_DELTA_MAX_ENTRIES; i++) {
          peer.send(row("agent:main:slot-" + i));
        }
        peer.send(child);
      }
      const filled = await read();
      for (const parent of parents) {
        expect(first.send(child, parent)[1]).toHaveProperty("retain", false);
      }
      expect(await read()).toEqual(filled);
      const latest = parents.at(-1)!;
      second.prepare(child, [latest]);
      expect(first.send(child, parents[0]!)[1]).toHaveProperty("retain", false);
      expect(first.send(child, latest)[1]).not.toHaveProperty("retain");
      expect(second.send(child, latest)[1]).toHaveProperty("retain", false);
      expect(first.send(child, latest)).toHaveLength(1);
      const retained = await read();
      expect(retained.entries - before.entries).toBe(2 * SESSION_ROW_DELTA_MAX_ENTRIES);
      expect(retained.estimatedBytes - before.estimatedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    } finally {
      await close();
    }
  },
);

it("keeps known ancestors in place across an exact handoff with a changed outer row", async () => {
  const { owner, close } = await fixture();
  const { send, exact } = rosterDelivery(owner);
  const child = row("agent:main:nested");
  const parent = row("agent:main:parent", { snapshotAt: 1 });
  const root = row("agent:main:root", { snapshotAt: 1 });
  const changed = { ...root, unread: true };
  try {
    send(child, parent, root);
    exact(child, parent, changed);
    expect(send(child, parent, changed)).toHaveLength(1);
  } finally {
    await close();
  }
});

it("invalidates a pending roster ancestor without promoting it on full-message delivery", async () => {
  const { owner, deliver, close, read, before, resets } = await fixture();
  const parent = row("agent:main:parent");
  const child = row("agent:main:child");
  const diff = createSessionRowDeltaDiffer();
  const publish = (mode: "primary" | "roster") => {
    const plan = owner.prepareDelivery(
      child,
      [prepareSessionAncestor(parent)],
      undefined,
      diff,
      true,
      undefined,
      mode,
    );
    owner.deliver(plan);
    return plan.rows!.wire[1];
  };
  try {
    deliver(child);
    for (let i = 1; i < SESSION_ROW_DELTA_MAX_ENTRIES; i++) {
      deliver(row("agent:main:item-" + i));
    }
    expect(publish("roster")).toHaveProperty("retain", false);
    expect(publish("primary")).toHaveProperty("retain", false);
    for (const invalidate of [
      () => owner.clearAncestors(),
      () => owner.forget(parent.key),
      () => owner.retire(parent.key, parent.agentId),
    ]) {
      const history = owner.history;
      invalidate();
      expect(owner.history).not.toBe(history);
      expect(publish("roster")).toHaveProperty("retain", false);
    }
    owner.retire("agent:main:item-2", "main");
    deliver(row("agent:main:item-1"));
    expect(publish("roster")).not.toHaveProperty("retain");
    expect((await read()).entries - before.entries).toBe(SESSION_ROW_DELTA_MAX_ENTRIES);
    expect(resets).toEqual([]);
  } finally {
    await close();
  }
});

it("resends an unchanged ancestor after its socket row baseline is evicted", async () => {
  const { owner, prepare, deliver, close } = await fixture();
  const parent = row("agent:main:parent", { snapshotAt: 1 });
  const child = row("agent:main:child");
  const prepared = [prepareSessionAncestor(parent)];
  const recoveryRevision = "00000000-0000-4000-8000-000000000001";
  try {
    const first = prepare(child, prepared);
    owner.deliver(first);
    expect(prepare(child, prepared).ancestor?.ancestorSessionRefs).toHaveLength(1);
    for (let index = 0; index < SESSION_ROW_DELTA_MAX_ENTRIES - 2; index++) {
      deliver(row(`agent:main:leaf-${index}`));
    }
    deliver(child);
    const overflow = row("agent:main:overflow");
    deliver(overflow);
    deliver(overflow);
    const recovered = prepare(child, prepared, recoveryRevision);
    expect(recovered.ancestor?.ancestorSessions).toEqual([
      { ...parent, ancestorRevision: recoveryRevision },
    ]);
    expect(recovered.ancestor?.ancestorSessionRefs).toBeUndefined();
    owner.deliver(recovered);
    expect(recovered.rows?.wire[1]).toHaveProperty("retain", false);
    owner.retire("agent:main:leaf-0", parent.agentId);
    owner.deliver(prepare(child, prepared));
    expect(prepare(child, prepared).ancestor?.ancestorSessionRefs).toHaveLength(1);
  } finally {
    await close();
  }
});
