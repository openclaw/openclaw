import "./isolated-agent.mocks.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { readPreparedModelCatalog } from "../agents/prepared-model-catalog.js";
import { readPluginHookRunSource } from "../auto-reply/reply/source-turn-id.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, writeSessionStore } from "./isolated-agent.test-harness.js";
import { makeDeps, mockEmbeddedOk, withTempHome } from "./isolated-agent.turn-test-helpers.js";
import * as isolatedAgentRunRuntime from "./isolated-agent/run.runtime.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";

const offThinking = { requestedLevel: "off", level: "off", supported: true } as const;

const cronOccurrence = (receipt: string) =>
  `cron-occurrence:v1:job-1:${createHash("sha256").update(receipt).digest("hex")}`;

beforeEach(() => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  vi.spyOn(isolatedAgentRunRuntime, "resolveThinkingSelection").mockReturnValue(offThinking);
  vi.mocked(runEmbeddedAgent).mockClear();
  vi.mocked(readPreparedModelCatalog).mockResolvedValue([]);
});

async function embeddedRunSource(
  home: string,
  options: { trigger?: "cron" | "event"; receiptId?: string; hookIdempotencyKey?: string },
) {
  const storePath = path.join(home, ".openclaw", "sessions", "sessions.json");
  const cfg = makeCfg(home, storePath);
  setRuntimeConfigSnapshot(cfg);
  await writeSessionStore(home, { delivery: { kind: "internal" } });
  mockEmbeddedOk();
  const job = { ...makeJob({ kind: "agentTurn", message: "Morning status check" }) };
  job.delivery = { mode: "none" };
  if (options.receiptId) {
    job.state = { ...job.state, runningAtMs: 1, runningReceiptId: options.receiptId };
  }
  const res = await runCronIsolatedAgentTurn({
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    deliveryAttemptFence: null,
    cfg,
    deps: makeDeps(),
    job,
    message: "Morning status check",
    sessionKey: "cron:job-1",
    lane: "cron",
    ...(options.trigger ? { trigger: options.trigger } : {}),
    ...(options.hookIdempotencyKey ? { hookIdempotencyKey: options.hookIdempotencyKey } : {}),
  });
  expect(res.status).toBe("ok");
  const params = vi.mocked(runEmbeddedAgent).mock.calls.at(-1)?.[0];
  expect(params).toBeDefined();
  return readPluginHookRunSource(params!);
}

it("identifies a cron run by its occurrence's run receipt", async () => {
  await withTempHome(async (home) => {
    expect(await embeddedRunSource(home, { receiptId: "receipt-401" })).toEqual({
      cronOccurrenceId: cronOccurrence("receipt-401"),
    });
    expect(await embeddedRunSource(home, { trigger: "cron", receiptId: "receipt-402" })).toEqual({
      cronOccurrenceId: cronOccurrence("receipt-402"),
    });
    expect(await embeddedRunSource(home, {})).toEqual({});
  });
});

it("identifies a Gateway hook run by its idempotency key, never by a receipt", async () => {
  await withTempHome(async (home) => {
    expect(
      await embeddedRunSource(home, {
        trigger: "event",
        hookIdempotencyKey: "req-201",
        receiptId: "receipt-403",
      }),
    ).toEqual({ hookIdempotencyKey: "req-201" });
    expect(await embeddedRunSource(home, { trigger: "event" })).toEqual({});
  });
});
