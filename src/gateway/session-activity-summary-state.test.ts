import { expect, it } from "vitest";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  isActivitySummaryEligible,
  projectSessionActivitySummary,
} from "./session-activity-summary-state.js";

it.each([
  ["agent:main:subagent:hidden", {}, false],
  ["agent:main:cron:task", {}, false],
  ["agent:main:dashboard:visible", { spawnedBy: "agent:main:main" }, true],
  ["agent:main:ordinary", { incognito: true }, false],
  ["agent:main:ordinary", { initializationPending: true }, false],
  ["agent:main:ordinary", { heartbeatIsolatedBaseSessionKey: "agent:main:main" }, false],
] as const)("keeps recap eligibility bound to session facts: %s", (key, facts, expected) => {
  expect(isActivitySummaryEligible(key, { sessionId: "s", updatedAt: 1, ...facts })).toBe(expected);
});

it("retains valid cached text without treating old or uncovered text as fresh", () => {
  const entry: SessionEntry = {
    sessionId: "s",
    updatedAt: 1,
    activitySummary: {
      version: 1,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Saved outcome; approval pending.",
      updatedAt: 1,
      sessionId: "s",
      generation: null,
      maxSeq: 2,
      leafEntryId: "answer",
      coveredMessages: 2,
      totalMessages: 2,
      omittedContent: false,
    },
  };
  const params = {
    key: "agent:main:ordinary",
    agentId: "main",
    entry,
    watermark: { generation: null, maxSeq: 2 },
    compatible: true,
  };
  for (const compatible of [false, null, undefined]) {
    expect(projectSessionActivitySummary({ ...params, compatible })).toEqual({
      state: "unavailable",
    });
  }
  expect(projectSessionActivitySummary(params)).toMatchObject({
    text: entry.activitySummary!.text,
    state: "current",
  });
  expect(
    projectSessionActivitySummary({ ...params, watermark: { generation: null, maxSeq: 3 } }),
  ).toMatchObject({ text: entry.activitySummary!.text, state: "stale" });
  expect(
    projectSessionActivitySummary({ ...params, entry: { ...entry, sessionId: "replacement" } }),
  ).toEqual({ state: "unavailable" });
  expect(
    projectSessionActivitySummary({
      ...params,
      watermark: { generation: "rewound-generation", maxSeq: 3 },
    }),
  ).toEqual({ state: "unavailable" });
});
