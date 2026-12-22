import type { EnvironmentSummary } from "@openclaw/gateway-protocol";
import { describe, expect, it } from "vitest";
import type { SystemsInventoryRow } from "./systems-data.ts";
import {
  busyPercent,
  lastSeenAt,
  machineSessions,
  systemAbilities,
  workerHostId,
} from "./systems-fleet.ts";
import {
  fleetSeries,
  latestValue,
  mergeTelemetry,
  metricSeries,
  volumeSeries,
  type HostMeasurements,
  type SystemsTelemetrySample,
} from "./systems-telemetry.ts";

const MINUTE = 60_000;

function sample(at: number, stats: Partial<HostMeasurements> = {}): SystemsTelemetrySample {
  return {
    at,
    stats: { cpuCount: 4, memoryTotalBytes: 100, memoryFreeBytes: 40, ...stats },
  };
}

function row(
  id: string,
  fields: Partial<EnvironmentSummary> = {},
  extra: Partial<SystemsInventoryRow> = {},
): SystemsInventoryRow {
  return {
    environment: {
      id,
      type: id.startsWith("node:") ? "node" : "worker",
      status: "available",
      ...fields,
    },
    sessions: [],
    ...extra,
  };
}

describe("metricSeries", () => {
  it("derives network throughput between samples and ignores counter resets", () => {
    const history = [
      sample(0, { networkRxBytes: 1_000, networkTxBytes: 500 }),
      sample(MINUTE, { networkRxBytes: 61_000, networkTxBytes: 6_500 }),
      sample(2 * MINUTE, { networkRxBytes: 10, networkTxBytes: 10 }),
      sample(3 * MINUTE, { networkRxBytes: 6_010, networkTxBytes: 10 }),
    ];
    expect(metricSeries(history, "network", 0).map((point) => point.value)).toEqual([
      null,
      1_100,
      null,
      100,
    ]);
  });

  it("spans network rates across readings that carry no counters", () => {
    const history = [
      sample(0, { networkRxBytes: 0, networkTxBytes: 0 }),
      sample(MINUTE / 2),
      sample(MINUTE, { networkRxBytes: 6_000, networkTxBytes: 0 }),
      sample((3 * MINUTE) / 2),
    ];
    expect(metricSeries(history, "network", 0)).toEqual([
      { at: 0, value: null },
      { at: MINUTE, value: 100 },
    ]);
  });

  it("follows each volume by path and skips readings without volumes", () => {
    const disks = (data: number, boot: number) => [
      { path: "/data", totalBytes: 1_000, availableBytes: data },
      { path: "/", totalBytes: 500, availableBytes: boot },
    ];
    const history = [
      sample(0, { disks: disks(900, 400) }),
      sample(MINUTE),
      sample(2 * MINUTE, { disks: disks(800, 390) }),
    ];
    expect(volumeSeries(history, "/data", 0).map((point) => point.value)).toEqual([900, 800]);
    expect(volumeSeries(history, "/", 0).map((point) => point.value)).toEqual([400, 390]);
  });

  it("breaks the line across reporting gaps and clips to the visible range", () => {
    const history = [
      sample(0, { loadAverage: [1, 1, 1] }),
      sample(MINUTE, { loadAverage: [2, 1, 1] }),
      sample(20 * MINUTE, { loadAverage: [3, 2, 1] }),
    ];
    expect(metricSeries(history, "load", 0)).toEqual([
      { at: 0, value: 1 },
      { at: MINUTE, value: 2 },
      { at: 20 * MINUTE - 1, value: null },
      { at: 20 * MINUTE, value: 3 },
    ]);
    expect(metricSeries(history, "load5", MINUTE).map((point) => point.value)).toEqual([
      1,
      null,
      2,
    ]);
    expect(metricSeries(history, "memory", 20 * MINUTE)).toEqual([{ at: 20 * MINUTE, value: 60 }]);
    expect(
      latestValue([
        { at: 0, value: 5 },
        { at: 1, value: null },
      ]),
    ).toBeUndefined();
    expect(latestValue([{ at: 0, value: 5 }])).toBe(5);
  });
});

describe("fleetSeries", () => {
  it("sums each machine's latest reading at every sample time", () => {
    const first = [sample(0, { loadAverage: [1, 0, 0] }), sample(2, { loadAverage: [3, 0, 0] })];
    const second = [sample(1, { loadAverage: [10, 0, 0] })];
    expect(fleetSeries([first, second], "load", 0)).toEqual([
      { at: 0, value: 1 },
      { at: 1, value: 11 },
      { at: 2, value: 13 },
    ]);
  });

  it("leaves unknown instants as gaps and stops carrying a silent machine", () => {
    const quiet = [sample(0, { loadAverage: [2, 0, 0] })];
    const busy = [
      sample(0, { loadAverage: [1, 0, 0] }),
      sample(10 * MINUTE, { loadAverage: [3, 0, 0] }),
    ];
    expect(fleetSeries([quiet, busy], "load", 0)).toEqual([
      { at: 0, value: 3 },
      { at: 10 * MINUTE - 1, value: null },
      { at: 10 * MINUTE, value: 3 },
    ]);
    expect(fleetSeries([[sample(0)], [sample(MINUTE)]], "load", 0)).toEqual([
      { at: 0, value: null },
      { at: MINUTE, value: null },
    ]);
  });
});

describe("mergeTelemetry", () => {
  it("orders, de-duplicates and trims history, keeping identity when nothing is new", () => {
    const now = 7 * 60 * MINUTE;
    const current = [sample(2 * 60 * MINUTE), sample(3 * 60 * MINUTE)];
    expect(mergeTelemetry(current, [sample(3 * 60 * MINUTE)], now)).toBe(current);
    const merged = mergeTelemetry(
      current,
      [sample(0), sample(2.5 * 60 * MINUTE), sample(3 * 60 * MINUTE)],
      now,
    );
    expect(merged.map((entry) => entry.at / MINUTE)).toEqual([120, 150, 180]);
  });
});

describe("fleet helpers", () => {
  it("groups raw commands into plain abilities", () => {
    const node = row("node:mac", {
      capabilities: ["system", "browser", "mcp", "local-inference"],
      invocableCommands: ["system.run", "fs.listDir", "desktop.stream"],
    });
    expect(systemAbilities(node).map((ability) => ability.id)).toEqual([
      "commands",
      "files",
      "browser",
      "screen",
      "models",
      "mcp",
    ]);
    expect(systemAbilities(row("node:phone", { capabilities: ["camera"] }))).toEqual([
      { id: "camera", icon: "camera" },
    ]);
  });

  it("places device-folder workspaces and their sessions on the host machine", () => {
    const session = (key: string) =>
      ({ key }) as SystemsInventoryRow["sessions"][number]["session"];
    const host = row(
      "node:mac",
      {},
      { sessions: [{ kind: "exec-binding", session: session("a") }] },
    );
    const folder = row(
      "worker:folder",
      {
        worker: {
          providerId: "device",
          profileId: "device:mac",
          state: "attached",
          ageMs: 1,
          attachedSessionIds: [],
          tunnelStatus: "stopped",
        },
      },
      {
        sessions: [
          { kind: "placement", session: session("b") },
          { kind: "retained-placement", session: session("c") },
          { kind: "runner", session: session("a") },
        ],
      },
    );
    expect(workerHostId(folder)).toBe("node:mac");
    expect(workerHostId(host)).toBeUndefined();
    expect(machineSessions(host, [host, folder]).map((relation) => relation.session.key)).toEqual([
      "a",
      "b",
    ]);
  });

  it("reports busy as a share of every core", () => {
    const node = row(
      "node:mac",
      {},
      {
        node: {
          nodeId: "mac",
          hostStats: {
            cpuCount: 8,
            loadAverage: [12, 1, 1],
            memoryTotalBytes: 1,
            memoryFreeBytes: 1,
            updatedAtMs: 1,
          },
        },
      },
    );
    expect(busyPercent(node)).toBe(100);
    expect(busyPercent(row("node:quiet"))).toBeUndefined();
  });

  it("dates an offline machine by its last report, not its last connect", () => {
    const node = row(
      "node:mac",
      { status: "unavailable", lastSeenAtMs: 1_000 },
      {
        node: {
          nodeId: "mac",
          lastSeenAtMs: 1_000,
          hostStats: { cpuCount: 8, memoryTotalBytes: 1, memoryFreeBytes: 1, updatedAtMs: 5_000 },
        },
      },
    );
    expect(lastSeenAt(node)).toBe(5_000);
    expect(lastSeenAt(row("node:never"))).toBeUndefined();
  });
});
