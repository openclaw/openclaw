import { describe, expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import type { SessionMessageEntry } from "../sessions/session-manager-types.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import {
  limitCliForkReplayTurns,
  limitCliResumeTurns,
  selectCliResumeEntries,
} from "./session-history-resume.js";

type Turn = { entry: SessionMessageEntry; message: { role: string; content: string } };

function turn(id: string, role: "user" | "assistant", rendered: "user" | "assistant" = role): Turn {
  const entry: SessionMessageEntry = {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-17T00:00:00.000Z",
    message:
      role === "user"
        ? makeUserMessage(id, 1)
        : buildAssistantMessage({
            model: { api: "openclaw-transcript", provider: "openclaw", id: "delivery-mirror" },
            content: [{ type: "text", text: id }],
            stopReason: "stop",
            usage: buildUsageWithNoCost({}),
          }),
  };
  return { entry, message: { role: rendered, content: id } };
}

const ids = (turns: Turn[]) => turns.map(({ entry }) => entry.id);

function input(id: string, steerTargetRunId?: string) {
  const { entry } = turn(id, "user");
  Object.assign(entry.message, {
    idempotencyKey: `${id}:user`,
    ...(steerTargetRunId && { __openclaw: { steerTargetRunId } }),
  });
  return entry;
}

describe("limitCliForkReplayTurns", () => {
  it("keeps a quoted scheduler notice with the opener without costing a steering input", () => {
    const steering = Array.from({ length: 7 }, (_, index) => turn(`steer-${index}`, "user"));
    const turns = [turn("notice", "assistant", "user"), turn("fix-it", "user"), ...steering];
    expect(ids(limitCliForkReplayTurns(turns, "fix-it", 8))).toEqual([
      "notice",
      "fix-it",
      ...ids(steering),
    ]);
  });

  it("keeps or drops a correction together with the unanswered input it corrects", () => {
    const replay = [
      input("stopped"),
      input("correction", "stopped"),
      ...Array.from({ length: 7 }, (_, index) => input(`newer-${index}`)),
    ].map((entry) => ({ entry, message: { role: "user", content: entry.id } }));
    expect(ids(limitCliForkReplayTurns(replay, undefined, 8))).toEqual(ids(replay.slice(2)));
    expect(ids(limitCliForkReplayTurns(replay, undefined, 9))).toEqual(ids(replay));
  });

  it("keeps or drops a notice together with the later input it precedes", () => {
    const older = Array.from({ length: 6 }, (_, index) => turn(`older-${index}`, "user"));
    const turns = [
      turn("opener", "user"),
      ...older,
      turn("notice", "assistant", "user"),
      turn("fix-it", "user"),
    ];
    const kept = ids(limitCliForkReplayTurns(turns, "opener", 8));
    expect(kept).toHaveLength(9);
    expect(kept.slice(-2)).toEqual(["notice", "fix-it"]);
    expect(ids(limitCliForkReplayTurns(turns, "opener", 7))).toEqual([
      "opener",
      ...ids(older.slice(1)),
      "notice",
      "fix-it",
    ]);
    expect(ids(limitCliForkReplayTurns(turns, "opener", 2))).toEqual([
      "opener",
      "notice",
      "fix-it",
    ]);
    expect(ids(limitCliForkReplayTurns(turns, "opener", 1))).toEqual(["opener"]);
  });
});

describe("limitCliResumeTurns", () => {
  it("keeps the latest turns with their notice and leaves other histories unchanged", () => {
    const later = Array.from({ length: 7 }, (_, index) =>
      turn(`later-${index}`, index % 2 ? "user" : "assistant"),
    );
    const turns = [turn("notice", "assistant", "user"), turn("fix-it", "user"), ...later];
    expect(ids(limitCliResumeTurns(turns, 8))).toEqual(["notice", "fix-it", ...ids(later)]);
    expect(ids(limitCliResumeTurns(turns, 7))).toEqual(ids(later));

    const plain = Array.from({ length: 10 }, (_, index) => turn(`plain-${index}`, "user"));
    expect(ids(limitCliResumeTurns(plain, 8))).toEqual(ids(plain.slice(-8)));
  });
});

describe("trailing scheduler notice", () => {
  it("keeps a notice for the separately supplied reply without counting it", () => {
    const unseen = Array.from({ length: 8 }, (_, index) =>
      turn(`unseen-${index}`, index % 2 ? "assistant" : "user"),
    );
    const turns = [...unseen, turn("notice", "assistant", "user")];
    expect(ids(limitCliResumeTurns(turns, 8))).toEqual([...ids(unseen), "notice"]);
    expect(ids(limitCliForkReplayTurns(turns, "unseen-0", 8))).toEqual([...ids(unseen), "notice"]);
  });
});

describe("selectCliResumeEntries", () => {
  const select = (
    entries: SessionMessageEntry[],
    requester?: string,
    currentTurn?: { entryId?: string },
  ) =>
    selectCliResumeEntries(
      entries,
      undefined,
      true,
      undefined,
      undefined,
      new Set(entries),
      (entry) => entry.id === requester,
      () => undefined,
      currentTurn,
    ).map(({ id }) => id);

  it("keeps inputs no reply answered before a started turn, not later corrections", () => {
    const reply = turn("reply", "assistant").entry;
    Object.assign(reply.message, { __openclaw: { runId: "answered" } });
    const entries = [
      input("stopped"),
      input("correction", "stopped"),
      input("answered"),
      input("later"),
      reply,
      input("spawn"),
      input("other-correction", "other-run"),
    ];
    expect(select(entries, "spawn", { entryId: "child-opening" })).toEqual([
      "stopped",
      "correction",
      "spawn",
    ]);
    const direct = entries.slice(0, 2);
    expect(select(direct, undefined, {})).toEqual(["stopped", "correction"]);
    expect(select(direct)).toEqual([]);
  });

  it.each([
    {
      name: "result",
      fields: {
        model: "automation-result",
        openclawAutomation: { kind: "cron", jobId: "report", runId: "report:1" },
      },
    },
    {
      name: "script notice",
      fields: {
        idempotencyKey: "cron-script-notice:report",
        openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
      },
    },
  ])("does not count a scheduled $name as the reply to a stopped input", ({ fields }) => {
    const result = turn("cron-result", "assistant").entry;
    Object.assign(result.message, fields);
    const entries = [input("screenshot"), result, input("spawn")];
    expect(select(entries, "spawn", { entryId: "child-opening" })).toEqual(["screenshot", "spawn"]);
  });
});
