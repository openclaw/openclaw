import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import { commitSessionTurnInGroup } from "./session-turn-group.js";

// mock-isolation: grouping is tested without a database worker; the real worker is covered by session-transcript-lock.worker.test.ts.
vi.mock("./session-entry-patch.js", () => ({ runSessionEntryWorkerOperation: vi.fn() }));

const operation = vi.mocked(runSessionEntryWorkerOperation);
type Request = Parameters<typeof commitSessionTurnInGroup<string>>[1];
let alone: string[];
let groups: string[][];

beforeEach(() => {
  alone = [];
  groups = [];
  operation.mockReset();
});

function failGroups(error: Error) {
  operation.mockImplementation(async (params) =>
    params.run(
      {
        execute: async (command: { input: { turns: { sessionKey: string }[] } }) => {
          groups.push(command.input.turns.map((turn) => turn.sessionKey));
          throw error;
        },
      } as never,
      (send) => send() as never,
      {} as never,
    ),
  );
}

function join(sessionKey: string, wait?: Promise<void>, reads: string[] = []) {
  return commitSessionTurnInGroup<string>({ agentId: "main", path: "/agent.sqlite" }, {
    plan: {
      agentId: "main",
      sessionKey,
      options: { expectedSessionId: `${sessionKey}-id`, sessionFile: sessionKey, messages: [] },
      ownerSources: reads.map((key) => ({ sessionKey: key })),
    },
    execution: {},
    assertCurrent() {},
    assertOwnerCurrent() {},
    acceptOwnerValidation() {},
    publish() {},
    async runAlone() {
      await wait;
      alone.push(sessionKey);
      return sessionKey;
    },
  } as unknown as Request);
}

it("saves each chat alone after a confirmed group rollback, without mixing dependent chats", async () => {
  failGroups(new Error("rolled back"));
  const gate = createDeferred();
  const results = [
    join("lead", gate.promise),
    join("a"),
    join("b"),
    join("a"),
    join("c", undefined, ["b"]),
    join("d", undefined, ["c"]),
  ];
  gate.resolve();
  expect(await Promise.all(results)).toEqual(["lead", "a", "b", "a", "c", "d"]);
  expect(groups).toEqual([
    ["a", "b"],
    ["a", "c"],
  ]);
  expect(alone).toEqual(["lead", "a", "b", "a", "c", "d"]);
});

it("never repeats a group whose outcome is unknown", async () => {
  const unknown = new SqliteWorkerError("lost receipt", "outcome-unknown");
  failGroups(unknown);
  const gate = createDeferred();
  const lead = join("lead", gate.promise);
  const waiting = Promise.allSettled([join("a"), join("b")]);
  gate.resolve();
  await lead;
  expect(await waiting).toEqual([
    { status: "rejected", reason: unknown },
    { status: "rejected", reason: unknown },
  ]);
  expect(alone).toEqual(["lead"]);
});
