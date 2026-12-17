import "./isolated-agent.mocks.js";
import assert from "node:assert/strict";
import path from "node:path";
import { beforeAll, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { ReplyPayload } from "../auto-reply/types.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { createCliDeps, mockAgentPayloads } from "./isolated-agent.delivery.test-helpers.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import {
  makeCfg,
  makeJob,
  withTempCronHome,
  writeSessionStoreEntries,
} from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";
import { cronRunEntryMatchesLink } from "./run-link.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import type { CronJob } from "./types.js";

const JOB_ID = "00000000-0000-4000-8000-000000000001";

async function announce(
  payloads: ReplyPayload[],
  options: {
    gateway?: NonNullable<Parameters<typeof makeCfg>[2]>["gateway"];
    entries?: Record<string, SessionEntry>;
    delivery?: { mode: "announce"; channel: "last" | "telegram"; to?: string; threadId?: number };
    trigger?: "event";
    job?: Partial<CronJob>;
  } = {},
) {
  return withTempCronHome(async (home) => {
    const storePath = path.join(home, ".openclaw", "sessions", "sessions.json");
    const cfg = makeCfg(home, storePath, {
      gateway: options.gateway,
      commands: { ownerAllowFrom: ["telegram:123", "telegram:-321", "telegram:@unknown"] },
    });
    setRuntimeConfigSnapshot(cfg);
    await writeSessionStoreEntries(home, options.entries ?? {});
    const deps = createCliDeps({
      telegram: vi.fn(async (to: string) => ({ messageId: "tg-1", chatId: to })),
    });
    mockAgentPayloads(payloads);
    const result = await runCronIsolatedAgentTurn({
      occurrence: TEST_SCHEDULED_OCCURRENCE,
      trigger: options.trigger,
      deliveryAttemptFence: null,
      cfg,
      deps,
      job: {
        ...makeJob({ kind: "agentTurn", message: "do it" }),
        id: JOB_ID,
        delivery: options.delivery ?? { mode: "announce", channel: "telegram", to: "123" },
        ...options.job,
      },
      message: "do it",
      sessionKey: `cron:${JOB_ID}`,
      lane: "cron",
    });
    return { result, deps };
  });
}

function reset() {
  setupIsolatedAgentTurnMocks();
  resetSystemEventsForTest();
}
beforeAll(async () => {
  reset();
  await announce([{ text: "warm runtime" }]);
});
beforeEach(reset);

const RUN_STARTED_AT_MS = 1_700_000_000_000;
const CONTROL_UI_GATEWAY = {
  publicOrigin: "https://control.example.invalid",
  controlUi: { basePath: "/console" },
};

function claimedRun(runningAtMs: number): Partial<CronJob> {
  return { state: { runningAtMs } };
}

function lastTelegramText(deps: ReturnType<typeof createCliDeps>) {
  return String((deps.telegram as unknown as Mock).mock.lastCall?.[1]);
}

it("links the final visible payload to the recorded automation run", async () => {
  const { result, deps } = await announce(
    [
      { text: "first cron update", mediaUrl: "https://media.example.invalid/report.png" },
      { text: "final cron summary" },
    ],
    { gateway: CONTROL_UI_GATEWAY, job: claimedRun(RUN_STARTED_AT_MS) },
  );
  expect(result).toMatchObject({ status: "ok", delivered: true });
  expect(result.sessionKey).toEqual(expect.stringContaining(`agent:main:cron:${JOB_ID}:run:`));
  const finalText = `final cron summary\n[Inspect run](https://control.example.invalid/console/automations?job=${JOB_ID}&run=cron%3A${JOB_ID}%3A${RUN_STARTED_AT_MS})`;
  expect(deps.telegram).toHaveBeenNthCalledWith(1, "123", "first cron update", expect.any(Object));
  expect(deps.telegram).toHaveBeenNthCalledWith(2, "123", finalText, expect.any(Object));
  expect(deps.telegram).toHaveBeenCalledTimes(2);
  expect(peekSystemEvents("agent:main:main")).toEqual([]);
  expect(peekSystemEvents("agent:main:global")).toEqual([]);
  expect(peekSystemEventEntries("agent:other:global")).toEqual([]);
});

it("links each execution of a job to its own recorded run, not its transient session", async () => {
  const runs = [RUN_STARTED_AT_MS, RUN_STARTED_AT_MS + 60_000];
  const links: string[] = [];
  for (const runningAtMs of runs) {
    const { result, deps } = await announce([{ text: "digest" }], {
      gateway: CONTROL_UI_GATEWAY,
      job: claimedRun(runningAtMs),
    });
    const link = /\]\((.+)\)$/.exec(lastTelegramText(deps))?.[1];
    assert(link, "expected an inspection link");
    assert(typeof result.sessionKey === "string", "expected a cron run session key");
    expect(link).not.toContain(result.sessionKey);
    const runId = new URL(link).searchParams.get("run");
    assert(runId, "expected a run selector");
    for (const candidate of runs) {
      expect(cronRunEntryMatchesLink(runId, { jobId: JOB_ID, runAtMs: candidate })).toBe(
        candidate === runningAtMs,
      );
    }
    links.push(link);
  }
  expect(new Set(links).size).toBe(runs.length);
});

it("delivers a scheduled greeting directly to a Telegram group without a run link even when listed as owner", async () => {
  const { result, deps } = await announce([{ text: "Hello, everyone!" }], {
    gateway: CONTROL_UI_GATEWAY,
    delivery: { mode: "announce", channel: "telegram", to: "-321" },
    job: claimedRun(RUN_STARTED_AT_MS),
  });
  expect(result).toMatchObject({ status: "ok", delivered: true });
  expect(deps.telegram).toHaveBeenCalledExactlyOnceWith(
    "-321",
    "Hello, everyone!",
    expect.objectContaining({ messageThreadId: undefined }),
  );
});

it.each([
  ["non-owner DM", "456", claimedRun(RUN_STARTED_AT_MS)],
  ["unknown chat type even if listed as owner", "@unknown", claimedRun(RUN_STARTED_AT_MS)],
  ["synthetic job to owner DM", "123", { state: { nextRunAtMs: Date.now() } }],
  ["missing job state", "123", { state: undefined }],
] satisfies [string, string, Partial<CronJob>][])(
  "delivers the announcement without an inspection link: %s",
  async (_name, to, job) => {
    const { result, deps } = await announce([{ text: "digest" }], {
      gateway: CONTROL_UI_GATEWAY,
      delivery: { mode: "announce", channel: "telegram", to },
      job,
    });
    expect(result).toMatchObject({ status: "ok", delivered: true });
    expect(lastTelegramText(deps)).toBe("digest");
  },
);

it.each([undefined, 42])(
  "delivers joinIntro to the Telegram group without an inspection link (threadId: %s)",
  async (threadId) => {
    const now = Date.now();
    const { result, deps } = await announce([{ text: "Hello, everyone!" }], {
      gateway: CONTROL_UI_GATEWAY,
      trigger: "event",
      delivery: { mode: "announce", channel: "telegram", to: "-321", threadId },
      job: {
        name: "Channel room join introduction",
        schedule: { kind: "at", at: new Date(now).toISOString() },
        state: { nextRunAtMs: now },
        payload: {
          kind: "agentTurn",
          message: "intro",
          externalContentSource: "webhook",
          toolsAllow: [],
        },
      },
    });
    expect(result).toMatchObject({ status: "ok", delivered: true });
    expect(deps.telegram).toHaveBeenCalledExactlyOnceWith(
      "-321",
      "Hello, everyone!",
      expect.objectContaining({ messageThreadId: threadId }),
    );
  },
);

it.each([
  ["no public origin", {}],
  [
    "Control UI disabled",
    { publicOrigin: "https://control.example.invalid", controlUi: { enabled: false } },
  ],
])("omits the inspection link when %s", async (_name, gateway) => {
  const { deps } = await announce([{ text: "digest" }], {
    gateway,
    job: claimedRun(RUN_STARTED_AT_MS),
  });
  expect(lastTelegramText(deps)).toBe("digest");
});

it("does not turn a silent reply into an inspection-link announcement", async () => {
  const { result, deps } = await announce([{ text: "NO_REPLY" }], {
    gateway: { publicOrigin: "https://control.example.invalid" },
  });
  expect(result.status).toBe("ok");
  expect(result.delivered).toBeFalsy();
  expect(deps.telegram).not.toHaveBeenCalled();
});

it("refuses keyless delivery inherited from another conversation's shared main bucket", async () => {
  const { result, deps } = await announce([{ text: "implicit cron digest" }], {
    delivery: { mode: "announce", channel: "last" },
    entries: {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now(),
        delivery: normalizeSessionDeliveryState({ context: { channel: "telegram", to: "123" } }),
      },
    },
  });
  expect(result).toMatchObject({ status: "ok", delivered: false });
  expect(result.error).toBeUndefined();
  expect(result.deliveryState?.status).toBe("not-delivered");
  expect(result.deliveryError).toContain("shared agent-main session bucket");
  expect(deps.telegram).not.toHaveBeenCalled();
  expect(peekSystemEvents("agent:main:main")).toStrictEqual([]);
});
