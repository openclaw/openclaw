import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createChannelIngressQueue } from "../../src/channels/message/ingress-queue.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db.js";
import { resolveDatabasePath } from "../../src/state/openclaw-state-db.paths.js";

export async function measureIngressSaveLatency(stateDir: string, ordered: boolean) {
  const dbPath = resolveDatabasePath({ env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } });
  assert(!existsSync(dbPath), "Save latency requires a fresh synthetic state directory");
  mkdirSync(stateDir, { recursive: true });
  const count = 1500;
  const warm = 800;
  const seed = 4096;
  const flows: Record<
    string,
    {
      samples: number[];
      changed: number;
      maxShift: number;
      cpuUsPerIteration: number;
    }
  > = {};
  const load = loadavg();
  const event = (id: string, receivedAt: number) => ({
    version: 1,
    receivedAt,
    rawEvent: JSON.stringify({
      event: "posted",
      broadcast: { channel_id: "room" },
      data: {
        post: JSON.stringify({
          id,
          user_id: "alice",
          channel_id: "room",
          root_id: "",
          message: "Working session on Monday. ".repeat(12),
          create_at: receivedAt,
        }),
      },
    }),
  });
  const laneKey = "channel:room";
  const ownerId = "bench-owner";
  try {
    for (const flow of ["idle", "busy"]) {
      const idle = flow === "idle";
      const queue = createChannelIngressQueue({
        channelId: "mattermost",
        accountId: flow,
        stateDir,
      });
      if (!idle) {
        const receivedAt = Date.now() - 10000;
        const first = await queue.enqueueAndClaim!("held", event("held", receivedAt), {
          receivedAt,
          laneKey,
          ownerId,
        });
        assert(first.freshClaim);
        for (let k = 0; k < seed; k += 64) {
          const seeded = await queue.enqueueBatch!(
            Array.from({ length: 64 }, (_, j) => {
              const id = `seed-${k + j}`;
              const at = receivedAt + k + j + 1;
              return { id, receivedAt: at, laneKey, payload: event(id, at) };
            }),
          );
          assert.equal(seeded.filter((entry) => entry.kind === "accepted").length, 64);
        }
      }
      const samples: number[] = [];
      let changed = 0;
      let maxShift = 0;
      let prior = 0;
      let cpu = process.cpuUsage();
      for (let i = 0; i < warm + count; i++) {
        if (i === warm) {
          cpu = process.cpuUsage();
        }
        const id = `event-${String(i).padStart(8, "0")}`;
        const receivedAt = Date.now();
        const payload = event(id, receivedAt);
        const options = {
          laneKey,
          receivedAt,
          ...(ordered ? { preserveOrder: true } : {}),
          ownerId,
        };
        const begin = performance.now();
        const response = idle
          ? await queue.enqueueAndClaim!(id, payload, options)
          : await queue.enqueue(id, payload, options);
        const took = performance.now() - begin;
        const result = "result" in response ? response.result : response;
        assert.equal(result.kind, "accepted");
        if ("result" in response) {
          assert(response.freshClaim);
          assert.equal(await queue.complete(response.freshClaim), true);
        }
        assert("record" in result);
        const actual = result.record.receivedAt;
        assert.equal(actual, ordered && !idle ? Math.max(receivedAt, prior + 1) : receivedAt);
        prior = actual;
        if (i >= warm) {
          samples.push(took);
          maxShift = Math.max(maxShift, actual - receivedAt);
          if (actual !== receivedAt) {
            changed++;
          }
        }
      }
      const used = process.cpuUsage(cpu);
      flows[flow] = {
        samples,
        changed,
        maxShift,
        cpuUsPerIteration: (used.user + used.system) / count,
      };
    }
  } finally {
    await closeOpenClawStateDatabaseAsync();
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT account_id,status,count(*) AS n FROM channel_ingress_events GROUP BY account_id,status ORDER BY account_id,status",
      )
      .all()
      .map((row) => [row.account_id, row.status, Number(row.n)]);
    assert.deepEqual(rows, [
      ["busy", "claimed", 1],
      ["busy", "pending", seed + warm + count],
      ["idle", "completed", warm + count],
    ]);
  } finally {
    db.close();
  }
  return { ordered, dbPath, load, flows, count, warm, seed, sqlite: process.versions.sqlite };
}
