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
import type { CronJobCreate, CronJobPatch } from "./types.js";

const { makeStorePath } = setupCronServiceSuite();
const a = "-1001111111111";
const b = "-1002222222222";
const c = "-1003333333333";
const primary = { mode: "announce", channel: "telegram", to: a, threadId: 33 } as const;
const move = { delivery: { channel: "telegram", to: b, threadId: 77 } };
const topic = { after: 1, threadId: 41 };
const owned = { owner: { sessionKey: "agent:main:owner" } };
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
  config?: CronConfig;
  expected: { to: string; threadId?: number } | "repair";
  marker?: boolean;
};

const cases: TopicCase[] = [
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
  let updated: { id: string; revision: string };
  try {
    await cron.start();
    const job = await cron.add(cronTestInput(structuredClone(scenario.initial)));
    const preview = await assertValidCronUpdatePatch({
      cfg: { cron: cronConfig },
      defaultAgentId: cron.getDefaultAgentId(),
      currentJob: job,
      patch: structuredClone(scenario.patch),
    });
    const saved = await cron.update(job.id, structuredClone(scenario.patch));
    const revision = resolveCronOperatorExecutionRevision(preview);
    expect.soft(resolveCronOperatorExecutionRevision(saved)).toBe(revision);
    updated = { id: job.id, revision };
  } finally {
    cron.stop();
  }

  const stored = expectDefined(
    (await loadCronStore(storePath)).jobs.find((job) => job.id === updated.id),
    "persisted job",
  );
  const resumed = service();
  try {
    await resumed.start();
    const job = expectDefined(await resumed.readJob(updated.id), "reloaded job");
    for (const entry of [stored, job]) {
      expect.soft(resolveCronOperatorExecutionRevision(entry)).toBe(updated.revision);
      if (scenario.marker !== undefined) {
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
    }
  } finally {
    resumed.stop();
  }
});
