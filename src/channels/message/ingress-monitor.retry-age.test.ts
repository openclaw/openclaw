import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { createChannelIngressMonitor } from "./ingress-monitor.js";
import { createChannelIngressQueue } from "./ingress-queue.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const hour = 60 * 60 * 1_000;
const day = 24 * hour;
type Raw = { id: string };
type Payload = { version: number; receivedAt: number; raw: string };

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

it.each(["live", "reopened", "resubmitted"] as const)(
  "dead-letters at the actual receipt age after clock rollback with a %s queue",
  async (recovery) => {
    vi.useFakeTimers();
    const stateDir = tempDirs.make("openclaw-ingress-retry-age-");
    const receivedAt = 2 * day;
    let now = receivedAt + hour;
    const openQueue = () =>
      createChannelIngressQueue<Payload>({
        channelId: "test",
        accountId: "retry-age",
        stateDir,
        now: () => now,
        receiptTimeSource: { version: 1, rawField: "raw" },
      });
    let queue = openQueue();
    let failures = 0;
    const createMonitor = () => {
      const options = {
        queue,
        now: () => now,
        inspect: (raw: Raw) => ({ eventId: raw.id, laneKey: "lane" }),
        payload: {
          version: 1,
          serialize: (raw: Raw, context: { receivedAt: number }) => ({
            raw: JSON.stringify(raw),
            receivedAt: context.receivedAt,
          }),
          deserialize: (body: Omit<Payload, "version">) => JSON.parse(body.raw) as Raw,
          encode: (envelope: { version: number; body: Omit<Payload, "version"> }) => ({
            version: envelope.version,
            ...envelope.body,
          }),
          decode: (payload: Payload) => ({ version: payload.version, body: payload }),
          createClaimError: () => new Error("invalid payload"),
        },
        deliver: (raw: Raw) => {
          if (raw.id === "message") {
            failures++;
            throw new Error("transport unavailable");
          }
        },
        pollIntervalMs: hour,
        retention: { pruneIntervalMs: 0 },
      };
      return createChannelIngressMonitor(options);
    };
    let monitor = createMonitor();
    try {
      await monitor.admit({ id: "predecessor" });
      now = receivedAt;
      await monitor.admit({ id: "message" });
      const admitted = (await queue.listPending()).find((row) => row.id === "message");
      expect(admitted?.payload.receivedAt).toBe(receivedAt);
      if (recovery === "resubmitted") {
        await queue.fail("message", { reason: "transport-failure", failedAt: now });
        expect(
          await queue.resubmit?.("message", { resubmittedAt: receivedAt + hour + 1 }),
        ).toMatchObject({ kind: "resubmitted", record: { receivedAt: receivedAt + hour + 1 } });
      }
      if (recovery !== "live") {
        await monitor.stop();
        await closeOpenClawStateDatabaseAsync();
        queue = openQueue();
        monitor = createMonitor();
      }
      monitor.start();
      await monitor.waitForIdle();
      for (let attempt = 2; attempt <= 8; attempt++) {
        now = receivedAt + (attempt === 8 ? day : attempt * hour);
        monitor.requestDrain();
        await monitor.waitForIdle();
        if (attempt < 8) {
          expect(await queue.listFailed?.()).toEqual([]);
        }
      }
      expect(failures).toBe(8);
      if (recovery === "resubmitted") {
        expect(await queue.listFailed?.()).toEqual([]);
        expect(await queue.listPending()).toMatchObject([{ id: "message", attempts: 8 }]);
        now = receivedAt + hour + 1 + day;
        monitor.requestDrain();
        await monitor.waitForIdle();
        expect(failures).toBe(9);
      }
      expect(await queue.listFailed?.()).toMatchObject([
        {
          id: "message",
          reason: "retry-limit-exceeded",
          attempts: recovery === "resubmitted" ? 8 : 7,
        },
      ]);
      expect(await queue.listPending()).toEqual([]);
    } finally {
      await monitor.stop();
    }
  },
);

it("recovers tied admissions in append order after a batch acknowledgment fails", async () => {
  const queue = createChannelIngressQueue<Payload>({
    channelId: "test",
    stateDir: tempDirs.make("openclaw-ingress-receipt-order-"),
    receiptTimeSource: { version: 1, rawField: "raw" },
  });
  const delivered: string[] = [];
  const options = {
    queue,
    now: () => 100,
    inspect: (raw: Raw) => ({ eventId: raw.id, laneKey: "lane" }),
    payload: {
      version: 1,
      serialize: (raw: Raw, { receivedAt }: { receivedAt: number }) => ({
        raw: JSON.stringify(raw),
        receivedAt,
      }),
      deserialize: (body: Omit<Payload, "version">) => JSON.parse(body.raw) as Raw,
      encode: ({ version, body }: { version: number; body: Omit<Payload, "version"> }) => ({
        version,
        ...body,
      }),
      decode: (payload: Payload) => ({ version: payload.version, body: payload }),
      createClaimError: () => new Error("invalid payload"),
    },
    deliver: (raw: Raw) => {
      delivered.push(raw.id);
    },
    pollIntervalMs: hour,
    retention: { pruneIntervalMs: 0 },
  };
  const monitor = createChannelIngressMonitor({
    ...options,
    onDurableAdmission: () => {
      throw new Error("lost acknowledgment");
    },
  });
  await expect(monitor.admitBatch([{ id: "note" }, { id: "edit" }])).rejects.toThrow(
    "lost acknowledgment",
  );
  await monitor.stop();
  await closeOpenClawStateDatabaseAsync();
  const restarted = createChannelIngressMonitor(options);
  try {
    await restarted.admit({ id: "ask" });
    restarted.start();
    await restarted.waitForIdle();
    expect(delivered).toEqual(["note", "edit", "ask"]);
    expect(await queue.listPending()).toEqual([]);
  } finally {
    await restarted.stop();
  }
});

it.each([undefined, 200])(
  "preserves opaque payloads and the resubmission clock %s",
  async (resubmittedAt) => {
    const queue = createChannelIngressQueue<Payload>({
      channelId: "custom",
      stateDir: tempDirs.make("openclaw-opaque-ingress-"),
      now: () => 100,
    });
    const payload = { version: 1, receivedAt: 1, raw: '{"id":"custom"}' };
    await queue.enqueue("custom", payload, { receivedAt: 2 });
    await queue.fail("custom", { reason: "retry-limit-exceeded", failedAt: 3 });
    expect(await queue.resubmit?.("custom", { resubmittedAt })).toMatchObject({
      kind: "resubmitted",
      record: { payload, receivedAt: resubmittedAt ?? 100 },
    });
  },
);
