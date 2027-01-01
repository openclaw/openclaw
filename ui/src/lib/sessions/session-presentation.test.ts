import { describe, expect, it, onTestFinished } from "vitest";
import { registerListener } from "../../../../src/shared/listeners.js";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { sessionRequest } from "./hydration-family.test-support.ts";
import { createSessionCapability } from "./index.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import type { SessionGateway } from "./session-capability.ts";

const row: GatewaySessionRow = {
  key: "agent:main:dashboard:museum",
  kind: "direct",
  sessionId: "museum-session",
  derivedTitle: "Museum itinerary",
  updatedAt: 1,
};
const target = { key: row.key, agentId: "main" };
const query = { agentId: "main", search: "e", limit: 2 };
function harness() {
  let result = sessionsResult([row], 1);
  let holding = false;
  const pending = createDeferred<SessionsListResult>();
  const client = createTestGatewayClient(
    sessionRequest({
      "sessions.subscribe": () => ({ subscribed: true }),
      "sessions.list": () => (holding ? pending.promise : result),
    }),
  );
  let snapshot: SessionGateway["snapshot"] = {
    client,
    phase: "connected",
    hello: {
      ...gatewayHelloForMethods([]),
      auth: { method: "token", role: "operator", scopes: ["operator.admin"] },
    },
    selfUser: { id: "one" },
  };
  const listeners = new Set<Parameters<SessionGateway["subscribe"]>[0]>();
  const selectionListeners = new Set<() => void>();
  const selection = {
    state: { selectedId: "main" },
    subscribe: (listener: () => void) => registerListener(selectionListeners, listener),
  };
  const gateway = {
    connection: { gatewayUrl: "ws://museum.test", token: "synthetic-test-token" },
    connectionRevision: 0,
    get snapshot() {
      return snapshot;
    },
    subscribe: (listener: Parameters<SessionGateway["subscribe"]>[0]) =>
      registerListener(listeners, listener),
    subscribeEvents: () => () => undefined,
  } satisfies SessionGateway;
  const sessions = createSessionCapability(gateway, selection);
  onTestFinished(() => {
    pending.resolve(sessionsResult([], 5));
    sessions.dispose();
  });
  return {
    sessions,
    gateway,
    client,
    setResult(next: SessionsListResult) {
      result = next;
      holding = false;
    },
    hold() {
      holding = true;
      return pending;
    },
    publish(patch: Partial<SessionGateway["snapshot"]>) {
      snapshot = { ...snapshot, ...patch };
      listeners.forEach((listener) => listener(snapshot));
    },
    select(agentId: string) {
      selection.state.selectedId = agentId;
      selectionListeners.forEach((listener) => listener());
    },
  };
}
describe("session roster presentation", () => {
  it("presents accepted history while the first canonical roster is pending", async () => {
    const h = harness();
    h.hold();
    h.publish({ phase: "reconnecting", client: null });
    h.publish({ phase: "connected", client: h.client });
    h.sessions.reconcile(row);
    expect(h.sessions.canonicalListRevision).toBe(0);
    expect(h.sessions.canonicalListReady).toBe(false);
    expect(h.sessions.presentation.result?.sessions[0]?.derivedTitle).toBe(row.derivedTitle);
  });
  it("retains the paired roster through reconnect partial reads, then accepts canonical changes", async () => {
    const h = harness();
    await h.sessions.refresh({ agentId: "main" });
    const presentation = h.sessions.presentation;
    expect(h.sessions.canonicalListReady).toBe(true);
    const reconnect = h.hold();
    h.publish({ phase: "reconnecting" });
    expect(h.sessions.state.result).toBeNull();
    expect(h.sessions.presentation).toBe(presentation);
    h.publish({ phase: "connected" });
    h.sessions.reconcile({ ...row, derivedTitle: "Partial" });
    expect(h.sessions.presentation).toBe(presentation);
    expect(h.sessions.canonicalListReady).toBe(false);
    reconnect.resolve(sessionsResult([{ ...row, derivedTitle: "Renamed" }], 2));
    await expect
      .poll(() => h.sessions.presentation.result?.sessions[0]?.derivedTitle)
      .toBe("Renamed");
    expect(h.sessions.presentation.agentId).toBe("main");
    expect(h.sessions.canonicalListReady).toBe(true);
    h.setResult(sessionsResult([{ ...row, derivedTitle: "" }], 3));
    await h.sessions.refresh({ agentId: "main", force: true });
    expect(h.sessions.presentation.result?.sessions[0]?.derivedTitle).toBe("");
    h.setResult(sessionsResult([], 4));
    await h.sessions.refresh({ agentId: "main", force: true });
    expect(h.sessions.presentation.result?.sessions).toEqual([]);
  });
  it("rejects a pre-denial reply from an unseeded auxiliary observation", () => {
    const { sessions } = harness();
    const auxiliary = sessions.observeRow(target, () => {});
    const access = sessions.observeRow(target, () => {}, { withdrawOnAbsence: true });
    const other = {
      ...row,
      key: "agent:main:another",
      sessionId: "another",
      derivedTitle: "Other",
    };
    const otherObservation = sessions.observeRow({ key: other.key, agentId: "main" }, () => {});
    const earlier = auxiliary.captureReconcile();
    const earlierHistory = sessions.captureReconcile();
    const earlierOtherHistory = sessions.captureReconcile();
    access.captureReconcile()(undefined);
    earlier(row);
    expect(access.row).toBeNull();
    expect(auxiliary.row).toBeNull();
    const staleHistory = earlierHistory(row, undefined, { resultAgentId: "main" });
    expect(access.row).toBeNull();
    expect(auxiliary.row).toBeNull();
    expect(staleHistory).toBe(false);
    expect(earlierOtherHistory(other, undefined, { resultAgentId: "main" })).toBe(true);
    expect(otherObservation.row).toEqual(other);
    const pendingDenial = access.captureReconcile();
    auxiliary.captureReconcile()(row);
    pendingDenial(undefined);
    expect(access.row).toEqual(row);
    access.captureReconcile()(undefined);
    expect(access.row).toBeNull();
    expect(sessions.captureReconcile()(row, undefined, { resultAgentId: "main" })).toBe(true);
    expect(access.row).toEqual(row);
    expect(otherObservation.row).toEqual(other);
  });
  it.each([
    {
      name: "qualified session without an agent in the history result",
      history: row,
      target,
      options: undefined,
      grantOptions: undefined,
    },
    {
      name: "global session with an explicitly selected agent",
      history: { ...row, key: "global", kind: "global" as const },
      target: { key: "global", agentId: "work" },
      options: { selectedGlobalAgentId: "work" },
      grantOptions: undefined,
    },
    {
      name: "global session with its agent on the row",
      history: { ...row, key: "global", kind: "global" as const, agentId: "work" },
      target: { key: "global", agentId: "work" },
      options: undefined,
      grantOptions: undefined,
    },
    {
      name: "global session with the default agent",
      history: { ...row, key: "global", kind: "global" as const },
      target: { key: "global", agentId: "main" },
      options: undefined,
      grantOptions: { selectedGlobalAgentId: "main" },
    },
  ])(
    "does not revive a withdrawn $name",
    ({ history, target: observed, options, grantOptions }) => {
      const { sessions } = harness();
      const access = sessions.observeRow(observed, () => {}, { withdrawOnAbsence: true });
      const earlier = sessions.captureReconcile();
      access.captureReconcile()(undefined);
      expect(earlier(history, undefined, options)).toBe(false);
      expect(access.row).toBeNull();
      expect(sessions.captureReconcile()(history, undefined, grantOptions ?? options)).toBe(true);
      expect(access.row).toEqual(history);
    },
  );
  it.each(["descriptor", "history"])(
    "reopens a withdrawn unlisted session with a replacement ID from fresh %s",
    (source) => {
      const { sessions } = harness();
      const observe = () => sessions.observeRow(target, () => {}, { withdrawOnAbsence: true });
      let access = observe();
      const read = () =>
        source === "descriptor" ? access.captureReconcile() : sessions.captureReconcile();
      read()(row);
      expect(access.row).toEqual(row);
      const earlier = sessions.captureReconcile();
      access.captureReconcile()(undefined);
      expect(access.row).toBeNull();
      access.dispose();

      access = observe();
      const replacement = { ...row, sessionId: "replacement" };
      expect(earlier(replacement)).toBe(false);
      expect(access.row).toBeNull();
      read()(replacement);
      expect(access.row).toEqual(replacement);
      expect(sessions.canonicalListRevision).toBe(0);
    },
  );
  it("keeps global withdrawals scoped to their agent", () => {
    const { sessions } = harness();
    const main = { ...row, key: "global", kind: "global" as const, agentId: "main" };
    const work = { ...main, agentId: "work", sessionId: "work-session" };
    const access = sessions.observeRow({ key: "global", agentId: "main" }, () => {}, {
      withdrawOnAbsence: true,
    });
    const other = sessions.observeRow({ key: "global", agentId: "work" }, () => {});
    const earlierMain = sessions.captureReconcile();
    const earlierWork = sessions.captureReconcile();
    access.captureReconcile()(undefined);
    expect(earlierMain(main)).toBe(false);
    expect(earlierWork(work)).toBe(true);
    expect(access.row).toBeNull();
    expect(other.row).toEqual(work);
    expect(sessions.captureReconcile()(main)).toBe(true);
    expect(access.row).toEqual(main);
    expect(other.row).toEqual(work);
  });
  it("publishes fresh global history only to an identified agent", () => {
    const { sessions } = harness();
    const global = { ...row, key: "global", kind: "global" as const };
    const access = sessions.observeRow({ key: "global", agentId: "main" }, () => {}, {
      withdrawOnAbsence: true,
    });
    expect(sessions.captureReconcile()(global)).toBe(true);
    expect(access.row).toBeNull();
    expect(sessions.captureReconcile()(global, undefined, { selectedGlobalAgentId: "main" })).toBe(
      true,
    );
    expect(access.row).toEqual(global);
  });
  it.each(["primary", "managed"])(
    "only lets a later lookup deny a %s roster grant",
    async (source) => {
      const h = harness();
      const pending = h.hold();
      const access = h.sessions.observeRow(target, () => {}, { withdrawOnAbsence: true });
      const auxiliary = h.sessions.observeRow(target, () => {});
      const stale = auxiliary.captureReconcile();
      access.captureReconcile()(undefined);
      const earlier = access.captureReconcile();
      const managed = source === "managed" ? h.sessions.observeList(query, () => {}) : undefined;
      const refresh = managed
        ? managed.refresh()
        : h.sessions.refresh({ agentId: "main", force: true });
      const later = access.captureReconcile();
      pending.resolve(sessionsResult([row]));
      await refresh;
      const result = () =>
        managed ? h.sessions.listSnapshot(query).result : h.sessions.presentation.result;
      expect(access.row).toEqual(row);
      earlier(undefined);
      expect(access.row).toEqual(row);
      stale({ ...row, updatedAt: 2, derivedTitle: "Stale title" });
      expect(access.row).toEqual(row);
      expect(result()?.sessions).toEqual([row]);
      later(undefined);
      expect(access.row).toBeNull();
      expect(result()?.sessions).toEqual([]);
    },
  );
  it.each(["refresh", "reconnect"])(
    "withdraws only the denied row before and after a pending %s",
    async (phase) => {
      const h = harness();
      const other = { ...row, key: "agent:main:other", sessionId: "other", derivedTitle: "Other" };
      h.setResult(sessionsResult([row, other]));
      await h.sessions.refresh({ agentId: "main" });
      let visible: SessionsListResult | null = null;
      const managed = h.sessions.observeList(query, (snapshot) => {
        visible = snapshot.result;
      });
      onTestFinished(managed.dispose);
      await managed.refresh();
      const pending = h.hold();
      if (phase === "reconnect") {
        h.publish({ phase: "reconnecting" });
        h.publish({ phase: "connected" });
      }
      const canonical = createDeferred();
      const refresh =
        phase === "refresh"
          ? h.sessions.refresh({ agentId: "main", force: true })
          : canonical.promise;
      const access = h.sessions.observeRow(target, () => {}, { withdrawOnAbsence: true });
      onTestFinished(access.dispose);
      expect(access.row).toEqual(phase === "refresh" ? row : null);
      expect(h.sessions.presentation.result?.sessions).toEqual([row, other]);
      const delivered: Array<SessionsListResult | null> = [];
      h.sessions.subscribe(() => {
        delivered.push(h.sessions.presentation.result);
        if (h.sessions.canonicalListReady) {
          canonical.resolve();
        }
      });
      expect(visible).toMatchObject({ sessions: [row, other] });
      access.captureReconcile()(undefined);
      expect(visible).toMatchObject({ sessions: [other], count: 1 });
      expect(h.sessions.listSnapshot(query).result).toBe(visible);
      expect(h.sessions.presentation.result?.sessions).toEqual([other]);
      expect(delivered[0]?.sessions).toEqual([other]);
      expect(h.sessions.canonicalListReady).toBe(phase === "refresh");
      const updated = { ...other, derivedTitle: "Updated", updatedAt: 2 };
      pending.resolve(sessionsResult([row, updated], 2));
      await refresh;
      expect(h.sessions.state.result?.sessions).toEqual([updated]);
      expect(h.sessions.presentation.result?.sessions).toEqual([updated]);
      expect(access.row).toBeNull();
      h.setResult(sessionsResult([row], 3));
      await h.sessions.refresh({ agentId: "main", force: true });
      expect(access.row).toEqual(row);
    },
  );
  it.each([
    "credential",
    "gateway",
    "profile",
    "connected-profile",
    "selection",
    "dispose",
  ] as const)("retires retained metadata for %s before listeners can read it", async (boundary) => {
    const h = harness();
    await h.sessions.refresh({ agentId: "main" });
    h.hold();
    if (boundary !== "connected-profile") {
      h.publish({ phase: "reconnecting" });
    }
    const observed: Array<SessionsListResult | null> = [];
    h.sessions.subscribe(() => observed.push(h.sessions.presentation.result));
    if (boundary === "credential") {
      h.gateway.connectionRevision += 1;
      h.publish({});
    } else if (boundary === "gateway") {
      h.gateway.connection.gatewayUrl = "ws://other.test";
      h.publish({});
    } else if (boundary === "profile" || boundary === "connected-profile") {
      h.publish({ phase: "connected", selfUser: { id: "two" } });
    } else if (boundary === "selection") {
      h.select("writer");
    } else {
      h.sessions.dispose();
    }
    expect(h.sessions.presentation).toEqual({ result: null, agentId: null });
    if (boundary === "connected-profile") {
      expect(h.sessions.captureBootRoster()).toBeNull();
    }
    if (boundary !== "dispose") {
      expect(observed.length).toBeGreaterThan(0);
    }
    expect(observed.every((result) => result === null)).toBe(true);
  });
});
