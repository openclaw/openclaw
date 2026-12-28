import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import { commitSessionTurnInGroup } from "./session-turn-group.js";

// mock-isolation: grouping is tested without a database worker; the real worker is covered by session-transcript-lock.worker.test.ts.
vi.mock("./session-entry-patch.js", () => ({ runSessionEntryWorkerOperation: vi.fn() }));

const operation = vi.mocked(runSessionEntryWorkerOperation);
type Request = Parameters<typeof commitSessionTurnInGroup<string>>[1];
let alone: string[];
let groups: string[][];
let state: OpenClawTestState;

afterEach(() => state.cleanup());

beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  database = {
    agentId: "main",
    path: openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path,
  };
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

let database: { agentId: string; path: string };

const queued = (count: number) =>
  vi.waitFor(() =>
    expect([...SQLITE_SESSION_WRITER_QUEUES.values()].map(({ pending }) => pending.length)).toEqual(
      [count],
    ),
  );

const write = (name: string, wait?: Promise<void>) =>
  runOpenClawAgentWriteAdmission(database, async () => {
    await wait;
    alone.push(name);
    return name;
  });

function join(sessionKey: string, reads: string[] = []) {
  return commitSessionTurnInGroup<string>(database, {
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
      alone.push(sessionKey);
      return sessionKey;
    },
  } as unknown as Request);
}

it("saves each chat alone, in its own place, after a confirmed group rollback", async () => {
  failGroups(new Error("rolled back"));
  const gate = createDeferred();
  const results = [
    write("lead", gate.promise),
    join("a"),
    join("b"),
    join("a"),
    join("c", ["b"]),
    join("d", ["c"]),
    join("e"),
    write("other"),
    join("f"),
  ];
  await queued(results.length - 1);
  gate.resolve();
  const order = ["lead", "a", "b", "a", "c", "d", "e", "other", "f"];
  expect(await Promise.all(results)).toEqual(order);
  expect(groups).toEqual([
    ["a", "b"],
    ["a", "c"],
    ["d", "e"],
  ]);
  expect(alone).toEqual(order);
});

it("never repeats a group whose outcome is unknown", async () => {
  const unknown = new SqliteWorkerError("lost receipt", "outcome-unknown");
  failGroups(unknown);
  const gate = createDeferred();
  const lead = write("lead", gate.promise);
  const waiting = Promise.allSettled([join("a"), join("b")]);
  await queued(2);
  gate.resolve();
  await lead;
  expect(await waiting).toEqual([
    { status: "rejected", reason: unknown },
    { status: "rejected", reason: unknown },
  ]);
  expect(alone).toEqual(["lead"]);
});
