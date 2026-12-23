import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

export async function measureArchiveTitleGateway(params: {
  search: string;
  verify: boolean;
  root: string;
  repetitions: number;
}) {
  const port = await getFreePort();
  const sample = channel("openclaw.session.projection.sample");
  const work = channel("openclaw.session.projection");
  let pending: boolean | undefined;
  let dirty = 0;
  let reads = 0;
  let batches = 0;
  let sharedRows = 0;
  let sharedBatches = 0;
  const observe = (event: unknown) => {
    if (isRecord(event)) {
      if (typeof event.pending === "boolean" && typeof event.dirty === "number") {
        pending = event.pending;
        dirty = event.dirty;
      }
      if (params.verify && Array.isArray(event.reads)) {
        reads += event.reads.length;
        batches++;
      }
      if (params.verify && typeof event.sharedRows === "number") {
        sharedRows += event.sharedRows;
        sharedBatches++;
      }
    }
  };
  work.subscribe(observe);
  const snapshot = () => {
    if (!params.verify) {
      work.subscribe(observe);
    }
    sample.publish(undefined);
    if (!params.verify) {
      work.unsubscribe(observe);
    }
    return {
      pending,
      dirty,
      ...(params.verify
        ? { reads, batches, readsScope: "agent-store", sharedRows, sharedBatches }
        : {}),
    };
  };
  const settle = async () => {
    const deadline = performance.now() + 120_000;
    while (snapshot().pending !== false) {
      assert(performance.now() < deadline, "Session projection did not settle");
      await delay(1);
    }
    assert.equal(dirty, 0);
  };
  const { sessionChanges } = await import("../../src/sessions/session-row-changes.js");
  const { startGatewayServer } = await import("../../src/gateway/server.js");
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  const peer = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
  try {
    await peer.waitOpen();
    const connected = await peer.request("connect", {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { id: "gateway-client", version: "dev", platform: process.platform, mode: "backend" },
      role: "operator",
      scopes: ["operator.admin", "operator.read"],
      caps: [],
    });
    assert(connected.ok, JSON.stringify(connected.error));
    await server.startupSettled;
    if (!params.verify) {
      work.unsubscribe(observe);
    }
    const ready = performance.now();
    let quiet = 0;
    while (quiet < 2) {
      assert(performance.now() - ready < 120_000, "Gateway did not become idle");
      const before = process.cpuUsage();
      await delay(500);
      const used = process.cpuUsage(before);
      quiet = !snapshot().pending && used.user + used.system < 50_000 ? quiet + 1 : 0;
    }
    await settle();
    const startupWaitMs = performance.now() - ready;
    const query = {
      source: "command-palette",
      rowMode: "compact",
      archived: true,
      searchTitlesOnly: true,
      search: params.search,
      limit: 3,
    };
    const list = async (offset: number) => {
      const response = await peer.request("sessions.list", { ...query, offset }, 60_000);
      assert(response.ok, JSON.stringify(response.error));
      const result = response.payload;
      assert(isRecord(result) && Array.isArray(result.sessions));
      assert.equal(result.count, result.sessions.length);
      if (params.search === "investigation") {
        assert.equal(result.count, 3);
      }
      if (params.search === "missingtitlezzz") {
        assert.equal(result.count, 0);
      }
      return result;
    };
    const runScenario = async (scenario: "cold" | "warm" | "overlap", repetition: number) => {
      if (scenario !== "cold") {
        await list(0);
        await settle();
      }
      reads = 0;
      batches = 0;
      sharedRows = 0;
      sharedBatches = 0;
      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      await delay(2);
      const cpu = process.cpuUsage();
      const start = performance.now();
      sessionChanges.emit({ all: true, scope: "config" });
      const sent = performance.now();
      const first = list(0);
      const competing =
        scenario === "overlap"
          ? list(3).then((result) => ({ result, ms: performance.now() - sent }))
          : undefined;
      const firstPage = await first;
      const reply = performance.now();
      const atReply = snapshot();
      const other = await competing;
      const pageStart = performance.now();
      const nextPage = await list(3);
      const paged = performance.now();
      const atPage = snapshot();
      await settle();
      const end = performance.now();
      const used = process.cpuUsage(cpu);
      await delay(2);
      histogram.disable();
      const digest = createHash("sha256")
        .update(
          JSON.stringify([firstPage, nextPage, other?.result], (key, value: unknown) => {
            if (["ts", "rowsRevision", "rowRevision", "runtimeMs", "snapshotAt"].includes(key)) {
              return undefined;
            }
            return typeof value === "string"
              ? value.replaceAll(params.root, "<synthetic-state>")
              : value;
          }),
        )
        .digest("hex");
      console.log(
        "GATEWAY",
        JSON.stringify({
          scenario,
          repetition,
          startupWaitMs,
          total: firstPage.totalCount,
          digest,
          atReply,
          atPage,
          final: snapshot(),
          invalidationMs: sent - start,
          firstMs: reply - sent,
          overlapMs: other?.ms,
          pageRead: other ? "repeat-offset-3" : "first-offset-3",
          pageMs: paged - pageStart,
          drainMs: end - paged,
          totalMs: end - start,
          cpuMs: (used.user + used.system) / 1000,
          peakKiB: process.resourceUsage().maxRSS,
          peakKiBScope: "process-lifetime",
          pause: histogram.max / 1e6,
          load: loadavg(),
        }),
      );
    };
    await runScenario("cold", 0);
    for (const scenario of ["warm", "overlap"] as const) {
      for (let repetition = 0; repetition < params.repetitions; repetition++) {
        await runScenario(scenario, repetition);
      }
    }
  } finally {
    peer.close();
    await server.close();
    work.unsubscribe(observe);
  }
}
