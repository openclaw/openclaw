import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { waitForGate } from "../agents/entered-gate.test-support.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import {
  advanceCronActiveJobGeneration,
  clearCronJobActive,
  markCronJobActive,
} from "../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import {
  createCronServiceWithStateForTest,
  writeCronStoreSnapshot,
} from "../cron/service.test-harness.js";
import { waitForCronRunQueue } from "../cron/service/run-queue.js";
import { captureCronSchedulerWakeForTest } from "../cron/service/scheduler-actor.test-support.js";
import { markInterruptedStartupRun } from "../cron/service/startup-run-repair.js";
import { createCronServiceState, type CronServiceDeps } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import * as cronJobRunner from "../cron/service/timer-job-runner.js";
import { onTimer } from "../cron/service/timer.test-support.js";
import { resolveDefaultCronStorePath } from "../cron/store/paths.js";
import { scheduledNoticeBatches } from "../infra/scheduled-notice.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX } from "../plugin-state/plugin-state-store.kernel.js";
import * as pluginStateWorker from "../plugin-state/plugin-state-worker-client.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
} from "./server-methods/requester-cron-authority.test-support.js";

installRequesterCronAuthorityTestHooks();

const receiver = { agentId: "main", sessionTarget: `session:${SESSION}` } as const;
const gateway = () => createGatewayCronTargetResolver(process.env, { warn: vi.fn() });

function noticeDeps(
  adapter: ReturnType<typeof gateway>,
  overrides?: Pick<CronServiceDeps, "nowMs" | "defaultAgentId" | "runSessionEvent">,
) {
  return cronTestDeps({
    storePath: resolveDefaultCronStorePath(process.env),
    ...adapter,
    resolveSessionEventTarget: adapter.resolveCronTarget,
    ...overrides,
  });
}

function noticeNamespace(jobId: string) {
  return sha256Hex(JSON.stringify([resolveDefaultCronStorePath(process.env), jobId]));
}

function noticeStore(jobId: string) {
  return createCorePluginStateKeyedStore<{ custody?: unknown; [key: string]: unknown }>({
    ownerId: "core:cron-deferred-notices",
    namespace: noticeNamespace(jobId),
    retention: "retained",
    env: process.env,
  });
}

async function occurrenceNotices(
  job: ReturnType<typeof cronTestJob>,
  runAtMs: number,
  starts: boolean | "read-only" | "transport-refused" = true,
  adapter = gateway(),
  fire = true,
) {
  const texts: string[] = [];
  const state = createCronServiceState(
    cronTestDeps({
      storePath: "unused",
      ...adapter,
      evaluateCronTrigger: async () => ({ kind: "evaluated", fire }),
      resolveSessionEventTarget: adapter.resolveCronTarget,
      runSessionEvent: async ({ sessionPreparation }) => {
        const notices = sessionPreparation!.notices;
        const batch = scheduledNoticeBatches.get(notices.assertCurrent);
        if (starts) {
          await batch?.markExposure(
            notices.assertCurrent,
            starts === "transport-refused" ? "transport" : undefined,
          );
        }
        if (starts !== "transport-refused") {
          texts.push(...notices.events.map((event) => event.text));
        }
        if (starts === true) {
          notices.start();
        } else if (starts) {
          await batch?.restoreUnsubmitted();
        }
        return { status: "ok" };
      },
    }),
  );
  const outcome = await executeJobCore(
    state,
    { ...job, state: { ...job.state, runningAtMs: runAtMs } },
    undefined,
    {
      migrationPending: false,
    },
  );
  expect(outcome.status).toBe("ok");
  job.state.lastRunAtMs = runAtMs;
  return texts;
}

it("delivers a deferred webhook to the unconditional turn after a condition check", async () => {
  const adapter = gateway();
  const now = Date.now();
  const cron = new CronService(noticeDeps(adapter, { nowMs: () => now }));
  try {
    await cron.add(cronTestInput({ ...receiver, trigger: { script: "return { fire: false };" } }));
    const target = {
      agentId: "main",
      expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
      commitGuard: () => {},
    };
    expect(
      await cron.deferHookWake({ ...target, hookAction: "agent", text: "Job finished" }),
    ).toMatchObject({ ok: true });
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await cron.deferHookWake({ ...target, hookAction: "wake", text: "Bring the umbrella" });
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
      "Bring the umbrella",
    ]);
  } finally {
    cron.stop();
  }
});

const conditionEditStart = Date.parse("2030-01-02T11:00:00Z");
const falseCondition = { script: "return { fire: false };" };

function openConditionEditService() {
  let now = conditionEditStart;
  return new CronService(noticeDeps(gateway(), { nowMs: () => now++ }));
}

it.each([
  { edit: "condition only", patch: {} },
  {
    edit: "condition and schedule",
    patch: { schedule: { kind: "every", everyMs: 3_600_000 } },
  },
] as const)("moves waiting webhooks to the next ordinary turn: $edit", async ({ patch }) => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron, "Bring the umbrella");
    await sendWebhook(cron, "Parcel arrived");
    await cron.update(first.id, { ...patch, trigger: falseCondition });
    resetSystemEventsForTest();
    const slot = later.state.nextRunAtMs!;
    expect(await occurrenceNotices(later, slot - 1, false)).toEqual([]);
    expect(await occurrenceNotices(later, slot)).toEqual(["Bring the umbrella", "Parcel arrived"]);
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, slot + 1)).toEqual([]);
    const original = await cron.update(first.id, { trigger: null });
    expect(await occurrenceNotices(original, slot + 7_200_000)).toEqual([]);
  } finally {
    cron.stop();
  }
});

it.each(["none", "disabled", "other conversation", "conditional"] as const)(
  "keeps waiting webhooks for the edited automation without another receiver: %s",
  async (other) => {
    const cron = openConditionEditService();
    try {
      const first = await cron.add(cronTestInput(receiver));
      if (other !== "none") {
        await cron.add(
          cronTestInput({
            ...receiver,
            schedule: { kind: "every", everyMs: 120_000 },
            ...(other === "disabled" && { enabled: false }),
            ...(other === "other conversation" && { sessionTarget: "session:agent:main:other" }),
            ...(other === "conditional" && { trigger: falseCondition }),
          }),
        );
      }
      await sendWebhook(cron);
      await cron.update(first.id, { trigger: falseCondition });
      const original = await cron.update(first.id, { trigger: null });
      resetSystemEventsForTest();
      const slot = original.state.nextRunAtMs!;
      expect(await occurrenceNotices(original, slot)).toEqual(["Parcel arrived"]);
      resetSystemEventsForTest();
      expect(await occurrenceNotices(original, slot + 1)).toEqual([]);
    } finally {
      cron.stop();
    }
  },
);

it("does not move a webhook into a conversation that replaced its own", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron);
    replaceSessionEntrySync(
      { sessionKey: SESSION },
      { sessionId: "replacement", updatedAt: 2, lifecycleRevision: "new-chat" },
    );
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([]);
  } finally {
    cron.stop();
  }
});

it("moves the oldest webhooks that fit a one-shot reminder", async () => {
  const cron = openConditionEditService();
  const [large, larger] = ["a".repeat(1200), "b".repeat(1200)];
  try {
    const first = await cron.add(cronTestInput(receiver));
    await sendWebhook(cron, "Oldest");
    await sendWebhook(cron, large);
    await sendWebhook(cron, "Newest");
    const oneShot = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "at", at: new Date(conditionEditStart + 30_000).toISOString() },
      }),
    );
    await sendWebhook(cron, larger);
    await sendWebhook(cron, "Oldest");
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(oneShot, oneShot.state.nextRunAtMs!)).toEqual([
      "Oldest",
      larger,
    ]);
    const original = await cron.update(first.id, { trigger: null });
    expect(await occurrenceNotices(original, original.state.nextRunAtMs!)).toEqual([
      large,
      "Newest",
    ]);
  } finally {
    cron.stop();
  }
});

it("keeps a waiting webhook with the turn that is already starting", async () => {
  const cron = openConditionEditService();
  const first = await cron.add(cronTestInput(receiver));
  const later = await cron.add(
    cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
  );
  await sendWebhook(cron);
  const marker = markCronJobActive(first.id);
  try {
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([]);
    expect(await occurrenceNotices(first, first.state.nextRunAtMs!)).toEqual(["Parcel arrived"]);
  } finally {
    clearCronJobActive(first.id, marker);
    cron.stop();
  }
});

it("delivers a moved webhook at the check a running reminder schedules", async () => {
  const start = Date.parse("2030-01-02T09:00:00Z");
  const turns: string[][] = [];
  let now = start - 60_000;
  let firstId = "";
  const cron = new CronService(
    noticeDeps(gateway(), {
      nowMs: () => now,
      runSessionEvent: async ({ sessionPreparation }) => {
        const { notices } = sessionPreparation!;
        turns.push(notices.events.map((event) => event.text));
        notices.start();
        if (now !== start) {
          return { status: "ok" };
        }
        await cron.update(firstId, { trigger: falseCondition });
        return { status: "ok", nextCheck: { delayMs: 300_000 } };
      },
    }),
  );
  try {
    const first = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 90_000 } }),
    );
    firstId = first.id;
    now = start - 1;
    const paced = await cron.add(
      cronTestInput({
        ...receiver,
        pacing: { min: "1m", max: "1h" },
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
      }),
    );
    await gateway().deferSessionEvent(
      "Parcel arrived",
      first,
      await captureSessionEventTargetForHost("main", SESSION),
      () => {},
      first.state.nextRunAtMs!,
      {
        revision: resolveCronJobConfigRevision(first),
        hookAction: "wake",
        assertCurrent() {},
        onOutcome() {},
      },
    );
    resetSystemEventsForTest();
    now = start;
    await cron.run(paced.id, "due");
    now = start + 120_000;
    await cron.run(paced.id, "force");
    now = start + 300_000;
    await cron.run(paced.id, "due");
    expect(turns).toEqual([[], [], ["Parcel arrived"]]);
  } finally {
    cron.stop();
  }
});

it("coalesces a repeated webhook after its automation gains a condition", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron);
    await cron.update(first.id, { trigger: falseCondition });
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "coalesced" });
    resetSystemEventsForTest();
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "coalesced" });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual(["Parcel arrived"]);
  } finally {
    cron.stop();
  }
});

it("ignores a replaced conversation's webhooks when a one-shot reminder has room", async () => {
  const cron = openConditionEditService();
  const current = "b".repeat(1000);
  try {
    const oneShot = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "at", at: new Date(conditionEditStart + 90_000).toISOString() },
      }),
    );
    await sendWebhook(cron, "a".repeat(1500));
    replaceSessionEntrySync(
      { sessionKey: SESSION },
      { sessionId: "replacement", updatedAt: 2, lifecycleRevision: "new-chat" },
    );
    const first = await cron.add(cronTestInput(receiver));
    await sendWebhook(cron, current);
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(oneShot, oneShot.state.nextRunAtMs!)).toEqual([current]);
  } finally {
    cron.stop();
  }
});

it.each(["repeating", "one-shot"])(
  "moves a webhook for a conversation that has not been opened yet: %s",
  async (kind) => {
    const cron = openConditionEditService();
    const unopened = { agentId: "main", sessionTarget: "session:agent:main:unopened" } as const;
    try {
      const first = await cron.add(cronTestInput(unopened));
      await cron.deferHookWake({
        hookAction: "wake",
        agentId: "main",
        text: "Parcel arrived",
        expectedTarget: await captureSessionEventTargetForHost("main", "agent:main:unopened"),
        createIfMissing: true,
        commitGuard: () => {},
      });
      const later = await cron.add(
        cronTestInput({
          ...unopened,
          schedule:
            kind === "repeating"
              ? { kind: "every", everyMs: 120_000 }
              : { kind: "at", at: new Date(conditionEditStart + 120_000).toISOString() },
        }),
      );
      await cron.update(first.id, { trigger: falseCondition });
      resetSystemEventsForTest();
      expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual(["Parcel arrived"]);
    } finally {
      cron.stop();
    }
  },
);

it("keeps the oldest webhook first when it moves twice", async () => {
  const cron = openConditionEditService();
  const [older, newer] = ["a".repeat(1200), "b".repeat(1200)];
  const at = (ms: number) =>
    ({ kind: "at", at: new Date(conditionEditStart + ms).toISOString() }) as const;
  try {
    const first = await cron.add(cronTestInput(receiver));
    await sendWebhook(cron, older);
    const second = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 30_000 } }),
    );
    await sendWebhook(cron, newer);
    await cron.update(first.id, { trigger: falseCondition });
    const oneShot = await cron.add(cronTestInput({ ...receiver, schedule: at(45_000) }));
    await cron.update(second.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(oneShot, oneShot.state.nextRunAtMs!)).toEqual([older]);
  } finally {
    cron.stop();
  }
});

it("leaves an agent completion on the automation that gains a condition and moves the same wake", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron, "Job finished");
    await cron.deferHookWake({
      hookAction: "agent",
      agentId: "main",
      text: "Job finished",
      expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
      commitGuard: () => {},
    });
    const edited = await cron.update(first.id, { trigger: { script: "return { fire: true };" } });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual(["Job finished"]);
    expect(await occurrenceNotices(edited, first.state.nextRunAtMs!)).toEqual(["Job finished"]);
  } finally {
    cron.stop();
  }
});

it("moves a waiting webhook when a failed condition edit is repeated", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron);
    await sendWebhook(cron, "Bring the umbrella");
    {
      using _ = vi
        .spyOn(pluginStateWorker, "executePluginStateOperationInWorker")
        .mockRejectedValueOnce(new Error("Notice inbox unavailable"));
      await expect(cron.update(first.id, { trigger: falseCondition })).rejects.toThrow(
        "Notice inbox unavailable",
      );
    }
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
      "Parcel arrived",
      "Bring the umbrella",
    ]);
  } finally {
    cron.stop();
  }
});

it("keeps notices saved without a hook type on their automation", async () => {
  const cron = openConditionEditService();
  try {
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron, "Job finished");
    const first = await cron.add(cronTestInput(receiver));
    await sendWebhook(cron, "Job finished");
    const store = noticeStore(first.id);
    for (const { key, value } of await store.entries()) {
      const { wake: _wake, ...untyped } = value;
      await store.register(key, untyped);
    }
    resetSystemEventsForTest();
    const edited = await cron.update(first.id, { trigger: { script: "return { fire: true };" } });
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual(["Job finished"]);
    resetSystemEventsForTest();
    expect(await occurrenceNotices(edited, first.state.nextRunAtMs!)).toEqual(["Job finished"]);
  } finally {
    cron.stop();
  }
});

it("counts older unread webhooks before filling a one-shot retry", async () => {
  const cron = openConditionEditService();
  const [unread, waiting] = ["a".repeat(1200), "b".repeat(1200)];
  try {
    const oneShot = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "at", at: new Date(conditionEditStart + 45_000).toISOString() },
      }),
    );
    await sendWebhook(cron, unread);
    const first = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 30_000 } }),
    );
    await sendWebhook(cron, waiting);
    const retryAtMs = conditionEditStart + 90_000;
    await cron.update(oneShot.id, { state: { nextRunAtMs: retryAtMs } });
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(oneShot, retryAtMs)).toEqual([unread]);
    const original = await cron.update(first.id, { trigger: null });
    expect(await occurrenceNotices(original, retryAtMs)).toEqual([waiting]);
  } finally {
    cron.stop();
  }
});

it.each([
  { failing: "retiming", operation: "comparePluginStateUpdateInWorker" },
  { failing: "moving", operation: "executePluginStateOperationInWorker" },
] as const)(
  "keeps the new time for an agent completion when $failing fails",
  async ({ operation }) => {
    const cron = openConditionEditService();
    const patch = {
      schedule: { kind: "every", everyMs: 60_000 },
      trigger: { script: "return { fire: true };" },
    } as const;
    try {
      const first = await cron.add(
        cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 1_800_000 } }),
      );
      await sendWebhook(cron);
      await cron.deferHookWake({
        hookAction: "agent",
        agentId: "main",
        text: "Job finished",
        expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
        commitGuard: () => {},
      });
      await cron.add(cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }));
      {
        using _ = vi
          .spyOn(pluginStateWorker, operation)
          .mockRejectedValueOnce(new Error("Notice inbox unavailable"));
        await expect(cron.update(first.id, patch)).rejects.toThrow("Notice inbox unavailable");
      }
      const edited = await cron.update(first.id, patch);
      resetSystemEventsForTest();
      expect(await occurrenceNotices(edited, conditionEditStart + 70_000)).toEqual([
        "Job finished",
      ]);
    } finally {
      cron.stop();
    }
  },
);

it("delivers a moved webhook once when the reply to the move is lost", async () => {
  const adapter = gateway();
  let now = conditionEditStart;
  const cron = new CronService(noticeDeps(adapter, { nowMs: () => now++ }));
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await sendWebhook(cron);
    const patch = { trigger: { script: "return { fire: true };" } };
    {
      const execute = pluginStateWorker.executePluginStateOperationInWorker;
      using _ = vi
        .spyOn(pluginStateWorker, "executePluginStateOperationInWorker")
        .mockImplementationOnce(async (...args) => {
          await execute(...args);
          throw new SqliteWorkerError("Synthetic lost move reply", "outcome-unknown");
        });
      await expect(cron.update(first.id, patch)).rejects.toThrow("Synthetic lost move reply");
    }
    const edited = await cron.update(first.id, patch);
    const slot = later.state.nextRunAtMs!;
    expect(await occurrenceNotices(edited, slot - 1, true, adapter)).toEqual([]);
    expect(await occurrenceNotices(later, slot, true, adapter)).toEqual(["Parcel arrived"]);
  } finally {
    cron.stop();
  }
});

it.each(["none", "older", "newer"])(
  "keeps webhooks that were accepted separately (copy at the receiver: %s)",
  async (copy) => {
    const cron = openConditionEditService();
    const addLater = async (everyMs: number) =>
      cron.add(cronTestInput({ ...receiver, schedule: { kind: "every", everyMs } }));
    try {
      let later = await addLater(120_000);
      if (copy === "older") {
        await sendWebhook(cron);
      }
      const first = await cron.add(cronTestInput(receiver));
      await sendWebhook(cron);
      await cron.update(first.id, { name: "Renamed" });
      expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
      if (copy === "newer") {
        later = await addLater(45_000);
        await sendWebhook(cron);
      }
      await cron.update(first.id, { trigger: falseCondition });
      resetSystemEventsForTest();
      expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
        "Parcel arrived",
        "Parcel arrived",
      ]);
    } finally {
      cron.stop();
    }
  },
);

it("matches each repeated webhook once when both automations hold two", async () => {
  const cron = openConditionEditService();
  const addWithTwo = async (everyMs: number) => {
    const job = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs } }),
    );
    await sendWebhook(cron);
    await cron.update(job.id, { name: "Renamed" });
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    return job;
  };
  try {
    const first = await addWithTwo(60_000);
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await cron.update(first.id, { trigger: falseCondition });
    const second = await addWithTwo(45_000);
    await cron.update(second.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
      "Parcel arrived",
      "Parcel arrived",
    ]);
  } finally {
    cron.stop();
  }
});

it("matches a repeated webhook after a one-shot reminder is full", async () => {
  const cron = openConditionEditService();
  const [waiting, pending] = ["a".repeat(1200), "b".repeat(1200)];
  try {
    const first = await cron.add(cronTestInput(receiver));
    await sendWebhook(cron, waiting);
    await sendWebhook(cron);
    {
      using _ = vi
        .spyOn(pluginStateWorker, "executePluginStateOperationInWorker")
        .mockRejectedValueOnce(new Error("Notice inbox unavailable"));
      await cron.add(cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 900_000 } }));
      await expect(cron.update(first.id, { trigger: falseCondition })).rejects.toThrow(
        "Notice inbox unavailable",
      );
    }
    const oneShot = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "at", at: new Date(conditionEditStart + 120_000).toISOString() },
      }),
    );
    await sendWebhook(cron, pending);
    await sendWebhook(cron);
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(oneShot, oneShot.state.nextRunAtMs!)).toEqual([
      "Parcel arrived",
      pending,
    ]);
    const original = await cron.update(first.id, { trigger: null });
    expect(await occurrenceNotices(original, oneShot.state.nextRunAtMs!)).toEqual([waiting]);
  } finally {
    cron.stop();
  }
});

it("adds a condition to an idle automation whose agent is unavailable", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(
      cronTestInput({ agentId: "other", sessionTarget: "session:agent:other:main" }),
    );
    await expect(cron.update(first.id, { trigger: falseCondition })).resolves.toMatchObject({
      trigger: falseCondition,
    });
  } finally {
    cron.stop();
  }
});

it("moves only as many webhooks as one conversation can queue", async () => {
  const cron = openConditionEditService();
  const texts = Array.from({ length: 24 }, (_, index) => `Parcel ${index + 10}`);
  try {
    const first = await cron.add(cronTestInput(receiver));
    for (const text of texts.slice(0, 12)) {
      await sendWebhook(cron, text);
    }
    resetSystemEventsForTest();
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 45_000 } }),
    );
    for (const text of texts.slice(12)) {
      await sendWebhook(cron, text);
    }
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual([
      ...texts.slice(0, 8),
      ...texts.slice(12),
    ]);
    resetSystemEventsForTest();
    const original = await cron.update(first.id, { trigger: null });
    expect(await occurrenceNotices(original, later.state.nextRunAtMs! + 60_000)).toEqual(
      texts.slice(8, 12),
    );
  } finally {
    cron.stop();
  }
});

it("adds a condition while another agent's automations are unavailable", async () => {
  const cron = openConditionEditService();
  try {
    const first = await cron.add(cronTestInput(receiver));
    const later = await cron.add(
      cronTestInput({ ...receiver, schedule: { kind: "every", everyMs: 120_000 } }),
    );
    await cron.add(cronTestInput({ agentId: "other", sessionTarget: "session:agent:other:main" }));
    await cron.add(cronTestInput({ sessionTarget: "session:agent:other:main" }));
    await sendWebhook(cron);
    await cron.update(first.id, { trigger: falseCondition });
    resetSystemEventsForTest();
    expect(await occurrenceNotices(later, later.state.nextRunAtMs!)).toEqual(["Parcel arrived"]);
  } finally {
    cron.stop();
  }
});

it.each(["keep", "clear"])("delivers on schedule after %s pacing", async (edit) => {
  const adapter = gateway();
  const expectedTarget = await captureSessionEventTargetForHost("main", SESSION);
  const start = Date.parse("2030-01-02T09:00:00Z");
  const tomorrow = start + 86_400_000;
  const ready = "R".repeat(1200);
  const captured = Promise.withResolvers<typeof expectedTarget>();
  let pendingWake: ReturnType<CronService["wake"]> | undefined;
  const turns: string[][] = [];
  let now = start - 1;
  const cron = new CronService(
    noticeDeps(adapter, {
      nowMs: () => now,
      runSessionEvent: async ({ sessionPreparation }) => {
        const notices = sessionPreparation!.notices;
        turns.push(notices.events.map((event) => event.text));
        notices.start();
        if (now === start) {
          if (edit === "keep") {
            captured.resolve(expectedTarget);
            expect(await pendingWake).toEqual({ ok: true });
            await send(ready);
            await send(ready);
            await expect(send("S".repeat(1200))).rejects.toThrow("prompt limit");
          }
          return { status: "ok", nextCheck: { delayMs: 300_000 } };
        }
        if (now === start + 120_000) {
          await send("Forced");
        }
        return { status: "ok" };
      },
    }),
  );
  const send = (text: string) =>
    cron.deferHookWake({
      agentId: "main",
      expectedTarget,
      commitGuard: () => {},
      hookAction: "wake",
      text,
    });
  try {
    const job = await cron.add(
      cronTestInput({
        ...receiver,
        pacing: { min: "1m", max: "1h" },
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
      }),
    );
    if (edit === "keep") {
      await adapter.deferSessionEvent(ready, job, expectedTarget, () => {}, tomorrow, {
        revision: resolveCronJobConfigRevision(job),
        assertCurrent() {},
        onOutcome() {},
      });
      resetSystemEventsForTest();
      pendingWake = cron.wake({
        mode: "next-heartbeat",
        text: "During capture",
        expectedTarget,
        captureWakeTarget: () => captured.promise,
      });
    }
    now = start;
    await cron.run(job.id, "due");
    if (edit === "clear") {
      now += 60_000;
      await send("Ready");
      now += 60_000;
      await cron.update(job.id, { pacing: null });
      now = start + 360_000;
      await cron.run(job.id, "force");
    } else {
      now += 120_000;
      await cron.run(job.id, "force");
      now += 180_000;
      await cron.run(job.id, "due");
    }
    now = tomorrow;
    await cron.run(job.id, "due");
    expect(turns).toEqual(
      edit === "clear"
        ? [[], [], ["Ready"]]
        : [[], [], ["During capture", ready, "Forced"], [ready]],
    );
  } finally {
    cron.stop();
  }
});

it("only reads the inbox for paused edits and manual runs that can receive notices", async () => {
  const resolver = gateway();
  const deps = noticeDeps(resolver);
  const cron = new CronService(deps);
  try {
    const input = cronTestInput({
      enabled: false,
      schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
      delivery: { mode: "none" },
    });
    const isolated = await cron.add(input);
    const paused = await cron.add({ ...input, ...receiver });
    const registry = createEmptyPluginRegistry();
    registry.services.push({
      id: "test-events",
      pluginId: "test-events",
      source: "test",
      origin: "workspace",
      service: { id: "test-events", start() {} },
    });
    const event = await withPluginRuntimeRegistryScope(registry, () =>
      cron.add({
        ...input,
        sessionTarget: "main",
        schedule: { kind: "event", source: "test-events", options: {} },
      }),
    );
    const worker = await import("../plugin-state/plugin-state-worker-client.js");
    using read = vi
      .spyOn(worker, "listPluginStateInWorker")
      .mockRejectedValue(new Error("inbox unavailable"));
    await expect(cron.update(isolated.id, { name: "Renamed" })).resolves.toMatchObject({
      name: "Renamed",
      enabled: false,
    });
    await expect(cron.run(isolated.id, "force")).resolves.toMatchObject({ ran: true });
    expect(deps.runIsolatedAgentJob).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    await expect(cron.run(paused.id, "force")).resolves.toMatchObject({ ran: true });
    expect(read).toHaveBeenCalledOnce();
    expect(cron.getJob(paused.id)?.state).toMatchObject({
      lastRunStatus: "error",
      lastError: expect.stringContaining("inbox unavailable"),
    });
    expect(deps.runSessionEvent).not.toHaveBeenCalled();
    read.mockClear();
    await expect(cron.update(event.id, { name: "Renamed event" })).resolves.toMatchObject({
      enabled: false,
    });
    await expect(cron.run(event.id, "force")).resolves.toMatchObject({ ran: true });
    expect(deps.runSessionEvent).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  } finally {
    cron.stop();
  }
});

it("drains accepted notices in order when their combined text no longer fits one check", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "converged" });
  const older = "a".repeat(1200);
  const newer = "b".repeat(1200);
  await adapter.deferSessionEvent(older, job, undefined, () => {}, 200);
  await adapter.deferSessionEvent(newer, job, undefined, () => {}, 100);
  await adapter.rescheduleDeferredSessionEvents(job.id, 100, 200);
  resetSystemEventsForTest();
  const trigger = { script: "return { fire: true };", once: true };
  for (const receiverJob of [
    { ...job, schedule: { kind: "at", at: new Date(200).toISOString() } },
    { ...job, trigger },
    { ...job, schedule: { kind: "cron", expr: "0 9 * * *" }, trigger },
  ] as const) {
    await expect(occurrenceNotices(receiverJob, 200)).rejects.toThrow("prompt limit");
    resetSystemEventsForTest();
  }
  expect(await occurrenceNotices(job, 200)).toEqual([older]);
  expect(await occurrenceNotices(job, 300)).toEqual([newer]);
  expect(await occurrenceNotices(job, 400)).toEqual([]);
});

it.each([
  "keep",
  "delete",
  "disable",
  "failed recovery",
  "rejected enable",
  "unread",
  "unread with overflow",
  "unread live",
  "unread repeated retry",
  "adopted before error",
  "failed preparation",
  "failed restore",
  "unread after rejected correction",
  "unread after rename",
  "recovered one-shot",
  "automatic retry",
  "automatic retry corrected while enabled",
  "automatic retry interrupted",
  "automatic retry interrupted before separate enable",
  "automatic retry after reset",
  "manual retry after reset",
  "queued retry after reset",
  "force delete",
  "empty scratch",
  "continuation",
  "interrupted",
  "interrupted scheduled edit",
  "interrupted force",
  "interrupted edit",
])("handles overdue overflow after a one-shot is corrected (%s)", async (mode) => {
  const adapter = gateway();
  const unread = mode.startsWith("unread");
  const automaticRetry = mode.startsWith("automatic retry");
  const interruptedRetry = mode.startsWith("automatic retry interrupted");
  const separateEnable = mode === "automatic retry interrupted before separate enable";
  const afterReset = mode.endsWith("after reset");
  const resetConversation = () =>
    replaceSessionEntrySync(
      { sessionKey: SESSION },
      { sessionId: "replacement", updatedAt: 2, lifecycleRevision: "new-chat" },
    );
  let failures = mode === "unread repeated retry" ? 2 : unread ? 1 : 0;
  let targetUnavailable = false;
  let interrupt = interruptedRetry || mode === "interrupted force" || mode === "interrupted edit";
  const start = Date.parse("2030-01-02T09:00:00Z");
  const day = 86_400_000;
  const schedule = { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC", staggerMs: 0 };
  let now = start - 1;
  const turns: string[][] = [];
  const createCron = (resolver: ReturnType<typeof gateway>) =>
    new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        ...resolver,
        nowMs: () => now,
        resolveSessionEventTarget: (opts) => {
          if (targetUnavailable) {
            throw new Error("Invalid target");
          }
          return resolver.resolveCronTarget(opts);
        },
        runSessionEvent: async ({ sessionPreparation }) => {
          const { notices } = sessionPreparation!;
          turns.push(notices.events.map(({ text }) => text));
          if (failures > 0) {
            failures--;
            return { status: "error", error: "Invalid input", executionStarted: false };
          }
          notices.start();
          if (automaticRetry && turns.length === 1) {
            return { status: "error", error: "429 rate limited" };
          }
          if (interrupt && turns.length === 2) {
            interrupt = false;
            return {
              status: "error",
              error: STARTUP_INTERRUPTED_ERROR,
              errorClassification: { kind: "permanent" },
            };
          }
          if (mode === "adopted before error" && turns.length === 1) {
            return { status: "error", error: "Invalid input", executionStarted: true };
          }
          if (mode === "continuation" && turns.length === 1) {
            return { status: "ok", nextCheck: { delayMs: 300_000 } };
          }
          return { status: "ok" };
        },
      }),
    );
  let cron = createCron(adapter);
  try {
    const job = await cron.add(
      cronTestInput({
        ...receiver,
        schedule,
        delivery: { mode: "none" },
        payload: {
          kind: "agentTurn",
          message: "test",
          skipIfScratchEmpty: mode === "empty scratch",
        },
      }),
    );
    const a = "a".repeat(1200);
    const b = "b".repeat(1200);
    const c = "c".repeat(1200);
    await adapter.deferSessionEvent(a, job, undefined, () => {}, start + day);
    if (mode !== "unread") {
      await adapter.deferSessionEvent(b, job, undefined, () => {}, start);
    }
    if (mode === "continuation") {
      await adapter.deferSessionEvent(c, job, undefined, () => {}, start + 60_000);
    }
    await adapter.deferSessionEvent("future", job, undefined, () => {}, start + 2 * day);
    await cron.update(job.id, {
      schedule: { kind: "at", at: new Date(start + 900_000).toISOString() },
      deleteAfterRun:
        automaticRetry || afterReset || ["delete", "force delete", "empty scratch"].includes(mode),
    });
    now = start + day + 60_000;
    if (mode === "failed preparation" || mode === "failed restore") {
      const worker = await import("../plugin-state/plugin-state-worker-client.js");
      const failure = new Error("Invalid input");
      using _ =
        mode === "failed restore"
          ? vi.spyOn(worker, "listPluginStateInWorker").mockRejectedValueOnce(failure)
          : vi.spyOn(worker, "comparePluginStateUpdateInWorker").mockRejectedValueOnce(failure);
      await cron.run(job.id, "due");
      expect(turns).toEqual([]);
      expect(cron.getJob(job.id)).toMatchObject({
        enabled: false,
        state: { lastRunStatus: "error" },
      });
      resetSystemEventsForTest();
      now += 60_000;
      await cron.run(job.id, "force");
    } else if (mode === "adopted before error" || mode === "automatic retry") {
      const operations = await import("../plugin-state/plugin-state-operation.js");
      using _ = vi.spyOn(operations, "deletePluginStateKeys").mockRejectedValue(new Error("busy"));
      await cron.run(job.id, "due");
      expect(await noticeStore(job.id).count()).toBe(3);
    } else {
      await cron.run(job.id, "due");
    }
    if (mode === "queued retry after reset") {
      const queue = await import("../cron/service/run-queue.js");
      const drain = queue.drainCronRunQueue;
      using hold = vi.spyOn(queue, "drainCronRunQueue").mockImplementationOnce(async (state) => {
        expect(cron.getJob(job.id)?.state.queuedAtMs).toBe(now);
        resetConversation();
        await drain(state);
      });
      await cron.run(job.id, "force");
      expect(hold).toHaveBeenCalled();
      expect(turns.pop()).toEqual([]);
    } else if (afterReset) {
      resetConversation();
    }
    if (automaticRetry) {
      const retryAt = cron.getJob(job.id)?.state.nextRunAtMs;
      expect(retryAt).toBeGreaterThan(now);
      if (mode === "automatic retry corrected while enabled") {
        now += 2;
        expect(now).toBeLessThan(retryAt!);
        const corrected = await cron.update(job.id, { schedule });
        expect(corrected.state.nextRunAtMs).toBe(start + 2 * day);
        await cron.run(job.id, "force");
        expect(turns).toEqual([[a], []]);
        now = corrected.state.nextRunAtMs!;
        await cron.run(job.id, "due");
        expect(turns).toEqual([[a], [], [b, "future"]]);
        expect(await noticeStore(job.id).count()).toBe(0);
        return;
      }
      if (mode === "automatic retry") {
        cron.stop();
        await cron.waitForIdle();
        cron = createCron(gateway());
      }
      now = retryAt!;
      resetSystemEventsForTest();
      await cron.run(job.id, "due");
      expect(turns.pop()).toEqual([]);
    }
    if (afterReset) {
      if (mode === "manual retry after reset") {
        now += 60_000;
        await cron.run(job.id, "force");
        expect(turns.pop()).toEqual([]);
      }
      expect(turns).toEqual([[a]]);
      expect(cron.getJob(job.id)).toBeUndefined();
      expect(await noticeStore(job.id).count()).toBe(0);
      return;
    }
    expect(turns).toEqual([[a]]);
    expect(cron.getJob(job.id)).toMatchObject({
      enabled: false,
      state: {
        lastRunStatus:
          unread || mode === "adopted before error" || interruptedRetry ? "error" : "ok",
      },
    });
    if (mode === "adopted before error" || mode === "unread with overflow") {
      cron.stop();
      await cron.waitForIdle();
      cron = createCron(gateway());
    }
    if (mode !== "unread live") {
      resetSystemEventsForTest();
    }
    if (mode === "unread after rejected correction") {
      const before = await noticeStore(job.id).entries();
      expect(before).toHaveLength(3);
      const worker = await import("../cron/service/runtime-mutation.js");
      using _ = vi
        .spyOn(worker, "runCronRuntimeMutation")
        .mockRejectedValueOnce(new Error("edit rejected"));
      await expect(cron.update(job.id, { schedule, enabled: true })).rejects.toThrow(
        "edit rejected",
      );
      expect(await noticeStore(job.id).entries()).toEqual(before);
    } else if (mode === "unread after rename") {
      const worker = await import("../plugin-state/plugin-state-worker-client.js");
      using read = vi
        .spyOn(worker, "listPluginStateInWorker")
        .mockRejectedValue(new Error("inbox unavailable"));
      const renamed = await cron.update(job.id, { name: "Changed reminder" });
      expect(renamed.name).toBe("Changed reminder");
      expect(read).not.toHaveBeenCalled();
    }
    if (mode === "disable") {
      const worker = await import("../plugin-state/plugin-state-worker-client.js");
      using clear = vi
        .spyOn(worker, "clearPluginStateInWorker")
        .mockRejectedValueOnce(new Error("busy"));
      await cron.update(job.id, { enabled: false });
      expect(await noticeStore(job.id).count()).toBe(0);
      expect(clear).not.toHaveBeenCalled();
    } else if (mode === "rejected enable") {
      const worker = await import("../cron/service/runtime-mutation.js");
      using _ = vi
        .spyOn(worker, "runCronRuntimeMutation")
        .mockRejectedValueOnce(new Error("edit rejected"));
      const at = new Date(now + 60_000).toISOString();
      await expect(
        cron.update(job.id, { schedule: { kind: "at", at }, enabled: true }),
      ).rejects.toThrow("edit rejected");
      expect(cron.getJob(job.id)?.enabled).toBe(false);
    } else if (mode === "interrupted" || mode === "interrupted scheduled edit") {
      const store = noticeStore(job.id);
      const prior = (await store.entries()).find(({ value }) => value.text === b);
      expect.assert(prior);
      expect(prior.value.overflowForJobCreatedAtMs).toBe(job.createdAtMs);
      const priorDeadline = now + 1;
      await adapter.rescheduleDeferredSessionEvents(
        job.id,
        new Set([prior.key]),
        priorDeadline,
        job.createdAtMs,
      );
      const stopped = cron.getJob(job.id);
      expect.assert(stopped);
      cron.stop();
      await cron.waitForIdle();
      const followUp = now + 300_000;
      const storePath = resolveDefaultCronStorePath(process.env);
      const pending = {
        ...stopped,
        enabled: true,
        state: {
          lastRunAtMs: now,
          lastRunStatus: "ok" as const,
          nextRunAtMs: followUp,
          pacedNextRunAtMs: followUp,
        },
      };
      if (mode === "interrupted scheduled edit") {
        const { queueStore, scheduled } = await import("../cron/store/run-queue.test-support.js");
        const queue = await queueStore(storePath, [pending], followUp);
        await queue.request([scheduled(storePath, pending, followUp)]);
        expect((await queue.drain()).launches).toHaveLength(1);
      } else {
        await writeCronStoreSnapshot({
          storePath,
          jobs: [{ ...pending, state: { ...pending.state, runningAtMs: followUp } }],
        });
      }
      now = followUp + 120_000;
      cron = createCron(gateway());
      await cron.start();
      expect(cron.getJob(job.id)?.state.lastError).toBe(STARTUP_INTERRUPTED_ERROR);
      expect((await store.entries()).find(({ key }) => key === prior.key)?.value).toMatchObject({
        notBeforeRunAtMs: priorDeadline,
        overflowForJobCreatedAtMs: job.createdAtMs,
      });
      if (mode === "interrupted scheduled edit") {
        expect(cron.getJob(job.id)?.enabled).toBe(true);
        await cron.update(job.id, { state: { lastError: "updated" } });
      }
    } else if (mode.startsWith("interrupted")) {
      const next = start + 2 * day;
      await cron.update(job.id, { schedule, enabled: true });
      await cron.update(job.id, {
        schedule: { kind: "at", at: new Date(next).toISOString() },
        deleteAfterRun: false,
      });
      now = next;
      const operations = await import("../plugin-state/plugin-state-operation.js");
      {
        using _ = vi
          .spyOn(operations, "deletePluginStateKeys")
          .mockRejectedValue(new Error("busy"));
        await cron.run(job.id, "due");
      }
      expect(turns.pop()).toEqual([b]);
      expect(cron.getJob(job.id)?.state.lastError).toBe(STARTUP_INTERRUPTED_ERROR);
      expect(await noticeStore(job.id).count()).toBe(1);
      cron.stop();
      await cron.waitForIdle();
      resetSystemEventsForTest();
      cron = createCron(gateway());
      if (mode === "interrupted force") {
        now += 60_000;
        using _ = vi
          .spyOn(operations, "deletePluginStateKeys")
          .mockRejectedValueOnce(new Error("busy"));
        await expect(cron.run(job.id, "force")).resolves.toMatchObject({ ran: true });
        expect(cron.getJob(job.id)?.state.lastError).toContain("busy");
        expect(turns).toEqual([[a]]);
        await cron.run(job.id, "force");
        expect(turns.pop()).toEqual([]);
      } else if (mode === "interrupted edit") {
        const edit = () => cron.update(job.id, { state: { lastError: "updated" } });
        const { db } = openOpenClawStateDatabase();
        db.exec(`CREATE TRIGGER reject_notice_discard BEFORE DELETE ON plugin_state_entries
          WHEN OLD.plugin_id = 'core:cron-deferred-notices'
          BEGIN SELECT RAISE(ABORT, 'notice delete busy'); END`);
        try {
          await expect(edit()).rejects.toThrow("notice delete busy");
        } finally {
          db.exec("DROP TRIGGER reject_notice_discard");
        }
        expect(cron.getJob(job.id)?.state.lastError).toBe(STARTUP_INTERRUPTED_ERROR);
        expect(await noticeStore(job.id).count()).toBe(1);
        await edit();
      }
    } else if (separateEnable) {
      const edited = await cron.update(job.id, { schedule });
      expect(edited.enabled).toBe(false);
      expect(edited.state.lastError).toBe(STARTUP_INTERRUPTED_ERROR);
    } else if (mode === "delete") {
      await cron.update(job.id, { name: "Updated reminder" });
      await cron.update(job.id, { schedule });
    } else if (mode === "empty scratch") {
      await cron.writeScratch(job.id, { content: "" });
      await cron.run(job.id, "force");
      expect(cron.getJob(job.id)?.enabled).toBe(false);
      await cron.writeScratch(job.id, { content: "Resume checks" });
    } else if (mode !== "continuation") {
      if (mode === "unread repeated retry") {
        now = start + 2 * day + 60_000;
        targetUnavailable = true;
        await cron.run(job.id, "force");
        expect(turns).toEqual([[a]]);
        expect(cron.getJob(job.id)?.state.lastError).toContain("Invalid target");
        targetUnavailable = false;
        now += 60_000;
        await cron.run(job.id, "force");
        expect(turns.pop()).toEqual([a]);
        expect(cron.getJob(job.id)?.state.lastRunStatus).toBe("error");
        resetSystemEventsForTest();
      }
      now += 60_000;
      await cron.run(job.id, "force");
      expect(turns.pop()).toEqual(unread ? [a] : []);
      expect(cron.getJob(job.id)?.enabled).toBe(false);
    }
    if (mode === "failed recovery") {
      const before = await noticeStore(job.id).entries();
      const { db } = openOpenClawStateDatabase();
      db.exec(`CREATE TRIGGER reject_notice_move BEFORE UPDATE OF value_json ON plugin_state_entries
        WHEN OLD.plugin_id = 'core:cron-deferred-notices'
        BEGIN SELECT RAISE(ABORT, 'notice write busy'); END`);
      try {
        await expect(cron.update(job.id, { schedule, enabled: true })).rejects.toThrow(
          "notice write busy",
        );
      } finally {
        db.exec("DROP TRIGGER reject_notice_move");
      }
      expect(cron.getJob(job.id)?.enabled).toBe(false);
      expect(await noticeStore(job.id).entries()).toEqual(before);
    }
    const corrected = await cron.update(
      job.id,
      separateEnable ? { enabled: true } : { schedule, enabled: true },
    );
    if (mode === "recovered one-shot") {
      const next = start + 2 * day;
      expect(corrected.state.nextRunAtMs).toBe(next);
      await cron.update(job.id, {
        schedule: { kind: "at", at: new Date(next).toISOString() },
        deleteAfterRun: false,
      });
      now = next;
      failures = 1;
      await cron.run(job.id, "due");
      expect(turns.pop()).toEqual([b]);
      expect(cron.getJob(job.id)).toMatchObject({
        enabled: false,
        state: { lastRunStatus: "error" },
      });
      resetSystemEventsForTest();
      now += 60_000;
      await cron.run(job.id, "force");
      expect(turns).toEqual([[a], [b]]);
      expect(await noticeStore(job.id).count()).toBe(0);
      return;
    }
    if (mode === "failed recovery" || mode === "unread after rejected correction") {
      expect(await noticeStore(job.id).entries()).toMatchObject([
        { value: { text: b, notBeforeRunAtMs: corrected.state.nextRunAtMs } },
      ]);
    }
    await cron.run(job.id, "force");
    now = now >= start + 2 * day ? start + 3 * day : start + 2 * day;
    await cron.run(job.id, "due");
    now += day;
    await cron.run(job.id, "due");
    if (mode === "interrupted scheduled edit") {
      expect(turns).toEqual([[a], [], ["future"], []]);
      return;
    }
    const discarded = mode === "unread" || mode === "disable" || mode.startsWith("interrupted");
    expect(turns).toEqual([[a], [], discarded ? [] : [b], mode === "continuation" ? [c] : []]);
  } finally {
    cron.stop();
  }
});

it("keeps overflow ahead of later notices still in the live queue", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "overflow-order" });
  const a = "a".repeat(1200);
  const b = "b".repeat(1200);
  const c = "c".repeat(1200);
  await adapter.deferSessionEvent(a, job, undefined, () => {}, 100);
  await adapter.deferSessionEvent(b, job, undefined, () => {}, 200);
  await adapter.deferSessionEvent(c, job, undefined, () => {}, 300);
  expect(await occurrenceNotices(job, 250, true, adapter)).toEqual([a]);
  expect(await occurrenceNotices(job, 300, true, adapter)).toEqual([b]);
  expect(await occurrenceNotices(job, 400, true, adapter)).toEqual([c]);
});

it("keeps FIFO order until a run-once condition fires", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "watcher", trigger: { script: "watch", once: true } });
  const a = "a".repeat(1200);
  await adapter.deferSessionEvent(a, job, undefined, () => {}, 100);
  await adapter.deferSessionEvent("b".repeat(1200), job, undefined, () => {}, 200);
  expect(await occurrenceNotices(job, 250, true, adapter, false)).toEqual([]);
  await adapter.deferSessionEvent("C", job, undefined, () => {}, 300);
  expect(await occurrenceNotices(job, 300, true, adapter)).toEqual([a]);
});

it.each(["one-shot", "run-once watcher", "one-shot with no retry left"])(
  "recovers unread webhooks after an interrupted %s",
  async (kind) => {
    const due = Date.now();
    const job = cronTestJob({
      ...receiver,
      id: kind,
      ...(kind !== "run-once watcher"
        ? { schedule: { kind: "at" as const, at: new Date(due).toISOString() } }
        : { trigger: { script: "return { fire: true };", once: true } }),
      state: { runningAtMs: due, nextRunAtMs: due },
    });
    const adapter = gateway();
    for (const text of ["Import finished", "Report ready"]) {
      await adapter.deferSessionEvent(text, job, undefined, () => {}, due);
    }
    resetSystemEventsForTest();
    markInterruptedStartupRun({
      state: createCronServiceState(cronTestDeps({ storePath: "unused" })),
      job,
      runningAtMs: due,
      nowMs: due + 1,
      restartRetryAtMs: kind === "one-shot with no retry left" ? undefined : due + 2,
    });
    expect(await occurrenceNotices(job, due + 2)).toEqual(["Import finished", "Report ready"]);
    expect(await noticeStore(job.id).count()).toBe(0);
  },
);

it.each(["read error", "second restart"])(
  "recovers only later input after the restart retry fails to read the inbox (%s)",
  async (failure) => {
    let now = Date.parse("2030-01-02T09:00:00Z");
    const turns: string[][] = [];
    const create = (adapter: ReturnType<typeof gateway>) =>
      createCronServiceWithStateForTest(
        noticeDeps(adapter, {
          nowMs: () => now,
          runSessionEvent: async ({ sessionPreparation }) => {
            const { notices } = sessionPreparation!;
            await scheduledNoticeBatches
              .get(notices.assertCurrent)
              ?.markExposure(notices.assertCurrent, "transport");
            turns.push(notices.events.map(({ text }) => text));
            notices.settleStarted();
            return turns.length === 1
              ? { status: "error", error: STARTUP_INTERRUPTED_ERROR, interruptedByRestart: true }
              : { status: "ok" };
          },
        }),
      );
    const adapter = gateway();
    let owner = create(adapter);
    try {
      const job = await owner.cron.add(
        cronTestInput({
          ...receiver,
          schedule: { kind: "at", at: new Date(now + 1000).toISOString() },
          deleteAfterRun: false,
          delivery: { mode: "none" },
        }),
      );
      now += 1000;
      await adapter.deferSessionEvent("A", job, undefined, () => {}, now);
      await adapter.deferSessionEvent("B", job, undefined, () => {}, now + 1);
      {
        const ops = await import("../plugin-state/plugin-state-operation.js");
        using _ = vi.spyOn(ops, "deletePluginStateKeys").mockRejectedValue(new Error("busy"));
        await onTimer(owner.state);
      }
      expect(await noticeStore(job.id).count()).toBe(2);
      const retry = owner.cron.getJob(job.id)!.state.nextRunAtMs;
      expect(retry).toBeGreaterThan(now);
      owner.cron.stop();
      await owner.cron.waitForIdle();
      resetSystemEventsForTest();
      owner = create(gateway());
      await owner.cron.readJob(job.id);
      now = retry!;
      const restart = failure === "second restart";
      {
        const worker = await import("../plugin-state/plugin-state-worker-client.js");
        const { createAgentRunRestartAbortError } = await import("../agents/run-termination.js");
        using _ = vi
          .spyOn(worker, "listPluginStateInWorker")
          .mockRejectedValueOnce(
            restart ? createAgentRunRestartAbortError() : new Error("Invalid input"),
          );
        await onTimer(owner.state);
      }
      expect(owner.cron.getJob(job.id)).toMatchObject({
        enabled: false,
        state: {
          lastError: restart ? STARTUP_INTERRUPTED_ERROR : expect.stringContaining("Invalid input"),
        },
      });
      expect(await noticeStore(job.id).count()).toBe(2);
      await owner.cron.run(job.id, "force");
      expect(turns).toEqual([["A"], ["B"]]);
      expect(await noticeStore(job.id).count()).toBe(0);
    } finally {
      owner.cron.stop();
    }
  },
);

it.each([true, "read-only", "transport-refused"] as const)(
  "keeps only unread notices after a recurring turn: %s",
  async (start) => {
    const adapter = gateway();
    const job = cronTestJob({
      ...receiver,
      id: "recurring-cleanup",
      schedule: { kind: "every", everyMs: 60_000 },
    });
    await adapter.deferSessionEvent("Read", job, undefined, () => {}, 100);
    await adapter.deferSessionEvent("Later", job, undefined, () => {}, 200);
    const operations = await import("../plugin-state/plugin-state-operation.js");
    {
      using _ = vi.spyOn(operations, "deletePluginStateKeys").mockRejectedValue(new Error("busy"));
      expect(await occurrenceNotices(job, 100, start, adapter)).toEqual(
        start === "transport-refused" ? [] : ["Read"],
      );
      expect(await noticeStore(job.id).count()).toBe(2);
    }
    resetSystemEventsForTest();
    expect(await occurrenceNotices(job, 200)).toEqual(
      start === "transport-refused" ? ["Read", "Later"] : ["Later"],
    );
    expect(await noticeStore(job.id).count()).toBe(0);
  },
);

it("recovers only the overflow when adoption cleanup was interrupted", async () => {
  const adapter = gateway();
  const job = cronTestJob({ ...receiver, id: "interrupted" });
  const older = "a".repeat(1200);
  const newer = "b".repeat(1200);
  await adapter.deferSessionEvent(older, job, undefined, () => {}, 100);
  await adapter.deferSessionEvent(newer, job, undefined, () => {}, 200);
  const operations = await import("../plugin-state/plugin-state-operation.js");
  const store = noticeStore(job.id);
  {
    using _ = vi.spyOn(operations, "deletePluginStateKeys").mockRejectedValue(new Error("busy"));
    expect(await occurrenceNotices(job, 250)).toEqual([older]);
    expect(await store.count()).toBe(2);
  }
  resetSystemEventsForTest();
  job.state.lastError = STARTUP_INTERRUPTED_ERROR;
  expect(await occurrenceNotices(job, 300)).toEqual([newer]);
  expect(await store.count()).toBe(0);
});

it("retains the notice until adoption, not preparation, and never replays it after restart", async () => {
  const job = cronTestJob({ ...receiver, id: "all-day-reminder" });
  const slot = Date.now() + 60_000;
  await gateway().deferSessionEvent("Bring the umbrella", job, undefined, () => {}, slot);
  const target = await captureSessionEventTargetForHost("main", SESSION, { env: process.env });
  const successorId = randomUUID();
  const successor = await acceptCompactionSuccessor({
    currentTarget: {
      agentId: "main",
      sessionKey: SESSION,
      sessionId: target.sessionId,
      storePath: target.storePath!,
    },
    expectedEntry: {
      sessionId: target.sessionId,
      lifecycleRevision: target.lifecycleRevision,
      activeWriterRunId: undefined,
    },
    assertActive: () => {},
    result: {
      ok: true,
      compacted: true,
      result: { tokensBefore: 1, sessionTarget: { sessionId: successorId } },
    },
  });
  expect(successor.entry.sessionId).toBe(successorId);
  for (const [offset, start, expected] of [
    [-1, false, []],
    [0, false, ["Bring the umbrella"]],
    [1, true, ["Bring the umbrella"]],
    [2, false, []],
  ] as const) {
    resetSystemEventsForTest();
    const runningAtMs = slot + offset;
    expect(await occurrenceNotices(job, runningAtMs, start)).toEqual(expected);
  }
});

it.each(["every", "cron", "at"] as const)(
  "warns only on the switch to a single %s run with a waiting webhook",
  async (kind) => {
    const adapter = gateway();
    const cron = new CronService(noticeDeps(adapter));
    try {
      const schedule =
        kind === "cron"
          ? { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC" }
          : { kind: "every" as const, everyMs: 120_000 };
      const job = await cron.add(cronTestInput({ ...receiver, schedule }));
      const once =
        kind === "at"
          ? { schedule: { kind: "at" as const, at: new Date(Date.now() + 60_000).toISOString() } }
          : { trigger: { script: "return { fire: true };", once: true } };
      expect(
        await cron.deferHookWake({
          agentId: "main",
          hookAction: "wake",
          text: "Bring the umbrella",
          expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
          commitGuard() {},
        }),
      ).toMatchObject({ eventOutcome: "queued" });
      expect(await cron.update(job.id, { name: "Weather" })).not.toHaveProperty("warning");
      resetSystemEventsForTest();
      const edited = await cron.update(job.id, once);
      expect(edited).toHaveProperty("warning", expect.stringContaining("waiting webhook notices"));
      if (kind === "every") {
        expect(edited.state.nextRunAtMs).toBeLessThan(job.state.nextRunAtMs!);
        expect(await occurrenceNotices(edited, edited.state.nextRunAtMs!, false, adapter)).toEqual(
          [],
        );
      }
      expect(cron.getJob(job.id)).not.toHaveProperty("warning");
      expect(await cron.update(job.id, { name: "Forecast" })).not.toHaveProperty("warning");
      const empty = await cron.add(cronTestInput({ ...receiver, schedule }));
      expect(await cron.update(empty.id, once)).not.toHaveProperty("warning");
    } finally {
      cron.stop();
    }
  },
);

const scheduleEdits = [
  ["at", "at"],
  ["cron", "cron"],
  ["every", "every"],
  ["every", "at"],
] as const;
it.each(scheduleEdits)("keeps notices when editing %s to %s", async (from, to) => {
  const adapter = gateway();
  const earlier = Date.parse("2030-01-02T11:00:00Z");
  const later = earlier + 3_600_000;
  const now = earlier - 60_000;
  const cron = new CronService(
    cronTestDeps({
      storePath: resolveDefaultCronStorePath(process.env),
      cronEnabled: false,
      defaultAgentId: "main",
      ...adapter,
      nowMs: () => now,
    }),
  );
  const schedule = (kind: typeof from, ms: number) => {
    if (kind === "every") {
      return { kind: "every" as const, everyMs: ms - now };
    }
    return kind === "at"
      ? { kind: "at" as const, at: new Date(ms).toISOString() }
      : {
          kind: "cron" as const,
          expr: `0 ${new Date(ms).getUTCHours()} * * *`,
          tz: "UTC",
          staggerMs: 0,
        };
  };
  const job = await cron.add(cronTestInput({ ...receiver, schedule: schedule(from, later) }));
  await adapter.deferSessionEvent("Bring the umbrella", job, undefined, () => {}, later);
  const edited = await cron.update(job.id, { schedule: schedule(to, earlier) });
  expect(await occurrenceNotices(edited, earlier - 1, false, adapter)).toEqual([]);
  expect(await occurrenceNotices(edited, earlier, false, adapter)).toEqual(["Bring the umbrella"]);
  resetSystemEventsForTest();
  expect(await occurrenceNotices(edited, earlier)).toEqual(["Bring the umbrella"]);
});

function januaryAt(time: string, day = "04") {
  return Date.parse(`2027-01-${day}T${time}:00Z`);
}

function setTimezone(config: ReturnType<typeof getRuntimeConfig>, userTimezone: string) {
  setRuntimeConfigSnapshot({
    ...config,
    agents: { ...config.agents, defaults: { ...config.agents?.defaults, userTimezone } },
  });
}

function activeWindowInput(expr: string) {
  return cronTestInput({
    ...receiver,
    schedule: { kind: "cron", expr, tz: "UTC", staggerMs: 0 },
    activeHours: { start: "09:00", end: "10:00", timezone: "user" },
  });
}

function recordTurns(turns: string[][]) {
  return (notices: string[]) => {
    turns.push(notices);
  };
}

function openUserTimeService(nowMs: () => number, turns: string[][]) {
  const service = openNoticeService(nowMs, recordTurns(turns));
  service.state.deps.resolveUserTimezone = () => getRuntimeConfig().agents?.defaults?.userTimezone;
  return service;
}

function openNoticeService(
  nowMs: () => number,
  onTurn: (notices: string[]) => Promise<void> | void,
) {
  return createCronServiceWithStateForTest(
    noticeDeps(gateway(), {
      nowMs,
      runSessionEvent: async ({ sessionPreparation }) => {
        const { notices } = sessionPreparation!;
        notices.start();
        await onTurn(notices.events.map((event) => event.text));
        return { status: "ok", executionStarted: true };
      },
    }),
  );
}

async function sendWebhook(cron: CronService, text = "Parcel arrived") {
  return cron.deferHookWake({
    agentId: "main",
    hookAction: "wake",
    expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
    commitGuard: () => {},
    text,
  });
}

it.each([
  { timezone: "America/New_York", unrelatedInboxFailure: false, scenario: "normal" },
  { timezone: "America/New_York", unrelatedInboxFailure: true, scenario: "unrelated inbox" },
  { timezone: "UTC", unrelatedInboxFailure: false, scenario: "manual before pickup" },
  { timezone: "America/New_York", unrelatedInboxFailure: true, scenario: "partial refresh revert" },
  { timezone: "UTC", unrelatedInboxFailure: false, scenario: "restart past missed slot" },
])(
  "delivers a waiting webhook after the user timezone changes ($timezone; unrelated inbox failure: $unrelatedInboxFailure; $scenario)",
  async ({ timezone, unrelatedInboxFailure, scenario }) => {
    const sameTimezone = timezone === "UTC";
    const revert = scenario === "partial refresh revert";
    const restart = scenario === "restart past missed slot";
    const due = januaryAt(sameTimezone ? "09:15" : "14:15");
    const turns: string[][] = [];
    let now = januaryAt(sameTimezone ? "08:14" : "14:14");
    const startedAt = now;
    using _ = vi.spyOn(performance, "now").mockImplementation(() => now - startedAt);
    const open = () => openUserTimeService(() => now, turns);
    let { cron, state } = open();
    const config = getRuntimeConfig();

    let restoreInboxRead: (() => void) | undefined;
    try {
      setTimezone(config, revert ? "America/New_York" : "America/Chicago");
      let { wake } = await captureCronSchedulerWakeForTest(() => cron.start());
      const job = await cron.add(
        activeWindowInput(sameTimezone ? "15 8,9,15 * * 1" : "15 14,15 * * 1"),
      );
      expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
      if (unrelatedInboxFailure) {
        const later = await cron.add(activeWindowInput("15 14,15 * * 1"));
        const namespace = RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX + noticeNamespace(later.id);
        const entries = pluginStateWorker.listPluginStateInWorker;
        const inboxRead = vi
          .spyOn(pluginStateWorker, "listPluginStateInWorker")
          .mockImplementation(async (params) => {
            if (params.namespace === namespace) {
              throw new Error("Notice inbox unavailable");
            }
            return entries(params);
          });
        restoreInboxRead = () => inboxRead.mockRestore();
      }
      if (revert) {
        setTimezone(config, "America/Chicago");
        await wake(state);
        await waitForCronRunQueue(state);
      }
      if (restart) {
        cron.stop();
        await cron.waitForIdle();
        resetSystemEventsForTest();
      }
      setTimezone(config, timezone);
      if (restart) {
        now = januaryAt("09:05");
        ({ cron, state } = open());
        state.deps.cronConfig = { skipMissedJobs: true };
        ({ wake } = await captureCronSchedulerWakeForTest(() => cron.start()));
        now = januaryAt("09:06");
        await cron.run(job.id, "force");
        expect(turns).toEqual([[]]);
      } else if (sameTimezone) {
        now = januaryAt("08:15");
        await wake(state);
        await waitForCronRunQueue(state);
        now = januaryAt("09:05");
        await cron.run(job.id, "force");
        expect(turns).toEqual([[]]);
      }
      now = due;
      await wake(state);
      await waitForCronRunQueue(state);
      expect(turns).toEqual(sameTimezone ? [[], ["Parcel arrived"]] : [["Parcel arrived"]]);
    } finally {
      restoreInboxRead?.();
      cron.stop();
      await cron.waitForIdle();
      setRuntimeConfigSnapshot(config);
    }
  },
);

it("starts an unrelated due job while another notice inbox queue is blocked", async ({
  signal,
}) => {
  let now = januaryAt("14:14");
  const startedAt = now;
  using _ = vi.spyOn(performance, "now").mockImplementation(() => now - startedAt);
  const config = getRuntimeConfig();

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const unblockedStarted = Promise.withResolvers<void>();
  const started: string[] = [];
  const { cron, state } = createCronServiceWithStateForTest(
    noticeDeps(gateway(), { nowMs: () => now }),
  );
  state.readAvailableMemoryBytes = () => 4 * 1024 ** 3;
  state.deps.resolveUserTimezone = () => getRuntimeConfig().agents?.defaults?.userTimezone;
  state.deps.runSessionEvent = async ({ job, sessionPreparation }) => {
    sessionPreparation!.notices.start();
    started.push(job.name);
    if (job.name === "unblocked") {
      unblockedStarted.resolve();
    }
    return { status: "ok", executionStarted: true };
  };
  let held: Promise<unknown> | undefined;
  let ticking: Promise<void> | undefined;
  let restoreInboxRead: (() => void) | undefined;
  try {
    setTimezone(config, "America/Chicago");
    const { wake } = await captureCronSchedulerWakeForTest(() => cron.start());
    const input = activeWindowInput("15 14,15 * * 1");
    const blocked = await cron.add({ ...input, name: "blocked" });
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    await cron.add({ ...input, name: "unblocked" });
    const namespace = RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX + noticeNamespace(blocked.id);
    const entries = pluginStateWorker.listPluginStateInWorker;
    const inboxRead = vi
      .spyOn(pluginStateWorker, "listPluginStateInWorker")
      .mockImplementation(async (params) => {
        if (params.namespace === namespace) {
          entered.resolve();
          await release.promise;
        }
        return entries(params);
      });
    restoreInboxRead = () => inboxRead.mockRestore();
    held = state.deps.planDeferredSessionEventEdit!(blocked);
    await waitForGate(entered.promise, held, "Notice inbox queue did not block", signal);
    setTimezone(config, "America/New_York");
    now = januaryAt("14:15");
    ticking = wake(state);
    void ticking.catch(unblockedStarted.reject);
    await withinTest(unblockedStarted.promise, signal).catch((cause: unknown) => {
      throw new Error("Unrelated due job did not start while the other inbox was held", { cause });
    });
    expect(started).toEqual(["unblocked"]);
  } finally {
    release.resolve();
    cron.stop();
    await Promise.allSettled([held, ticking, cron.waitForIdle()]);
    restoreInboxRead?.();
    setRuntimeConfigSnapshot(config);
  }
});

it.each([
  "skipped slot timezone change",
  "unchanged timezone restart",
  "unchanged restart nominal backlog",
] as const)("preserves deferred webhook pickup after %s", async (scenario) => {
  const backlog = scenario !== "skipped slot timezone change";
  const nominal = scenario === "unchanged restart nominal backlog";
  let now = januaryAt(backlog && !nominal ? "09:14" : "07:14");
  const startedAt = now;
  using _ = vi.spyOn(performance, "now").mockImplementation(() => now - startedAt);
  const turns: string[][] = [];
  const config = getRuntimeConfig();

  const open = () => openUserTimeService(() => now, turns);
  let { cron, state } = open();
  try {
    setTimezone(config, "UTC");
    const { wake } = await captureCronSchedulerWakeForTest(() => cron.start());
    const job = await cron.add(
      activeWindowInput(backlog && !nominal ? "15 9 * * 1" : "15 7-9 * * 1"),
    );
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    if (backlog) {
      cron.stop();
      await cron.waitForIdle();
      resetSystemEventsForTest();
      now = januaryAt("12:00");
      ({ cron, state } = open());
      state.deps.cronConfig = { skipMissedJobs: true };
      await captureCronSchedulerWakeForTest(() => cron.start());
      now = januaryAt("09:20", "05");
      await cron.run(job.id, "force");
      expect(turns).toEqual([["Parcel arrived"]]);
    } else {
      now = januaryAt("07:15");
      await wake(state);
      await waitForCronRunQueue(state);
      expect(turns).toEqual([]);
      now = januaryAt("08:10");
      setTimezone(config, "Europe/Berlin");
      await wake(state);
      await waitForCronRunQueue(state);
      now = januaryAt("08:11");
      await cron.run(job.id, "force");
      expect(turns).toEqual([[]]);
      now = januaryAt("08:15");
      await wake(state);
      await waitForCronRunQueue(state);
      expect(turns).toEqual([[], ["Parcel arrived"]]);
    }
  } finally {
    cron.stop();
    await cron.waitForIdle();
    setRuntimeConfigSnapshot(config);
  }
});

it("keeps the reserved turn's webhook when its active window is edited", async ({ signal }) => {
  let now = januaryAt("09:14");
  const startedAt = now;
  using _ = vi.spyOn(performance, "now").mockImplementation(() => now - startedAt);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const turns: string[][] = [];
  const { cron, state } = openNoticeService(() => now, recordTurns(turns));
  state.deps.resolveUserTimezone = () => "UTC";
  let jobId: string | undefined;
  let running: Promise<unknown> | undefined;
  const execute = cronJobRunner.executeJobCoreWithTimeout;
  const gate = vi
    .spyOn(cronJobRunner, "executeJobCoreWithTimeout")
    .mockImplementation(async (...args) => {
      if (args[1].id === jobId) {
        entered.resolve();
        await release.promise;
      }
      return execute(...args);
    });
  try {
    await cron.start();
    const job = await cron.add(activeWindowInput("15 9,10 * * 1"));
    jobId = job.id;
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    now = januaryAt("09:15");
    running = cron.run(job.id, "due");
    await waitForGate(entered.promise, running, "Run was not reserved", signal);
    await cron.update(job.id, { activeHours: { start: "10:00", end: "11:00", timezone: "user" } });
    release.resolve();
    await running;
    expect(turns).toEqual([["Parcel arrived"]]);
  } finally {
    release.resolve();
    gate.mockRestore();
    cron.stop();
    await Promise.allSettled([running, cron.waitForIdle()]);
  }
});

it("keeps the live cutoff consistent after a lost deadline-write reply", async () => {
  const early = januaryAt("08:15");
  const due = januaryAt("09:15");
  const adapter = gateway();
  const job = cronTestJob({
    ...receiver,
    id: randomUUID(),
    schedule: { kind: "cron", expr: "15 8,9 * * 1", tz: "UTC", staggerMs: 0 },
    state: { nextRunAtMs: due },
  });
  await adapter.deferSessionEvent("Parcel arrived", job, undefined, () => {}, early, {
    revision: resolveCronJobConfigRevision(job),
    assertCurrent() {},
    onOutcome() {},
  });
  const namespace = RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX + noticeNamespace(job.id);
  const update = pluginStateWorker.comparePluginStateUpdateInWorker;
  const unknown = new SqliteWorkerError("Synthetic lost deadline reply", "outcome-unknown");
  let loseReply = true;
  const write = vi
    .spyOn(pluginStateWorker, "comparePluginStateUpdateInWorker")
    .mockImplementation(async (params) => {
      const result = await update(params);
      if (params.namespace === namespace && loseReply) {
        loseReply = false;
        throw unknown;
      }
      return result;
    });
  try {
    job.state.runningAtMs = januaryAt("09:05");
    await expect(adapter.restoreDeferredSessionEvents(job, undefined, () => due)).rejects.toBe(
      unknown,
    );
    expect(await noticeStore(job.id).entries()).toMatchObject([
      { value: { notBeforeRunAtMs: due } },
    ]);
    job.state.runningAtMs = januaryAt("09:07");
    await adapter.restoreDeferredSessionEvents(job, undefined, () => due);
    expect(await occurrenceNotices(job, januaryAt("09:07"), false, adapter)).toEqual([]);
    expect(await occurrenceNotices(job, due, true, adapter)).toEqual(["Parcel arrived"]);
  } finally {
    write.mockRestore();
    await adapter.releaseDeferredSessionEvents();
  }
});

it("delivers a webhook at the first active slot after manual recovery shortens backoff", async () => {
  const at = (time: string) => Date.parse(`2030-01-02T${time}Z`);
  const turns: string[][] = [];
  let now = at("08:59");
  const { cron, state } = openNoticeService(() => now, recordTurns(turns));
  try {
    await cron.start();
    const { id } = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
        activeHours: { start: "14:30", end: "16:00", timezone: "Asia/Kolkata" },
      }),
    );
    vi.spyOn(state.deps, "runSessionEvent").mockResolvedValueOnce({
      status: "error",
      error: "429 rate limited",
      rateLimitResetAt: at("16:00"),
    });
    now = at("09:00");
    await onTimer(state);
    expect((await cron.readJob(id))?.state.nextRunAtMs).toBe(at("16:00"));
    now = at("09:02");
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    now = at("09:05");
    await cron.run(id, "force");
    now = at("10:00");
    await onTimer(state);
    expect(turns).toEqual([[], ["Parcel arrived"]]);
    expect(await noticeStore(id).count()).toBe(0);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

it("keeps skipped and upcoming webhook batches separate when editing to a one-shot", async () => {
  const morning = Date.parse("2030-01-02T08:00:00Z");
  const evening = morning + 12 * 3_600_000;
  const schedule = { kind: "cron", expr: "0 8,20 * * *", tz: "UTC", staggerMs: 0 } as const;
  const first = "a".repeat(1200);
  const second = "b".repeat(1200);
  const turns: string[][] = [];
  let now = morning - 60_000;
  const { cron, state } = openNoticeService(() => now, recordTurns(turns));
  try {
    await cron.start();
    const { id } = await cron.add(
      cronTestInput({
        ...receiver,
        schedule,
        activeHours: { start: "19:00", end: "21:00", timezone: "UTC" },
      }),
    );
    expect(await sendWebhook(cron, first)).toMatchObject({ eventOutcome: "queued" });
    now = morning;
    await onTimer(state);
    now += 60_000;
    expect(await sendWebhook(cron, second)).toMatchObject({ eventOutcome: "queued" });
    await cron.update(id, {
      schedule: { kind: "at", at: new Date(evening).toISOString() },
      deleteAfterRun: true,
    });
    now = evening;
    await onTimer(state);
    expect(turns).toEqual([[first]]);
    expect((await cron.readJob(id))?.enabled).toBe(false);
    now += 60_000;
    await cron.update(id, { schedule, enabled: true });
    now = morning + 86_400_000;
    await onTimer(state);
    now = evening + 86_400_000;
    await onTimer(state);
    expect(turns).toEqual([[first], [second]]);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

it("delivers the waiting webhook when a weekly slot becomes a one-shot at the same time", async () => {
  const start = Date.parse("2030-01-07T09:00:00Z");
  const due = start + 3_600_000;
  const activeHours = { start: "14:15", end: "14:45", timezone: "Asia/Kolkata" };
  const turns: string[][] = [];
  let now = start - 1;
  const { cron, state } = openNoticeService(() => now, recordTurns(turns));
  try {
    await cron.start();
    const { id } = await cron.add(
      cronTestInput({
        ...receiver,
        schedule: { kind: "cron", expr: "0 8,9,10 * * 1", tz: "UTC", staggerMs: 0 },
        activeHours,
      }),
    );
    now = start;
    await onTimer(state);
    now += 60_000;
    expect(await sendWebhook(cron)).toMatchObject({ eventOutcome: "queued" });
    expect((await cron.readJob(id))?.state.nextRunAtMs).toBe(due);
    await cron.update(id, {
      schedule: { kind: "at", at: new Date(due).toISOString() },
      activeHours: { ...activeHours, end: "16:00" },
    });
    now = due;
    await onTimer(state);
    expect(turns).toEqual([[], ["Parcel arrived"]]);
    expect(await noticeStore(id).count()).toBe(0);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

it.each([
  ["restart", "09:00", "10:00"],
  ["delayed start", "09:05", "10:05"],
  ["duplicate", "09:00", "11:00"],
] as const)(
  "delivers a deferred webhook once after a %s (start %s, pickup %s)",
  async (scenario, start, pickup) => {
    const at = (time: string) => Date.parse(`2030-01-02T${time}Z`);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pickups: string[] = [];
    let now = at("08:00:01");
    const openService = () =>
      openNoticeService(
        () => now,
        async (notices) => {
          for (const text of notices) {
            pickups.push(`${new Date(now).toISOString()} ${text}`);
          }
          if (now === at(start)) {
            entered.resolve();
            await release.promise;
          }
        },
      );
    const first = openService();
    let owner = first;
    let running: Promise<void> | undefined;
    try {
      await first.cron.start();
      const { id } = await first.cron.add(
        cronTestInput({
          ...receiver,
          schedule: { kind: "every", everyMs: 3_600_000, anchorMs: at("08:00") },
        }),
      );
      if (scenario === "restart") {
        now = at("08:01");
        await first.cron.run(id, "force");
      }
      now = at(start);
      running = onTimer(first.state);
      await awaitGateBeforeSettlement(entered.promise, running, "Reminder did not start");
      now += 10_000;
      expect(await sendWebhook(first.cron)).toEqual({ ok: true, eventOutcome: "queued" });
      if (scenario === "restart") {
        first.cron.stop();
        advanceCronActiveJobGeneration();
        resetSystemEventsForTest();
        now = at("09:01");
        owner = openService();
        await owner.cron.start();
        const recovered = await owner.cron.readJob(id);
        now = at("09:01:30");
        expect(recovered?.state).toMatchObject({
          lastError: STARTUP_INTERRUPTED_ERROR,
          nextRunAtMs: now,
        });
        await onTimer(owner.state);
      } else {
        if (scenario === "duplicate") {
          now = at("10:01");
          expect(await sendWebhook(first.cron)).toEqual({ ok: true, eventOutcome: "coalesced" });
        } else {
          expect(await noticeStore(id).entries()).toMatchObject([
            { value: { notBeforeRunAtMs: at("10:00") } },
          ]);
        }
        release.resolve();
        await running;
        if (scenario === "delayed start") {
          now = at("10:02");
          await owner.cron.run(id, "force");
        }
      }
      now = at(pickup);
      await onTimer(owner.state);
      expect(pickups).toEqual([`2030-01-02T${pickup}:00.000Z Parcel arrived`]);
    } finally {
      release.resolve();
      owner.cron.stop();
      await Promise.all([running, first.cron.waitForIdle(), owner.cron.waitForIdle()]);
    }
  },
);

it("delivers a notice queued during an hourly run to its rescheduled one-shot", async () => {
  const adapter = gateway();
  const slot = Date.parse("2030-01-02T12:00:00Z");
  const oneShot = slot + 5 * 60_000;
  let now = slot - 1;
  const cron = new CronService(
    noticeDeps(adapter, {
      defaultAgentId: "main",
      nowMs: () => now,
    }),
  );
  const job = await cron.add(
    cronTestInput({
      ...receiver,
      schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
    }),
  );
  const marker = markCronJobActive(job.id);
  try {
    now = slot;
    const expectedTarget = await captureSessionEventTargetForHost("main", SESSION, {
      env: process.env,
    });
    expect(
      await cron.wake({ mode: "next-heartbeat", text: "Bring the umbrella", expectedTarget }),
    ).toEqual({ ok: true });
    const edited = await cron.update(job.id, {
      schedule: { kind: "at", at: new Date(oneShot).toISOString() },
    });
    expect(await occurrenceNotices(edited, oneShot - 1, false, adapter)).toEqual([]);
    expect(await occurrenceNotices(edited, oneShot, true, adapter)).toEqual(["Bring the umbrella"]);
  } finally {
    clearCronJobActive(job.id, marker);
    cron.stop();
  }
});

it("keeps an accepted notice with a once watcher's running occurrence after a schedule edit", async () => {
  const adapter = gateway();
  const slot = Date.parse("2030-01-02T12:00:00Z");
  let now = slot - 1;
  const cron = new CronService(noticeDeps(adapter, { nowMs: () => now }));
  const job = await cron.add(
    cronTestInput({
      ...receiver,
      schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
      trigger: { script: "return { fire: true };", once: true },
    }),
  );
  await cron.deferHookWake({
    hookAction: "agent",
    agentId: "main",
    text: "Bring the umbrella",
    expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
    commitGuard: () => {},
  });
  const marker = markCronJobActive(job.id);
  try {
    now = slot;
    const edited = await cron.update(job.id, {
      schedule: { kind: "cron", expr: "5 * * * *", tz: "UTC", staggerMs: 0 },
    });
    expect(await occurrenceNotices({ ...edited, trigger: undefined }, slot, true, adapter)).toEqual(
      ["Bring the umbrella"],
    );
  } finally {
    clearCronJobActive(job.id, marker);
    cron.stop();
  }
});

it.each(["disable", "remove", "replace conversation"] as const)(
  "does not deliver a retired notice: %s",
  async (action) => {
    const adapter = gateway();
    const cron = new CronService(
      cronTestDeps({
        storePath: resolveDefaultCronStorePath(process.env),
        cronEnabled: false,
        defaultAgentId: "main",
        ...adapter,
      }),
    );
    const job = await cron.add(cronTestInput(receiver));
    const slot = Date.now() + 60_000;
    await adapter.deferSessionEvent("Cancelled", job, undefined, () => {}, slot);
    if (action === "disable") {
      await cron.update(job.id, { enabled: false });
      await cron.update(job.id, { enabled: true });
    } else if (action === "remove") {
      await cron.remove(job.id);
    } else {
      replaceSessionEntrySync(
        { sessionKey: SESSION },
        { sessionId: "replacement", updatedAt: 2, lifecycleRevision: "new-chat" },
      );
    }
    expect(await occurrenceNotices(job, slot, true, adapter)).toEqual([]);
    resetSystemEventsForTest();
    expect(await occurrenceNotices(job, slot + 1)).toEqual([]);
  },
);

it.each([false, true])("refuses a historical notice across compaction: %s", async (compact) => {
  const job = cronTestJob({ ...receiver, id: "historical-reminder" });
  const slot = Date.now() + 60_000;
  await gateway().deferSessionEvent("Old saved request", job, undefined, () => {}, slot);
  const store = noticeStore(job.id);
  const rows = await store.entries();
  expect(rows).toHaveLength(1);
  const { key, value } = rows[0]!;
  const { custody: _custody, ...historical } = value;
  await store.register(key, historical);
  const notices = await import("../sessions/session-notice.js");
  const post = notices.postSessionNotice;
  let transcriptSessionId = SESSION_ID;
  using posting = vi.spyOn(notices, "postSessionNotice").mockImplementation(async (params) => {
    if (compact && transcriptSessionId === SESSION_ID) {
      const successorId = randomUUID();
      const successor = await acceptCompactionSuccessor({
        currentTarget: params.generation,
        expectedEntry: {
          sessionId: params.generation.sessionId,
          lifecycleRevision: params.generation.lifecycleRevision ?? undefined,
          activeWriterRunId: undefined,
        },
        assertActive: () => {},
        result: {
          ok: true,
          compacted: true,
          result: { tokensBefore: 1, sessionTarget: { sessionId: successorId } },
        },
      });
      transcriptSessionId = successor.entry.sessionId;
    }
    return await post(params);
  });
  resetSystemEventsForTest();
  expect(await occurrenceNotices(job, slot)).toEqual([]);
  expect(await store.entries()).toEqual([]);
  expect(await occurrenceNotices(job, slot + 1)).toEqual([]);
  const { projectChatDisplayMessages } = await import("./chat-display-projection.core.js");
  const entries = await readVisibleSessionTranscriptMessageEntries({
    agentId: "main",
    sessionKey: SESSION,
    sessionId: transcriptSessionId,
  });
  const shown = projectChatDisplayMessages(entries.map(({ message }) => message));
  const refusals = shown.filter((message) =>
    JSON.stringify(message).includes("original sign-in could not be authorized"),
  );
  expect(refusals).toHaveLength(1);
  expect(refusals[0]?.role).toBe("assistant");
  expect(JSON.stringify(shown)).not.toContain("Old saved request");
  expect(posting).toHaveBeenCalledTimes(compact ? 2 : 1);
});
