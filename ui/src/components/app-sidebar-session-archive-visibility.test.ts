import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createSessionCapabilityHarness,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayEventFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { projectSidebarAgentVisibility } from "./app-sidebar-session-archive-visibility.ts";
import type { SidebarSessionStatusFilter } from "./app-sidebar-session-types.ts";
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { SessionDataOwner } from "./session-data.ts";

function project(rows: GatewaySessionRow[], statusFilter: SidebarSessionStatusFilter, now = 100) {
  return projectSidebarAgentVisibility(
    {
      sessionData: new SessionDataOwner(createSessionDataHost(), () => undefined),
      sessionDataContext: {
        sessions: {
          deletionState: () => undefined,
          archiveVisibility: (key) =>
            rows.find((row) => row.key === key)?.archived ? "archived" : undefined,
        },
      },
      sessionsStatusFilter: statusFilter,
      sessionsShowSystem: false,
      gatewayTimeForSavedPin: () => now,
    },
    "main",
    rows,
  );
}

afterEach(() => vi.useRealTimers());

describe("sidebar snooze visibility", () => {
  const rows: GatewaySessionRow[] = [
    { key: "awake", kind: "direct" },
    { key: "snoozed", kind: "direct", snoozedUntil: 200, pinned: true },
    { key: "expired", kind: "direct", snoozedUntil: 100 },
    { key: "archived", kind: "direct", archived: true, snoozedUntil: 200 },
  ];
  it.each([
    ["active", ["awake", "expired"]],
    ["snoozed", ["snoozed"]],
    ["archived", ["archived"]],
    ["all", ["awake", "snoozed", "expired", "archived"]],
  ] as const)("shows the expected rows in %s", (filter, keys) => {
    expect(project(rows, filter).rows.map((row) => row.key)).toEqual(keys);
  });

  it("applies snooze and wake publications immediately without a pending visibility state or list read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
    const row: GatewaySessionRow = {
      key: "agent:main:snooze",
      sessionId: "snooze-id",
      kind: "direct",
      updatedAt: 100,
    };
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.subscribe") {
        return { subscribed: true };
      }
      if (method === "sessions.list") {
        return sessionsResult([row], 100);
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const client = createTestGatewayClient(request);
    const { sessions, emitEvent } = createSessionCapabilityHarness(client.request.bind(client));
    await sessions.refresh({ agentId: "main", force: true });
    const reads = request.mock.calls.filter(([method]) => method === "sessions.list").length;
    for (const snoozed of [true, false]) {
      const changed = {
        ...row,
        updatedAt: snoozed ? 101 : 102,
        ...(snoozed ? { snoozedUntil: 200, snoozedAt: 101 } : {}),
      };
      emitEvent(
        gatewayEventFrame("sessions.changed", {
          sessionKey: row.key,
          reason: "patch",
          ts: changed.updatedAt,
          session: changed,
          ancestorSessions: [],
        }),
      );
      expect(
        project(sessions.state.result?.sessions ?? [], "active").rows.map((entry) => entry.key),
      ).toEqual(snoozed ? [] : [row.key]);
      expect(sessions.archiveVisibility(row.key)).toBeUndefined();
    }
    expect(request.mock.calls.filter(([method]) => method === "sessions.list")).toHaveLength(reads);
  });
});

describe("sidebar child link visibility", () => {
  const parentKey = "agent:main:subagent:helper";
  const listed: GatewaySessionRow = { key: "agent:main:dashboard:listed", kind: "direct" };
  const unlisted = "agent:main:dashboard:unlisted";
  const publication = "agent:main:dashboard:github-publication-e205588962dd675361e7676e2da8088e";

  function childVisibility(
    params: {
      loaded?: boolean;
      loading?: boolean;
      error?: boolean;
      showSystem?: boolean;
      rows?: readonly GatewaySessionRow[];
    },
    sessionData = new SessionDataOwner(createSessionDataHost(), () => undefined),
  ) {
    sessionData.childSessionRowsByParent = params.loaded
      ? { [parentKey]: params.rows ?? [listed] }
      : {};
    sessionData.loadedChildSessionKeys = new Set(params.loaded ? [parentKey] : []);
    sessionData.loadingChildSessionKeys = new Set(params.loading ? [parentKey] : []);
    sessionData.childSessionErrorsByParent = new Map(params.error ? [[parentKey, "failed"]] : []);
    const { isChildSessionVisible } = projectSidebarAgentVisibility(
      {
        sessionData,
        sessionDataContext: undefined,
        sessionsStatusFilter: "active",
        sessionsShowSystem: params.showSystem ?? false,
        gatewayTimeForSavedPin: () => 100,
      },
      "main",
      [],
    );
    return (key: string) => isChildSessionVisible(parentKey, key);
  }

  it("keeps the settled window's answer while that window refreshes", () => {
    const settled = childVisibility({ loaded: true });
    const refreshing = childVisibility({ loaded: true, loading: true });
    for (const visible of [settled, refreshing]) {
      expect(visible(listed.key)).toBe(true);
      expect(visible(unlisted)).toBe(false);
    }
  });

  it("checks a complete child window in linear work and follows its replacement", () => {
    const data = new SessionDataOwner(createSessionDataHost(), () => undefined);
    const keys = Array.from({ length: 256 }, (_, i) => `agent:main:subagent:child-${i}`);
    let keyReads = 0;
    const rows = keys.map((key): GatewaySessionRow => ({
      kind: "direct",
      get key() {
        keyReads++;
        return key;
      },
    }));
    const visible = childVisibility({ loaded: true, rows }, data);
    const otherView = childVisibility({ loaded: true, rows }, data);
    keyReads = 0;
    expect(keys.some((key) => visible(`${key}-missing`))).toBe(false);
    expect(otherView(unlisted)).toBe(false);
    expect(keyReads).toBeLessThanOrEqual(rows.length);
    expect(keys.every(visible)).toBe(true);

    data.childSessionRowsByParent = { [parentKey]: [listed] };
    expect(visible(keys[0]!)).toBe(false);
    expect(visible(listed.key)).toBe(true);
  });

  it("retains unconfirmed links before the first window and after a failed read", () => {
    expect(childVisibility({})(unlisted)).toBe(true);
    expect(childVisibility({ loading: true })(unlisted)).toBe(true);
    expect(childVisibility({ error: true })(unlisted)).toBe(true);
  });

  it("hides unloaded GitHub publication links unless system sessions are shown", () => {
    expect(childVisibility({ loading: true })(publication)).toBe(false);
    expect(childVisibility({ loading: true, showSystem: true })(publication)).toBe(true);
  });
});
