import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { CronConfig } from "../config/types.cron.js";
import { assertValidCronUpdatePatch } from "../gateway/server-methods/cron-input-validation.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import type { CronServiceDeps } from "./service/state.js";
import { loadCronStore } from "./store.js";
import type { CronJobCreate, CronJobPatch, CronStoredJob } from "./types.js";

const { makeStorePath } = setupCronServiceSuite();
const a = "-1001111111111";
const b = "-1002222222222";
const c = "-1003333333333";
const primary = { mode: "announce", channel: "telegram", to: a, threadId: 33 } as const;
const move = { delivery: { channel: "telegram", to: b, threadId: 77 } };
const topic = { after: 1, threadId: 41 };
const owned = { owner: { sessionKey: "agent:main:owner" } };
const slack = { mode: "announce", channel: "slack", to: "channel:C123" } as const;
const account = { accountId: "slack-alerts" };
const alertAccount = { ...owned, delivery: slack, failureAlert: { after: 1, ...account } };
const nestedAccount = { ...owned, delivery: { ...slack, failureDestination: account } };
const inherited = { delivery: primary, failureAlert: topic };
const nested = { ...primary, failureDestination: { threadId: 41 } };
const scoped = {
  agents: {
    old: { delivery: { channel: "telegram", to: b, threadId: 55 } },
    next: { delivery: { channel: "telegram", to: a, threadId: 77 } },
  },
};
const clear = { to: null, channel: null };
type TopicCase = {
  name: string;
  initial: Partial<CronJobCreate>;
  patch: CronJobPatch;
  followUp?: { mode: "none" | "announce" | "webhook"; threadId?: number; patch: CronJobPatch };
  config?: CronConfig;
  expected: { to: string; threadId?: number; accountId?: string } | "repair";
  marker?: boolean;
};

const cases: TopicCase[] = [
  {
    name: "ownerless nested announcement follows the report topic after an account change",
    initial: { delivery: { ...slack, failureDestination: { mode: "announce", ...account } } },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "a nested destination switches the account's channel",
    initial: {
      ...alertAccount,
      delivery: { ...slack, failureDestination: { channel: "slack", to: "channel:C456" } },
    },
    patch: { delivery: { failureDestination: { channel: "telegram", to: c } } },
    expected: { to: c },
  },
  {
    name: "changing the agent switches the default report channel",
    initial: { ...alertAccount, agentId: "old", delivery: { mode: "announce" } },
    patch: { agentId: "next" },
    config: {
      agents: {
        old: { delivery: { channel: "slack", to: "channel:C123" } },
        next: scoped.agents.next,
      },
    },
    expected: { to: a, threadId: 77 },
  },
  {
    name: "owned account-only alert inherits the new topic",
    initial: alertAccount,
    patch: move,
    marker: true,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "owned account-only destination inherits the new topic",
    initial: nestedAccount,
    patch: move,
    marker: true,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "direct alert follows another move after losing its account",
    initial: alertAccount,
    patch: move,
    followUp: { mode: "announce", patch: { delivery: { to: c, threadId: 99 } } },
    expected: { to: c, threadId: 99 },
  },
  {
    name: "direct destination follows a topic change in the new chat",
    initial: nestedAccount,
    patch: move,
    followUp: { mode: "announce", patch: { delivery: { threadId: 88 } } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "muted channel move clears the inherited account before resuming",
    initial: { ...alertAccount, delivery: { ...slack, mode: "none" } },
    patch: move,
    followUp: { mode: "none", patch: { delivery: { mode: "announce" } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "explicit alert account on the new channel",
    initial: alertAccount,
    patch: { ...move, failureAlert: account },
    expected: { to: b, ...account },
  },
  {
    name: "same-channel move retains the account",
    initial: nestedAccount,
    patch: { delivery: { to: "channel:C456" } },
    expected: { to: "channel:C456", ...account },
  },
  {
    name: "independent alert stays on Slack",
    initial: {
      ...alertAccount,
      failureAlert: { ...account, after: 1, channel: "slack", to: "channel:C456" },
    },
    patch: move,
    expected: { to: "channel:C456", ...account },
  },
  {
    name: "unknown previous channel keeps the account",
    initial: { ...alertAccount, delivery: { mode: "announce", channel: "last" } },
    patch: move,
    expected: { to: b, ...account },
  },
  { name: "chat move", initial: inherited, patch: move, expected: { to: b, threadId: 77 } },
  {
    name: "session and clear restore the same chat via new agent defaults",
    initial: { ...inherited, sessionKey: "agent:old:report" },
    patch: { sessionKey: "agent:next:report", delivery: clear },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent and clear restore the same chat via new agent defaults",
    initial: { ...inherited, agentId: "old" },
    patch: { agentId: "next", delivery: clear },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent and recipient change from the old default to the same chat",
    initial: { agentId: "next", delivery: { mode: "announce" }, failureAlert: topic },
    patch: { agentId: "old", delivery: { ...primary, threadId: 77 } },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent alone selects a different default chat",
    initial: { agentId: "next", delivery: { mode: "announce" }, failureAlert: topic },
    patch: { agentId: "old" },
    config: scoped,
    expected: { to: b, threadId: 55 },
  },
  {
    name: "thread-only failure destination",
    initial: { delivery: nested },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "thread-only destination with explicit replacement",
    initial: { delivery: nested },
    patch: { delivery: { ...move.delivery, failureDestination: { threadId: 88 } } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "implicit last chat",
    initial: { delivery: { mode: "announce", channel: "last" }, failureAlert: topic },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "channel without a recipient",
    initial: { delivery: { mode: "announce", channel: "telegram" }, failureAlert: topic },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "enable announcements after none",
    initial: { delivery: { mode: "none" }, failureAlert: topic },
    patch: { delivery: { mode: "announce", ...move.delivery } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "enable announcements in the same chat",
    initial: { delivery: { ...primary, mode: "none" }, failureAlert: topic },
    patch: { delivery: { mode: "announce" } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "move while announcements are off, then enable them",
    initial: { delivery: { ...primary, mode: "none" }, failureAlert: topic },
    patch: move,
    followUp: { mode: "none", threadId: 77, patch: { delivery: { mode: "announce" } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "switch failure alerts from a webhook to the report chat",
    initial: {
      delivery: primary,
      failureAlert: { mode: "webhook", to: "https://example.invalid/notify" },
    },
    patch: { failureAlert: { mode: "announce" } },
    expected: primary,
  },
  {
    name: "switch an inherited webhook to the report chat",
    initial: { delivery: primary, failureAlert: { to: "https://example.invalid/notify" } },
    config: { failureAlert: { mode: "webhook" } },
    patch: { failureAlert: { mode: "announce" } },
    expected: primary,
  },
  {
    name: "an existing standalone announce alert keeps the report route after a webhook-default upgrade",
    initial: { delivery: primary, failureAlert: { mode: "announce" } },
    config: { failureAlert: { mode: "webhook", channel: "telegram", to: c } },
    patch: {},
    expected: primary,
  },
  {
    name: "switch a nested failure destination from a webhook to the report chat",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { mode: "webhook", to: "https://example.invalid/notify" },
      },
    },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "switch an inherited nested webhook to the report chat",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { to: "https://example.invalid/notify" },
      },
    },
    config: { failureAlert: { mode: "webhook" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "switch an inherited nested webhook to announce uses the report chat",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { to: "https://example.invalid/notify" },
      },
    },
    config: { failureAlert: { mode: "webhook", channel: "telegram", to: c } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "making announce explicit on an implicit nested announce destination keeps its chat and topic",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { channel: "telegram", to: "-1004444444444", threadId: 41 },
      },
    },
    config: { failureAlert: { mode: "webhook", channel: "telegram", to: c } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: "-1004444444444", threadId: 41 },
  },
  {
    name: "making announce explicit under an agent-scoped announce default keeps the nested chat",
    initial: {
      agentId: "worker",
      delivery: { ...primary, failureDestination: { to: c } },
    },
    config: {
      failureAlert: { mode: "webhook" },
      agents: { worker: { failureAlert: { mode: "announce", channel: "telegram", to: b } } },
    },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: c },
  },
  {
    name: "making announce explicit under an agent-scoped webhook default clears the stored URL",
    initial: {
      agentId: "worker",
      delivery: {
        ...primary,
        failureDestination: { to: "https://example.invalid/notify" },
      },
    },
    config: { agents: { worker: { failureAlert: { mode: "webhook" } } } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "clearing a nested webhook mode back to the default drops the stored URL",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { mode: "webhook", to: "https://example.invalid/notify" },
      },
    },
    patch: { delivery: { failureDestination: { mode: null } } },
    expected: primary,
  },
  {
    name: "an encoded configured failure topic is cleared on an inherited nested webhook switch",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { to: "https://example.invalid/notify" },
      },
    },
    config: { failureAlert: { mode: "webhook", channel: "telegram", to: `${c}:topic:41` } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "a separate configured failure topic is cleared on an inherited nested webhook switch",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { to: "https://example.invalid/notify" },
      },
    },
    config: {
      failureAlert: { mode: "webhook", channel: "telegram", to: c, threadId: 41 },
    },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "switch a nested failure destination from the report chat to a webhook",
    initial: { delivery: primary },
    patch: {
      delivery: {
        failureDestination: { mode: "webhook", to: "https://example.invalid/notify" },
      },
    },
    expected: { to: "https://example.invalid/notify" },
  },
  {
    name: "switch an inherited webhook to a topic in the report chat",
    initial: { delivery: primary },
    config: { failureAlert: { mode: "webhook", to: "https://example.invalid/notify" } },
    patch: { failureAlert: { mode: "announce", threadId: 41 } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "switch to a webhook and back without retargeting the failure topic",
    initial: inherited,
    patch: { delivery: { mode: "webhook", to: "https://example.invalid/notify" } },
    followUp: {
      mode: "webhook",
      threadId: 41,
      patch: { delivery: { mode: "announce", ...move.delivery } },
    },
    expected: { to: b, threadId: 41 },
  },
  {
    name: "name a topicless chat for the first time",
    initial: { delivery: { mode: "announce", channel: "last" }, failureAlert: topic },
    patch: { delivery: { channel: "telegram", to: b } },
    expected: { to: b },
  },
  {
    name: "threshold only",
    initial: { delivery: primary, failureAlert: { ...topic, after: 2 } },
    patch: { failureAlert: { after: 1 } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "name only",
    initial: inherited,
    patch: { name: "renamed" },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "move again after clearing the inherited topic",
    initial: { ...owned, ...inherited },
    patch: { delivery: { to: b } },
    followUp: { mode: "announce", patch: { delivery: { to: c, threadId: 99 } } },
    expected: { to: c, threadId: 99 },
  },
  {
    name: "independent failure recipient",
    initial: { delivery: primary, failureAlert: { ...topic, channel: "telegram", to: c } },
    patch: move,
    expected: { to: c, threadId: 41 },
  },
  {
    name: "replacement alert topic",
    initial: inherited,
    patch: { ...move, failureAlert: { threadId: 88 } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "owned alert moved to a topicless chat",
    initial: { ...owned, ...inherited },
    patch: { delivery: { to: b } },
    expected: { to: b },
    marker: true,
  },
  {
    name: "owned nested alert moved to an encoded topic",
    initial: { ...owned, delivery: nested },
    patch: { delivery: { to: `${b}:topic:77` } },
    expected: { to: `${b}:topic:77` },
    marker: true,
  },
  {
    name: "policy-only owner",
    initial: { ...owned, delivery: primary, failureAlert: { after: 1 } },
    patch: move,
    expected: "repair",
    marker: false,
  },
  {
    name: "an ordinary owner clearing a destination topic does not select direct alerts",
    initial: { ...owned, delivery: primary, failureAlert: { after: 1 } },
    patch: { delivery: { failureDestination: { threadId: null } } },
    expected: "repair",
    marker: true,
  },
];

it.each(cases)("previews and reloads the failure route for $name", async (scenario) => {
  const { storePath } = await makeStorePath();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
  const repair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(async () => undefined);
  const cronConfig: CronConfig = { failureAlert: { enabled: true, after: 1 }, ...scenario.config };
  const service = () =>
    new CronService(
      cronTestDeps({
        storePath,
        cronConfig,
        runIsolatedAgentJob: async () => ({ status: "error", error: "timeout" }),
        sendCronFailureAlert: send,
        runCronFailureRepair: repair,
      }),
    );
  const cron = service();
  const update = async (currentJob: CronStoredJob, patch: CronJobPatch) => {
    const preview = await assertValidCronUpdatePatch({
      cfg: { cron: cronConfig },
      defaultAgentId: cron.getDefaultAgentId(),
      currentJob,
      patch: structuredClone(patch),
    });
    const saved = await cron.update(currentJob.id, structuredClone(patch));
    const stored = expectDefined(
      (await loadCronStore(storePath)).jobs.find((job) => job.id === currentJob.id),
      "persisted job",
    );
    const revision = resolveCronOperatorExecutionRevision(preview);
    expect.soft(resolveCronOperatorExecutionRevision(saved)).toBe(revision);
    expect.soft(resolveCronOperatorExecutionRevision(stored)).toBe(revision);
    return stored;
  };
  let stored: CronStoredJob;
  try {
    await cron.start();
    const job = await cron.add(cronTestInput(structuredClone(scenario.initial)));
    stored = await update(job, scenario.patch);
    if (scenario.followUp) {
      expect.soft(stored.delivery?.mode).toBe(scenario.followUp.mode);
      expect
        .soft(stored.failureAlert && stored.failureAlert.threadId)
        .toBe(scenario.followUp.threadId);
      stored = await update(stored, scenario.followUp.patch);
    }
  } finally {
    cron.stop();
  }

  const resumed = service();
  try {
    await resumed.start();
    const job = expectDefined(await resumed.readJob(stored.id), "reloaded job");
    expect
      .soft(resolveCronOperatorExecutionRevision(job))
      .toBe(resolveCronOperatorExecutionRevision(stored));
    if (scenario.marker !== undefined) {
      for (const entry of [stored, job]) {
        const destination = entry.delivery?.failureDestination;
        expect.soft(Object.hasOwn(destination ?? {}, "threadId")).toBe(scenario.marker);
        expect.soft(destination?.threadId).toBeUndefined();
      }
    }
    await resumed.run(job.id, "force");
    if (scenario.expected === "repair") {
      expect(repair).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    } else {
      expect(repair).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      const alert = expectDefined(send.mock.calls[0]?.[0], "failure hook");
      expect(alert.to).toBe(scenario.expected.to);
      expect(alert.threadId).toBe(scenario.expected.threadId);
      expect(alert.accountId).toBe(scenario.expected.accountId);
      expect(
        (job.failureAlert && job.failureAlert.accountId) ??
          job.delivery?.failureDestination?.accountId,
      ).toBe(scenario.expected.accountId);
    }
  } finally {
    resumed.stop();
  }
});

it("keeps an inherited webhook URL when making the nested webhook mode explicit", async () => {
  const { storePath } = await makeStorePath();
  const url = "https://alerts.example.invalid/cron";
  const cronConfig: CronConfig = {
    failureAlert: { enabled: true, after: 1, mode: "webhook" },
  };
  const cron = new CronService(
    cronTestDeps({
      storePath,
      cronConfig,
      runIsolatedAgentJob: async () => ({ status: "error", error: "timeout" }),
    }),
  );
  try {
    await cron.start();
    const job = await cron.add(
      cronTestInput({
        delivery: { mode: "webhook", to: url, failureDestination: { to: url } },
      }),
    );
    const patch = { delivery: { failureDestination: { mode: "webhook" } } };
    const preview = await assertValidCronUpdatePatch({
      cfg: { cron: cronConfig },
      defaultAgentId: cron.getDefaultAgentId(),
      currentJob: job,
      patch: structuredClone(patch),
    });
    expect(resolveCronOperatorExecutionRevision(preview)).toBeDefined();
    const saved = await cron.update(job.id, structuredClone(patch));
    expect(saved.delivery?.failureDestination?.to).toBe(url);
    const stored = expectDefined(
      (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      "persisted job",
    );
    expect(stored.delivery?.failureDestination?.to).toBe(url);
  } finally {
    cron.stop();
  }
});

it("does not create report delivery when clearing an owned alert account", async () => {
  const { storePath } = await makeStorePath();
  const cronConfig = { failureAlert: { enabled: true, channel: "telegram" } };
  const cron = new CronService(cronTestDeps({ storePath, cronConfig }));
  try {
    await cron.start();
    const currentJob = await cron.add(
      cronTestInput({
        ...owned,
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Daily reminder" },
        failureAlert: { channel: "slack", ...account },
      }),
    );
    expect(currentJob.delivery).toBeUndefined();
    const patch = { failureAlert: { channel: null } };
    const preview = await assertValidCronUpdatePatch({
      cfg: { cron: cronConfig },
      currentJob,
      patch: structuredClone(patch),
    });
    expect.soft(preview.delivery).toBeUndefined();
    const saved = await cron.update(currentJob.id, patch);
    const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "persisted job");
    for (const job of [saved, stored]) {
      expect.soft(job.delivery).toBeUndefined();
      expect.soft(job.failureAlert).toEqual({});
      expect
        .soft(resolveCronOperatorExecutionRevision(job))
        .toBe(resolveCronOperatorExecutionRevision(preview));
    }
  } finally {
    cron.stop();
  }
});

const moved = { mode: "announce", ...move.delivery } as const;

it.each([
  ["an inherited topic", inherited, moved, {}, 77],
  ["an owned account-only alert", alertAccount, moved, {}, 77],
  [
    "a mode-only failure destination",
    alertAccount,
    { ...moved, failureDestination: { mode: "announce" } },
    {},
    77,
  ],
  [
    "a topicless chat with a global topic",
    inherited,
    { mode: "announce", channel: "telegram", to: b },
    { channel: "telegram", threadId: 99 },
    undefined,
  ],
  [
    "a removed last-channel alert recipient while the report stays in the same chat",
    {
      delivery: {
        ...primary,
        to: b,
        failureDestination: { mode: "announce", channel: "last", to: a },
      },
      failureAlert: topic,
    },
    moved,
    {},
    77,
  ],
  [
    "a different recipient on the last channel",
    { delivery: { ...primary, channel: "last" }, failureAlert: topic },
    moved,
    {},
    77,
  ],
  [
    "the same recipient with an unresolved previous channel",
    { delivery: { ...moved, channel: "last" }, failureAlert: topic },
    moved,
    {},
    41,
  ],
] as const)(
  "re-declaring a report routes alerts for %s",
  async (_name, initial, delivery, defaults, expected) => {
    const { storePath } = await makeStorePath();
    const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
    const repair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(
      async () => undefined,
    );
    const runIsolatedAgentJob = vi.fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>(
      async () => ({ status: "error", error: "timeout" }),
    );
    const resolveOriginDeliveryContext = vi.fn(() => move.delivery);
    const service = () =>
      new CronService(
        cronTestDeps({
          storePath,
          cronConfig: { failureAlert: { enabled: true, after: 1, ...defaults } },
          resolveOriginDeliveryContext,
          runIsolatedAgentJob,
          sendCronFailureAlert: send,
          runCronFailureRepair: repair,
        }),
      );
    let cron = service();
    try {
      await cron.start();
      const input = cronTestInput({ ...initial, declarationKey: "moved-report" });
      const job = await cron.add(input);
      const replacement = cronTestInput({
        declarationKey: input.declarationKey,
        delivery,
      });
      let preview: CronStoredJob | undefined;
      const result = await cron.add(replacement, {
        validateJob: (planned) => {
          preview = structuredClone(planned);
        },
      });
      const saved = expectDefined("job" in result ? result.job : undefined, "saved declaration");
      expect(await cron.add(replacement)).toMatchObject({ id: job.id, updated: false });
      expect.soft(resolveOriginDeliveryContext).not.toHaveBeenCalled();
      const expectDirectAlert = async (to = b, threadId = expected) => {
        await cron.run(job.id, "force");
        expect(repair).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        const alert = expectDefined(send.mock.calls[0]?.[0], "failure alert");
        expect([alert.channel, alert.to, alert.threadId, alert.accountId]).toEqual([
          "telegram",
          to,
          threadId,
          undefined,
        ]);
        send.mockClear();
      };
      await expectDirectAlert();
      runIsolatedAgentJob.mockResolvedValueOnce({ status: "ok", delivered: true });
      await cron.run(job.id, "force");
      cron.stop();

      const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "stored job");
      cron = service();
      await cron.start();
      const reloaded = expectDefined(await cron.readJob(job.id), "reloaded job");
      const planned = expectDefined(preview, "declaration preview");
      if ("owner" in initial) {
        const destination = expectDefined(planned.delivery?.failureDestination, "direct marker");
        expect(Object.hasOwn(destination, "threadId")).toBe(true);
        expect(destination.threadId).toBeUndefined();
      }
      for (const entry of [saved, stored, reloaded]) {
        expect
          .soft(resolveCronOperatorExecutionRevision(entry))
          .toBe(resolveCronOperatorExecutionRevision(planned));
        expect.soft(entry.delivery).toStrictEqual(planned.delivery);
        expect.soft(entry.failureAlert).toStrictEqual(planned.failureAlert);
      }
      expect(reloaded.state.lastFailureAlertAtMs).toBeUndefined();
      await expectDirectAlert();
      if (expected === undefined) {
        runIsolatedAgentJob.mockResolvedValueOnce({ status: "ok", delivered: true });
        await cron.run(job.id, "force");
        const followUp = cronTestInput({
          declarationKey: input.declarationKey,
          delivery: { ...moved, to: c },
        });
        await cron.add(followUp);
        expect(await cron.add(followUp)).toMatchObject({ id: job.id, updated: false });
        cron.stop();
        cron = service();
        await cron.start();
        await expectDirectAlert(c, 77);
      }
    } finally {
      cron.stop();
    }
  },
);

const slackWebhook = {
  mode: "webhook",
  to: "https://example.com/report",
  failureDestination: slack,
} as const;

it.each([
  {
    name: "keeps a muted system event editable",
    initial: { ...owned, delivery: { ...slack, mode: "none" } },
    replacement: { delivery: { mode: "none", ...move.delivery } },
    defaults: {},
    expected: ["last", undefined, account.accountId],
  },
  {
    name: "drops the old account when a system event removes its webhook and Slack destination",
    initial: { delivery: slackWebhook },
    replacement: {},
    defaults: { channel: "telegram", to: b },
    expected: ["telegram", b, undefined],
  },
  {
    name: "keeps the owned alert policy unpinned when a system event removes its webhook",
    initial: { ...owned, delivery: slackWebhook },
    replacement: {},
    defaults: { channel: "telegram", to: b },
    expected: ["telegram", b, account.accountId],
  },
] as const)("re-declaration $name", async ({ initial, replacement, defaults, expected }) => {
  const { storePath } = await makeStorePath();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
  const service = () =>
    new CronService(
      cronTestDeps({
        storePath,
        cronConfig: { failureAlert: { enabled: true, after: 1, ...defaults } },
        runSessionEvent: async () => ({ status: "error", error: "timeout" }),
        sendCronFailureAlert: send,
      }),
    );
  const event = {
    declarationKey: "report",
    sessionTarget: "main",
    payload: { kind: "systemEvent", text: "Run the report." },
  } as const;
  let cron = service();
  try {
    await cron.start();
    const job = await cron.add(
      cronTestInput({ ...event, ...initial, failureAlert: { after: 1, ...account } }),
    );
    const input = cronTestInput({ ...event, ...replacement });
    await cron.add(input);
    expect(await cron.add(input)).toMatchObject({ id: job.id, updated: false });
    cron.stop();
    cron = service();
    await cron.start();
    const reloaded = expectDefined(await cron.readJob(job.id), "reloaded event");
    expect.soft(reloaded.delivery?.failureDestination).toBeUndefined();
    expect.soft(reloaded.failureAlert).not.toHaveProperty("channel");
    await cron.run(job.id, "force");
    expect(send).toHaveBeenCalledTimes(1);
    const alert = expectDefined(send.mock.calls[0]?.[0], "failure alert");
    expect.soft([alert.channel, alert.to, alert.accountId]).toEqual(expected);
    await expect(cron.update(job.id, { name: "renamed" })).resolves.toMatchObject({
      name: "renamed",
    });
  } finally {
    cron.stop();
  }
});
