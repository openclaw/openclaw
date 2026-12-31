import { expect, test, vi } from "vitest";
import {
  disableCronJobsBoundToSessions,
  resolveCronJobSessionBindings,
} from "./job-session-bindings.js";
import type { CronJob, CronStoredJob } from "./types.js";

const CREATOR = "agent:main:dashboard:creator";
const SOURCE = { sessionKey: CREATOR, sessionId: "creator-session" };

function job(partial: Partial<CronStoredJob> & Pick<CronJob, "id">): CronStoredJob {
  return { enabled: true, sessionTarget: "isolated", createdAtMs: 1, ...partial } as CronJob;
}

const keys = (definition: CronStoredJob) => [
  ...resolveCronJobSessionBindings(definition, { cfg: {}, defaultAgentId: "main" }).keys(),
];

test("a job that outlives its creating conversation is not bound to it", () => {
  expect(keys(job({ id: "linked", sourceConversation: SOURCE }))).toEqual([
    "agent:main:cron:linked",
    CREATOR,
  ]);
  expect(
    keys(job({ id: "outliving", sourceConversation: SOURCE, outliveConversation: true })),
  ).toEqual(["agent:main:cron:outliving"]);
});

test("an explicit delivery lane stays bound when the job outlives its conversation", () => {
  expect(
    keys(
      job({
        id: "lane",
        sessionKey: CREATOR,
        sourceConversation: SOURCE,
        outliveConversation: true,
      }),
    ),
  ).toEqual(["agent:main:cron:lane", CREATOR]);
});

test("turning the opt-in on or off in place refreshes the binding", () => {
  const definition = job({ id: "toggled", sourceConversation: SOURCE });
  expect(keys(definition)).toContain(CREATOR);
  definition.outliveConversation = true;
  expect(keys(definition)).not.toContain(CREATOR);
  delete definition.outliveConversation;
  expect(keys(definition)).toContain(CREATOR);
});

test("archiving the creating conversation pauses or retires linked jobs but not ones that outlive it", async () => {
  const jobs = [
    job({ id: "linked", sourceConversation: SOURCE }),
    job({ id: "temporary", sourceConversation: SOURCE, lifetime: "temporary" }),
    job({ id: "outliving", sourceConversation: SOURCE, outliveConversation: true }),
    job({
      id: "outliving-temporary",
      sourceConversation: SOURCE,
      lifetime: "temporary",
      outliveConversation: true,
    }),
  ];
  const updateWithPrecondition = vi.fn(
    async (
      id: string,
      _patch: unknown,
      precondition: (current: CronJob, nowMs: number) => void | Promise<void>,
    ) => {
      const current = jobs.find((candidate) => candidate.id === id) as CronJob;
      await precondition(current, 0);
      return current;
    },
  );
  const result = await disableCronJobsBoundToSessions({
    cron: { list: async () => jobs, updateWithPrecondition, getDefaultAgentId: () => "main" },
    cfg: {},
    sessions: new Map([[CREATOR, { sessionId: "creator-session", agentId: "main" }]]),
    prepareGuard: async () => () => {},
  });
  expect(updateWithPrecondition.mock.calls.map(([id]) => id).toSorted()).toEqual([
    "linked",
    "temporary",
  ]);
  expect(result).toMatchObject({ paused: 1, retired: 1, skipped: 0 });
});
