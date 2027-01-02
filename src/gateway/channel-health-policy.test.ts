import { expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  evaluateChannelHealth,
  isChannelAccountStopped,
  resolveChannelHealthState,
  resolveChannelRestartReason,
} from "./channel-health-policy.js";

const policy = {
  channelId: "discord",
  now: 100_000,
  channelConnectGraceMs: 10_000,
  staleEventThresholdMs: 30_000,
};

function evaluateHealth(
  account: Record<string, unknown>,
  opts: { now?: number; channelId?: string } = {},
) {
  return evaluateChannelHealth(
    { running: true, enabled: true, configured: true, ...account },
    { ...policy, ...opts },
  );
}

const reconnect = (lastDisconnect: unknown, lastStartAt = 0) => ({
  connected: false,
  lifecycle: "recovering",
  lastStartAt,
  lastDisconnect,
});
const inheritedTransport = {
  connected: true,
  lastStartAt: 50_000,
  lastTransportActivityAt: 10_000,
};
const oldRun = (connected: boolean) => ({
  connected,
  activeRuns: 1,
  lastRunActivityAt: 30 * 60_000 - 1_000,
  activeRunStartedAt: 4 * 60_000,
});
const unmanaged = {
  running: false,
  linked: false,
  terminalDisconnect: true,
  lifecycle: "blocked",
  ingressUnavailable: true,
};

it.each<[Record<string, unknown>, boolean, string, { now?: number; channelId?: string }?]>([
  [{ running: false, linked: false }, true, "unmanaged"],
  [{ connected: false, lifecycle: "starting", lastStartAt: 95_000 }, true, "startup-connect-grace"],
  [{ lifecycle: "stopped" }, false, "not-running"],
  [{ running: false, terminalDisconnect: true, linked: false }, false, "terminal-disconnect"],
  [{ running: true, connected: true, terminalDisconnect: true }, true, "healthy"],
  [
    { running: false, linked: false, restartPending: true, ingressUnavailable: true },
    false,
    "ingress-unavailable",
  ],
  [
    {
      connected: false,
      lastStartAt: 70_000,
      busy: true,
      activeRuns: 1,
      lastRunActivityAt: 69_000,
    },
    false,
    "disconnected",
  ],
  [reconnect({ at: 95_000 }), true, "reconnect-grace"],
  [reconnect({ at: 50_000 }), true, "reconnect-grace", { now: 169_999 }],
  [reconnect({ at: 50_000 }), false, "disconnected", { now: 170_000 }],
  [{ ...reconnect({ at: 50_000 }), busy: true }, true, "reconnect-grace", { now: 169_999 }],
  [{ ...reconnect({ at: 50_000 }), busy: true }, false, "disconnected", { now: 170_000 }],
  [reconnect({ at: -20_001 }), false, "disconnected"],
  [reconnect("socket closed"), false, "disconnected"],
  [reconnect({ at: Number.NaN }), false, "disconnected"],
  [reconnect({ at: 79_000 }, 80_000), false, "disconnected"],
  [oldRun(false), false, "stuck", { now: 30 * 60_000 }],
  [oldRun(true), true, "busy", { now: 30 * 60_000 }],
  [inheritedTransport, true, "healthy", { now: 75_000, channelId: "slack" }],
  [inheritedTransport, false, "stale-socket", { now: 140_000, channelId: "slack" }],
  [{ ...unmanaged, enabled: false }, true, "unmanaged"],
  [{ ...unmanaged, configured: false }, true, "unmanaged"],
])("evaluates %j as %s/%s with %j", (snapshot, healthy, reason, options) => {
  expect(evaluateHealth(snapshot, options)).toEqual({ healthy, reason });
});

it.each([
  [{ connected: false, lifecycle: "starting", lastStartAt: 39_000 }, true, "startup-connect-grace"],
  [{ connected: false, lifecycle: "recovering", lastStartAt: 39_000 }, false, "disconnected"],
  [{ connected: true, lifecycle: "blocked" }, false, "blocked"],
  [{ connected: true, ingressUnavailable: true }, false, "ingress-unavailable"],
  [{ connected: true, busy: true, lastRunActivityAt: 0 }, false, "stuck"],
  [{ connected: true, lastStartAt: 41_000 }, false, "stale-socket"],
  [{ connected: true, lastTransportActivityAt: 0 }, false, "stale-socket"],
] as const)(
  "limits an in-flight request to its healthy lifecycle: %j",
  (snapshot, healthy, reason) => {
    const now = 40 * 60_000;
    const startedAt = 40_000;
    expect(
      evaluateHealth(
        {
          lastTransportActivityAt: startedAt,
          activeTransportRequest: { startedAt, deadlineAt: now + 1 },
          ...snapshot,
        },
        { now },
      ),
    ).toEqual({ healthy, reason });
  },
);

it.each([
  [0, 600_000, true],
  [119_999, 600_000, true],
  [120_000, 600_000, false],
  [120_001, 600_000, false],
  [-1, 600_000, false],
  [30_000, 270_000, false],
  [30_000, 270_001, true],
  [30_000, 45_000, false],
] as const)(
  "checks recovery poll admission at %i ms and expiry after %i ms",
  (offset, timeout, healthy) => {
    const at = 200_000;
    const startedAt = at + offset;
    const snapshot = {
      ...reconnect({ at }, 1_000),
      lastConnectedAt: at - 1,
      mode: "polling",
      activeTransportRequest: { startedAt, deadlineAt: startedAt + timeout },
    };
    expect(evaluateHealth(snapshot, { now: at + 300_000, channelId: "telegram" })).toEqual({
      healthy,
      reason: healthy ? "reconnect-grace" : "disconnected",
    });
  },
);

it.each([
  { mode: "webhook" },
  { lifecycle: "ready" },
  { lastStartAt: 200_001 },
  { lastConnectedAt: 200_001 },
  { lastDisconnect: "unavailable" },
  { lastDisconnect: { at: Number.NaN } },
  { lastDisconnect: { at: 210_001 } },
  { activeTransportRequest: undefined },
] as const)("rejects a recovery request outside its transport lifetime: %j", (patch) => {
  expect(
    evaluateHealth(
      {
        ...reconnect({ at: 200_000 }, 1_000),
        mode: "polling",
        activeTransportRequest: { startedAt: 210_000, deadlineAt: 810_000 },
        ...patch,
      },
      { now: 500_000, channelId: "telegram" },
    ),
  ).toEqual({ healthy: false, reason: "disconnected" });
});

it.each([
  [undefined, 120_000, false],
  [0, 120_000, false],
  [-1, 120_000, false],
  [5_000, 5_000, false],
  [240_000, 240_000, false],
  [undefined, 120_000, true],
  [5_000, 5_000, true],
  [240_000, 120_000, true],
] as const)(
  "uses reconnect grace %s (%i ms, first recovery %s)",
  (configured, grace, firstRecovery) => {
    const at = 600_000;
    const snapshot = {
      ...reconnect({ at }, 1_000),
      lastConnectedAt: firstRecovery ? null : at - 100,
      mode: "polling",
    };
    setRuntimeConfigSnapshot({
      timeouts:
        configured === undefined
          ? {}
          : { "gateway.channel-health.channel-reconnect-grace": configured },
    });
    try {
      const check = (now: number, startedAt?: number) =>
        evaluateHealth(
          {
            ...snapshot,
            ...(startedAt !== undefined
              ? { activeTransportRequest: { startedAt, deadlineAt: startedAt + 600_000 } }
              : {}),
          },
          { now, channelId: "telegram" },
        );
      const end = at + grace;
      const degraded = { healthy: true, reason: "reconnect-grace" };
      const disconnected = { healthy: false, reason: "disconnected" };
      expect(check(end - 1)).toEqual(degraded);
      expect(check(end)).toEqual(disconnected);
      expect(check(end + 599_998, end - 1)).toEqual(degraded);
      expect(check(end + 599_999, end - 1)).toEqual(disconnected);
      expect(check(end + 1, end)).toEqual(disconnected);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  },
);

it.each([
  [null, undefined, "disconnected", 240_000],
  [999, undefined, "disconnected", 240_000],
  [null, 6_999, "reconnect-grace", 5_000],
  [null, 7_000, "disconnected", 5_000],
  [null, 120_999, "reconnect-grace", 240_000],
  [null, 121_000, "reconnect-grace", 240_000],
  [999, 121_999, "reconnect-grace", 240_000],
  [null, 122_000, "disconnected", 240_000],
  [null, 122_001, "disconnected", 240_000],
  [1_500, undefined, "reconnect-grace", 240_000],
] as const)(
  "bounds first polling recovery by reconnect grace and the startup cap (%s, %s)",
  (lastConnectedAt, startedAt, reason, graceMs) => {
    setRuntimeConfigSnapshot({
      timeouts: { "gateway.channel-health.channel-reconnect-grace": graceMs },
    });
    try {
      const result = evaluateChannelHealth(
        {
          running: true,
          connected: false,
          mode: "polling",
          lifecycle: "recovering",
          lastStartAt: 1_000,
          lastConnectedAt,
          lastDisconnect: { at: 2_000 },
          ...(startedAt !== undefined
            ? { activeTransportRequest: { startedAt, deadlineAt: startedAt + 600_000 } }
            : {}),
        },
        { ...policy, channelId: "telegram", channelConnectGraceMs: 120_000, now: 131_000 },
      );
      expect(result).toEqual({ healthy: reason !== "disconnected", reason });
    } finally {
      clearRuntimeConfigSnapshot();
    }
  },
);

it("preserves authored terminal detail above the shared blocked projection", () => {
  const snapshot = {
    enabled: true,
    configured: true,
    running: false,
    connected: false,
    terminalDisconnect: true,
    lifecycle: "blocked",
    healthState: "conflict",
  } satisfies Parameters<typeof resolveChannelHealthState>[0];
  expect(evaluateHealth(snapshot)).toEqual({ healthy: false, reason: "terminal-disconnect" });
  expect(resolveChannelHealthState(snapshot, policy)).toBe("conflict");
});

it("shows reconnect grace in channel status", () => {
  expect(
    resolveChannelHealthState(
      { running: true, connected: false, lastDisconnect: { at: 95_000 } },
      policy,
    ),
  ).toBe("reconnect-grace");
});

it("maps not-running + high reconnect attempts to gave-up", () => {
  expect(
    resolveChannelRestartReason(
      { running: false, reconnectAttempts: 10 },
      { healthy: false, reason: "not-running" },
    ),
  ).toBe("gave-up");
});

it.each([
  [{ lifecycle: "stopped", running: false }, true],
  [{ lifecycle: "blocked", terminalDisconnect: true, running: false }, true],
  [{ lifecycle: "blocked", running: true }, false],
  [{ lifecycle: "recovering", running: false }, false],
  [{ lifecycle: "ready", running: true }, false],
  [undefined, false],
] as const)("reads %j as stopped: %s", (snapshot, stopped) => {
  expect(isChannelAccountStopped(snapshot)).toBe(stopped);
});
