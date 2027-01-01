import { expect, test, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  disableCronJobsBoundToSessions,
  resolveCronJobSessionBindings,
} from "./job-session-bindings.js";
import type { CronJob, CronStoredJob } from "./types.js";

test.each([
  [
    "wake/delivery lanes",
    "main",
    "discord:channel:123",
    "main",
    ["agent:main:main", "agent:main:discord:channel:123"],
  ],
  [
    "scoped ownership over default",
    "isolated",
    "agent:ops:main",
    "research",
    ["agent:ops:cron:job1", "agent:ops:main"],
  ],
  ["malformed target", "session: ", undefined, "main", []],
] as const)(
  "resolves job session bindings: %s",
  (_name, sessionTarget, sessionKey, defaultAgentId, expected) => {
    expect([
      ...resolveCronJobSessionBindings(
        { id: "job1", sessionTarget, sessionKey },
        { cfg: {}, defaultAgentId },
      ).keys(),
    ]).toEqual(expected);
  },
);

test("shares binding facts across interleaved session-routing contexts", () => {
  const definition = { id: "shared", sessionTarget: "main" as const };
  const contexts = [
    { cfg: {}, defaultAgentId: "ops" },
    { cfg: {}, defaultAgentId: "research" },
    { cfg: { session: { scope: "global" as const } }, defaultAgentId: "ops" },
  ];
  const expected = ["agent:ops:main", "agent:research:main", "global"];
  const first = contexts.map((opts, index) => {
    const keys = resolveCronJobSessionBindings(definition, opts);
    expect([...keys]).toEqual([[expected[index], ["ops", "research", "ops"][index]]]);
    return keys;
  });
  for (let round = 0; round < 3; round++) {
    contexts.forEach((opts, index) => {
      expect(resolveCronJobSessionBindings(definition, opts)).toBe(first[index]);
    });
  }
});

test("refreshes binding facts after job edits and agent/session routing changes", () => {
  const definition = job({
    id: "changing",
    sessionKey: "delivery",
    sourceConversation: { sessionKey: "source", sessionId: "creator" },
  });
  const cfg: OpenClawConfig = { session: { mainKey: "home" } };
  const opts = { cfg, defaultAgentId: "ops" as string | undefined };
  const check = (expected: string[]) => {
    const keys = resolveCronJobSessionBindings(definition, opts);
    expect([...keys.keys()]).toEqual(expected);
    expect(resolveCronJobSessionBindings(definition, opts)).toBe(keys);
  };
  check(["agent:ops:cron:changing", "agent:ops:delivery", "agent:ops:source"]);
  definition.sessionTarget = "session:other";
  check(["agent:ops:other", "agent:ops:delivery", "agent:ops:source"]);
  definition.sessionKey = "agent:research:delivery";
  check(["agent:research:other", "agent:research:delivery", "agent:research:source"]);
  definition.agentId = "writer";
  definition.sourceConversation!.sessionKey = "new-source";
  check(["agent:writer:other", "agent:research:delivery", "agent:writer:new-source"]);
  definition.agentId = undefined;
  definition.sessionKey = undefined;
  definition.sourceConversation = undefined;
  opts.defaultAgentId = "rebound";
  check(["agent:rebound:other"]);
  definition.sessionTarget = "main";
  check(["agent:rebound:home"]);
  cfg.session!.mainKey = "inbox";
  check(["agent:rebound:inbox"]);
  cfg.session!.scope = "global";
  check(["global"]);
  opts.defaultAgentId = undefined;
  check([]);
  opts.defaultAgentId = "ops";
  definition.sessionTarget = "isolated";
  definition.id = "replaced";
  check(["agent:ops:cron:replaced"]);
  definition.sessionTarget = "session: ";
  check([]);
});

function job(partial: Partial<CronStoredJob> & Pick<CronJob, "id">): CronStoredJob {
  return { enabled: true, sessionTarget: "isolated", ...partial } as CronJob;
}

function fakeUpdateWithPrecondition(currentJobs: () => CronJob[]) {
  return vi.fn(
    async (
      id: string,
      _patch: unknown,
      precondition: (job: CronJob, nowMs: number) => void | Promise<void>,
    ) => {
      const current = currentJobs().find((candidate) => candidate.id === id);
      if (!current) {
        throw new Error(`cron job not found: ${id}`);
      }
      await precondition(current, 0);
      return current;
    },
  );
}

type DisableOptions = Parameters<typeof disableCronJobsBoundToSessions>[0];

async function disable(
  jobs: CronStoredJob[],
  updateWithPrecondition: DisableOptions["cron"]["updateWithPrecondition"],
  {
    defaultAgentId = "main",
    sessionKeys = ["agent:main:cron:bound"],
    prepareGuard = async () => () => {},
    action,
  }: Partial<Pick<DisableOptions, "prepareGuard" | "action">> & {
    sessionKeys?: string[];
    defaultAgentId?: string | null;
  } = {},
) {
  return disableCronJobsBoundToSessions({
    cron: {
      list: async () => jobs,
      updateWithPrecondition,
      getDefaultAgentId: () => defaultAgentId ?? undefined,
    },
    cfg: {},
    sessions: new Map(sessionKeys.map((key) => [key, { sessionId: "creator", agentId: "main" }])),
    prepareGuard,
    action,
  });
}

test("disables only enabled jobs bound to the archived session", async () => {
  const jobs = [
    job({ id: "bound" }),
    job({
      id: "created-here",
      sourceConversation: { sessionKey: "agent:main:cron:bound", sessionId: "creator" },
    }),
    job({ id: "other", sessionTarget: "session:agent:main:other" }),
    job({ id: "already-off", enabled: false, sessionKey: "cron:bound" }),
  ];
  const update = fakeUpdateWithPrecondition(() => jobs);
  expect(await disable(jobs, update)).toEqual({ paused: 2 });
  expect(update.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ["bound", { enabled: false }],
    ["created-here", { enabled: false }],
  ]);
});

test("leaves ownerless jobs unchanged when no canonical default is configured", async () => {
  const jobs = [job({ id: "bound" })];
  const update = fakeUpdateWithPrecondition(() => jobs);
  expect(await disable(jobs, update, { defaultAgentId: null })).toEqual({ paused: 0 });
  expect(update).not.toHaveBeenCalled();
});

test("leaves a job retargeted between the list snapshot and the locked update", async () => {
  const jobs = [job({ id: "bound" })];
  const update = fakeUpdateWithPrecondition(() => {
    jobs[0] = job({ id: "bound", sessionTarget: "session:agent:main:elsewhere" });
    return jobs;
  });
  expect(await disable(jobs, update)).toEqual({ paused: 0 });
  expect(update).toHaveBeenCalledTimes(1);
});

test("retries each failure once and pauses jobs edited meanwhile", async () => {
  const jobs = ["retry", "edited", "stale"].map((id) => job({ id, sessionKey: "cron:bound" }));
  const update = fakeUpdateWithPrecondition(() => [
    jobs[0]!,
    jobs[1]!,
    { ...jobs[2]!, sessionKey: "cron:elsewhere", sessionTarget: "session:agent:main:elsewhere" },
  ]);
  update
    .mockRejectedValueOnce(new Error("busy"))
    .mockImplementationOnce(async () => {
      jobs[1]!.name = "edited";
      throw new Error("changed");
    })
    .mockRejectedValueOnce(new Error("busy"));
  expect(await disable(jobs, update)).toEqual({
    paused: 2,
    failures: { enabled: 1, disabled: 0, unknown: 0 },
  });
  expect(update.mock.calls.map(([id]) => id).toSorted()).toEqual([
    "edited",
    "edited",
    "retry",
    "retry",
    "stale",
    "stale",
  ]);
});

test("reconciles a lost retirement acknowledgement and keeps a job made lasting", async () => {
  const sourceConversation = { sessionKey: "agent:main:cron:bound", sessionId: "creator" };
  const jobs = ["applied", "retry", "edited"].map((id) =>
    job({ id, enabled: false, lifetime: "temporary", sourceConversation, state: {} }),
  );
  const update = fakeUpdateWithPrecondition(() => jobs);
  update
    .mockImplementationOnce(async () => {
      jobs[0]!.state.retiredAtMs = 10;
      throw new Error("lost acknowledgement");
    })
    .mockRejectedValueOnce(new Error("busy"))
    .mockImplementationOnce(async () => {
      jobs[2]!.lifetime = "lasting";
      throw new Error("changed");
    });
  expect(await disable(jobs, update)).toEqual({
    paused: 1,
    retired: 2,
  });
  expect(update.mock.calls.map(([id]) => id).toSorted()).toEqual([
    "applied",
    "edited",
    "retry",
    "retry",
  ]);
});

test("a delete reports a temporary job that became lasting and is still on", async () => {
  const sourceConversation = { sessionKey: "agent:main:cron:bound", sessionId: "creator" };
  const jobs = ["edited", "retry"].map((id) =>
    job({ id, lifetime: "temporary", sourceConversation, state: {} }),
  );
  const update = fakeUpdateWithPrecondition(() => jobs);
  update
    .mockImplementationOnce(async () => {
      jobs[0]!.lifetime = "lasting";
      throw new Error("changed");
    })
    .mockRejectedValueOnce(new Error("busy"));
  expect(await disable(jobs, update, { action: "delete" })).toEqual({
    paused: 0,
    retired: 1,
    failures: { enabled: 1, disabled: 0, unknown: 0 },
  });
  expect(update.mock.calls.map(([id]) => id)).toEqual(["edited", "retry", "retry"]);
});

test("revoked authority blocks the commit and the retry", async () => {
  const jobs = [job({ id: "bound" })];
  let authorized = true;
  const update = vi.fn<DisableOptions["cron"]["updateWithPrecondition"]>(
    async (_id, _patch, check, options) => {
      await check(jobs[0]!, 0);
      authorized = false;
      options?.commitGuard?.();
      return jobs[0]!;
    },
  );
  const result = await disable(jobs, update, {
    prepareGuard: async () => () => {
      if (!authorized) {
        throw new Error("revoked");
      }
    },
  });
  expect(result).toEqual({
    paused: 0,
    failures: { enabled: 1, disabled: 0, unknown: 0 },
  });
  expect(update).toHaveBeenCalledOnce();
});

test("an unavailable store and a failed write do not block the healthy job", async () => {
  const jobs = [job({ id: "unavailable" }), job({ id: "vanished" }), job({ id: "healthy" })];
  const update = fakeUpdateWithPrecondition(() => jobs.filter((item) => item.id !== "vanished"));
  const result = await disable(jobs, update, {
    sessionKeys: jobs.map(({ id }) => `agent:main:cron:${id}`),
    prepareGuard: async (key) => {
      if (key === "agent:main:cron:unavailable") {
        throw new Error("unavailable");
      }
      return () => {};
    },
  });
  expect(result).toMatchObject({ paused: 1, failures: { enabled: 2 } });
  expect(update.mock.calls.map(([id]) => id)).toEqual(["vanished", "healthy", "vanished"]);
});

test.each([
  ["global", "global"],
  ["per-sender", "agent:ops:global"],
] as const)("retains physical ownership and qualified targets in %s scope", (scope, key) => {
  const bindings = resolveCronJobSessionBindings(
    {
      id: "selected",
      agentId: "ops",
      sessionTarget: "session:global",
      sessionKey: "agent:research:global",
      sourceConversation: { sessionKey: "global", sessionId: "creator" },
    },
    { cfg: { session: { scope } }, defaultAgentId: "main" },
  );
  expect(bindings).toEqual(
    new Map([
      [key, "ops"],
      ["agent:research:global", "research"],
    ]),
  );
});
