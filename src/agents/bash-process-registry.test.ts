import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  acknowledgeNotifyOnExitFrom,
  addSession,
  appendOutput,
  beginNotifyOnExit,
  clearFinishedSessionsForScopes,
  deleteSession,
  getFinishedSession,
  isProcessSessionIdTaken,
  listFinishedSessions,
  markBackgrounded,
  markExitNoticeAdopted,
  markExited,
  markProcessAwaitedByYield,
  onBackgroundProcessesChanged,
  prepareSessionPoll,
  recordNotifyOnExitRemoval,
  setDurableProcessObserver,
  settleNotifyOnExit,
  tail,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createSessionSlug } from "./session-slug.js";

const drainSession = (session: ProcessSession) => prepareSessionPoll(session, undefined);

const randomMocks = vi.hoisted(() => ({ generateSecureInt: vi.fn(() => 0) }));

// mock-isolation: Deterministic session IDs exercise collision handling without real randomness.
vi.mock("../infra/secure-random.js", () => ({ generateSecureInt: randomMocks.generateSecureInt }));

it("releases unrelated backing storage from live, finished, and staged output", async ({
  signal,
}) => {
  const result = await runNodeScript(
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      fileURLToPath(new URL("./bash-process-registry.retention.test-support.ts", import.meta.url)),
    ],
    process.env,
    undefined,
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), signal },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, [result.stdout, result.stderr].join("\n")).toBe(0);
});

function makeSession(
  params: Partial<Parameters<typeof createProcessSessionFixture>[0]>,
): ProcessSession {
  const session = createProcessSessionFixture({
    id: "sess",
    command: "echo test",
    maxOutputChars: 100,
    pendingMaxOutputChars: 30_000,
    backgrounded: true,
    ...params,
  });
  addSession(session);
  return session;
}

function finishOutput(id: string, size: number, output: string, scopeKey?: string) {
  const session = makeSession({ id, maxOutputChars: size, pendingMaxOutputChars: size });
  session.scopeKey = scopeKey;
  appendOutput(session, "stdout", output);
  markExited(session, 0, null, "completed");
  return session;
}

afterEach(() => {
  resetProcessRegistryForTests();
  vi.useRealTimers();
});

beforeEach(() => {
  randomMocks.generateSecureInt.mockReset();
  randomMocks.generateSecureInt.mockReturnValue(0);
  resetProcessRegistryForTests();
});

it("coalesces output without serializing a target for every chunk and preserves later changes", () => {
  vi.useFakeTimers();
  const observed: { agentId?: string; output: string; exited: boolean }[] = [];
  const first = makeSession({ id: "first" });
  const other = makeSession({ id: "other" });
  first.scopeKey = other.scopeKey = "shared-session";
  first.agentId = "first-agent";
  other.agentId = "other-agent";
  const unsubscribe = onBackgroundProcessesChanged(({ agentId }) => {
    const session = agentId === first.agentId ? first : other;
    observed.push({ agentId, output: session.aggregated, exited: session.exited });
  });
  try {
    const serialize = vi.spyOn(JSON, "stringify");
    for (let i = 0; i < 100; i++) {
      appendOutput(first, "stdout", "a");
      appendOutput(other, "stderr", "b");
    }
    const serializations = serialize.mock.calls.length;
    serialize.mockRestore();
    vi.advanceTimersByTime(5_000);
    expect(observed).toEqual([
      { agentId: "first-agent", output: "a".repeat(100), exited: false },
      { agentId: "other-agent", output: "b".repeat(100), exited: false },
    ]);
    vi.advanceTimersByTime(5_000);
    expect(observed).toHaveLength(2);
    appendOutput(first, "stdout", "final");
    markExited(first, 0, null, "completed");
    vi.advanceTimersByTime(5_000);
    expect(observed.at(-1)).toEqual({
      agentId: "first-agent",
      output: "a".repeat(95) + "final",
      exited: true,
    });
    expect(observed).toHaveLength(3);
    expect(serializations).toBe(0);
  } finally {
    unsubscribe();
  }
});

it("announces the start and end of a wait without the output delay", () => {
  vi.useFakeTimers();
  const session = makeSession({ id: "awaited" });
  session.scopeKey = "chat";
  const changed = vi.fn();
  const unsubscribe = onBackgroundProcessesChanged(changed);
  try {
    appendOutput(session, "stdout", "progress");
    vi.advanceTimersByTime(1);
    expect(changed).not.toHaveBeenCalled();
    void markProcessAwaitedByYield(session, "yielded-run");
    vi.advanceTimersByTime(1);
    expect(changed).toHaveBeenCalledTimes(1);
    beginNotifyOnExit(session);
    markExited(session, 0, null, "completed");
    vi.advanceTimersByTime(1);
    settleNotifyOnExit(session);
    vi.advanceTimersByTime(1);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});

it("observes a durable process while unrelated background commands keep finishing", () => {
  vi.useFakeTimers();
  const observe = vi.fn(async () => {});
  const session = makeSession({ id: "durable" });
  session.durable = {
    observe,
    cancel: vi.fn(),
    remove: vi.fn(),
    finalize: observe,
    drain: observe,
  };
  setDurableProcessObserver(observe);
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(83);
    markExited(makeSession({ id: `ordinary-${i}` }), 0, null, "completed");
  }
  expect(observe).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(observe).toHaveBeenCalledOnce();
});

it("suppresses a notify-on-exit event when terminal poll acknowledgement wins the race", () => {
  const session = makeSession({ id: "poll-first" });
  markExited(session, 0, null, "completed");
  acknowledgeNotifyOnExitFrom(session, undefined);

  const remove = vi.fn(() => true);
  recordNotifyOnExitRemoval(session, remove);

  expect(remove).toHaveBeenCalledOnce();
  expect(getFinishedSession("poll-first")?.terminalPollObserved).toBe(true);
  acknowledgeNotifyOnExitFrom(session, undefined);
  expect(remove).toHaveBeenCalledOnce();
});

const out = (text: string) => ["stdout", text] as const;
const err = (text: string) => ["stderr", text] as const;
const alternating = (...pairs: [string, string][]) =>
  pairs.flatMap(([error, output]) => [err(error), out(output)]);
it.each(
  [
    {
      name: "partial eviction",
      cap: 10,
      chunks: [out("aaaaaa"), err("ERR-safe\n"), out("bbbbbb")],
      pendingChars: 10,
      otherChars: 9,
      expected: "aaaaERR-safe\nbbbbbb",
    },
    {
      name: "multiple whole evictions",
      cap: 6,
      chunks: alternating(["<", "aa"], ["|", "bb"], [">", "cc"], ["!", "dddd"]),
      pendingChars: 6,
      otherChars: 4,
      expected: "<|>cc!dddd",
    },
    {
      name: "whole eviction followed by a UTF-16 boundary cut",
      cap: 7,
      chunks: [err("<"), out("aa"), err("|"), out("a🎉bc"), err(">"), out("dddd")],
      pendingChars: 6,
      otherChars: 3,
      expected: "<|bc>dddd",
    },
  ].flatMap((testCase) =>
    (["stdout", "stderr"] as const).map((stream) => ({ name: testCase.name, testCase, stream })),
  ),
)("keeps callback order after $name from $stream", ({ testCase, stream }) => {
  const { cap, chunks, pendingChars, otherChars, expected } = testCase;
  const session = makeSession({ pendingMaxOutputChars: cap });
  const otherStream = stream === "stdout" ? "stderr" : "stdout";
  for (const [source, text] of chunks) {
    appendOutput(session, source === "stdout" ? stream : otherStream, text);
  }
  expect(session).toMatchObject({
    pendingStdoutChars: stream === "stdout" ? pendingChars : otherChars,
    pendingStderrChars: stream === "stderr" ? pendingChars : otherChars,
  });
  expect(drainSession(session)).toMatchObject({ output: expected, outputDropped: true });
  expect(session).toMatchObject({ pendingStdoutChars: 0, pendingStderrChars: 0 });
});

it("keeps aggregate, pending, and tail suffix cuts on UTF-16 boundaries", () => {
  const session = makeSession({ maxOutputChars: 3, pendingMaxOutputChars: 3 });

  appendOutput(session, "stdout", "a🎉bc");

  expect(session).toMatchObject({ aggregated: "bc", pendingStdoutChars: 2 });
  expect(drainSession(session).output).toBe("bc");
  expect(tail("a🎉bc", 3)).toBe("bc");
});

it.each([
  { cap: 4, chunks: ["a界", "🦞", "b"], expected: "界🦞b" },
  { cap: 3, chunks: ["a\ud83e", "\udd9ebc"], expected: "bc" },
  { cap: 4, chunks: ["ab", "\ud800", "cd"], expected: "b\ud800cd" },
  { cap: 5, chunks: ["0123456789", "x", "yz"], expected: "89xyz" },
  { cap: 0, chunks: ["discard", "🦞"], expected: "" },
])("keeps exact capped text across reads and completion: $chunks", ({ cap, chunks, expected }) => {
  const session = makeSession({ maxOutputChars: cap });
  for (const chunk of chunks) {
    appendOutput(session, "stdout", chunk);
    expect(session.aggregated.length).toBeLessThanOrEqual(cap);
    drainSession(session);
  }
  expect(session.aggregated).toBe(expected);
  expect(session.tail).toBe(expected);
  expect(session.totalOutputChars).toBe(chunks.join("").length);
  expect(session.truncated).toBe(true);
  markExited(session, 0, null, "completed");
  appendOutput(session, "stderr", "late");
  expect(session.aggregated).toBe(expected);
  expect(session.tail).toBe(expected);
});

it("cuts a preview at a surrogate pair crossing chunks without truncating the retained log", () => {
  const session = makeSession({ maxOutputChars: 4_000 });
  appendOutput(session, "stdout", "prefix\ud83e");
  appendOutput(session, "stderr", `\udd9e${"z".repeat(1_999)}`);
  expect(session.aggregated).toBe(`prefix🦞${"z".repeat(1_999)}`);
  expect(session.tail).toBe("z".repeat(1_999));
  expect(drainSession(session)).toEqual({
    output: `prefix🦞${"z".repeat(1_999)}`,
    outputDropped: false,
    acknowledge: expect.any(Function),
  });
});

it.each([
  { cap: 4, first: "A", next: "a🦞xyz", expected: "xyz" },
  { cap: 2, first: "\ud800", next: "a\udc00b", expected: "\udc00b" },
])(
  "evicts prior output before keeping an oversized suffix: $next",
  ({ cap, first, next, expected }) => {
    const session = makeSession({ maxOutputChars: cap, pendingMaxOutputChars: cap });
    appendOutput(session, "stdout", first);
    appendOutput(session, "stdout", next);
    expect(session.aggregated).toBe(expected);
    expect(drainSession(session).output).toBe(expected);
  },
);

it("only persists finished sessions when backgrounded", () => {
  const session = makeSession({ backgrounded: false });

  markExited(session, 0, null, "completed");
  expect(listFinishedSessions()).toHaveLength(0);
  expect(session.endedAt).toBeUndefined();

  markBackgrounded(session);
  markExited(session, 0, null, "completed");
  const finishedSessions = listFinishedSessions();
  const endedAt = finishedSessions[0]?.endedAt;
  expect(endedAt).toEqual(expect.any(Number));
  expect(finishedSessions).toEqual([session]);
  expect(session.terminalStatus).toBe("completed");
  deleteSession(session.id);
  expect(session.endedAt).toBe(endedAt);
  expect(listFinishedSessions()).toHaveLength(0);
});

it("evicts older results from a busy session before another session's only result", () => {
  vi.useFakeTimers();
  for (let index = 0; index < 53; index += 1) {
    finishOutput(`finished-${index}`, 100, `output-${index}`);
  }

  expect(listFinishedSessions()).toHaveLength(50);
  expect(getFinishedSession("finished-0")).toBeUndefined();
  expect(getFinishedSession("finished-2")).toBeUndefined();
  expect(getFinishedSession("finished-3")?.aggregated).toBe("output-3");
  expect(getFinishedSession("finished-52")?.aggregated).toBe("output-52");

  const quiet = finishOutput("quiet", 5_000, "x".repeat(5_000), "quiet");
  markExitNoticeAdopted(quiet);
  vi.advanceTimersByTime(1_000);
  for (let index = 0; index < 50; index += 1) {
    finishOutput(`new-${index}`, 100, "busy");
  }
  expect(listFinishedSessions()).toHaveLength(50);
  expect(getFinishedSession("quiet")?.aggregated).toHaveLength(5_000);
  expect(getFinishedSession("new-0")).toBeUndefined();
  expect(getFinishedSession("new-1")?.aggregated).toBe("busy");

  vi.setSystemTime(quiet.expiresAt!);
  finishOutput("new-50", 100, "busy");
  expect(getFinishedSession("quiet")).toBeUndefined();
  expect(listFinishedSessions()).toHaveLength(50);
  expect(getFinishedSession("new-1")?.aggregated).toBe("busy");

  const restored = makeSession({ id: "restored-older" });
  restored.endedAt = quiet.endedAt! + 1;
  markExited(restored, 0, null, "completed");
  expect(getFinishedSession(restored.id)).toBeUndefined();
  expect(getFinishedSession("new-1")?.aggregated).toBe("busy");
});

it("bounds aggregate finished-session output without truncating retained logs", () => {
  for (let index = 0; index < 11; index += 1) {
    finishOutput(`large-finished-${index}`, 250_000, String(index).repeat(250_000));
  }

  expect(listFinishedSessions()).toHaveLength(8);
  expect(getFinishedSession("large-finished-2")).toBeUndefined();
  expect(getFinishedSession("large-finished-3")?.aggregated).toBe("3".repeat(250_000));
  expect(getFinishedSession("large-finished-10")?.aggregated).toBe("10".repeat(125_000));

  finishOutput("quiet", 100, "unread", "quiet");
  for (let index = 0; index < 10; index += 1) {
    finishOutput(`new-${index}`, 200_000, "x".repeat(200_000));
  }
  expect(getFinishedSession("quiet")?.aggregated).toBe("unread");
  expect(getFinishedSession("new-0")).toBeUndefined();
  expect(getFinishedSession("new-1")?.aggregated).toHaveLength(200_000);
});

it("releases the aggregate budget when a completed session is explicitly cleared", () => {
  for (let index = 0; index < 8; index += 1) {
    finishOutput(`clear-budget-${index}`, 250_000, String(index).repeat(250_000));
  }

  deleteSession("clear-budget-3");

  finishOutput("clear-budget-replacement", 250_000, "r".repeat(250_000));

  expect(listFinishedSessions()).toHaveLength(8);
  expect(getFinishedSession("clear-budget-0")?.aggregated).toBe("0".repeat(250_000));
  expect(getFinishedSession("clear-budget-3")).toBeUndefined();
  expect(getFinishedSession("clear-budget-replacement")?.aggregated).toBe("r".repeat(250_000));
});

it("retains the complete newest log when it alone exceeds the aggregate budget", () => {
  finishOutput("oversized-finished", 2_000_001, "x".repeat(2_000_001));

  expect(listFinishedSessions()).toHaveLength(1);
  expect(getFinishedSession("oversized-finished")?.aggregated).toHaveLength(2_000_001);
});

it.each([false, true])(
  "keeps a hidden active session id reserved until exit (backgrounded=%s)",
  (backgrounded) => {
    const session = makeSession({ id: "amber-atlas", backgrounded: false });

    if (backgrounded) {
      markBackgrounded(session);
    }
    deleteSession(session.id);
    expect(createSessionSlug(isProcessSessionIdTaken)).toBe("amber-atlas-2");

    session.backgrounded = false;
    markExited(session, 0, null, "completed");
    expect(createSessionSlug(isProcessSessionIdTaken)).toBe("amber-atlas");
  },
);

it("expires by completion-relative deadlines without retiring captured poll or notification receipts", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-09T00:00:00Z"));
  const long = makeSession({ id: "long", cleanupMs: 4 * 60 * 60 * 1000 });
  const short = makeSession({ id: "short", cleanupMs: 0 });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(120_000);
  expect(getFinishedSession(short.id)).toBeUndefined();
  markExited(long, 0, null, "completed");
  vi.advanceTimersByTime(10_000);
  appendOutput(short, "stdout", "retained poll output");
  markExited(short, 0, null, "completed");
  const endedAt = short.endedAt;
  const expiresAt = short.expiresAt;
  const remove = vi.fn(() => true);
  recordNotifyOnExitRemoval(short, remove);
  const delivery = prepareSessionPoll(short, {});
  expect(delivery.output).toBe("retained poll output");
  expect(long.expiresAt! - long.endedAt!).toBe(3 * 60 * 60 * 1000);
  expect(short.expiresAt! - short.endedAt!).toBe(60_000);
  expect(getFinishedSession(short.id)).toBe(short);
  expect(vi.getTimerCount()).toBe(1);

  vi.advanceTimersByTime(60_000);
  expect(getFinishedSession(short.id)).toBeUndefined();
  expect(getFinishedSession(long.id)).toBe(long);
  expect(short).toMatchObject({
    endedAt,
    expiresAt,
    pendingPollDelivery: { output: "retained poll output" },
  });
  expect(remove).not.toHaveBeenCalled();
  delivery.acknowledge();
  acknowledgeNotifyOnExitFrom(short, undefined);
  expect(remove).toHaveBeenCalledOnce();

  vi.advanceTimersByTime(3 * 60 * 60 * 1000 - 70_000);
  expect(listFinishedSessions()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["delete", "scope", "reset"] as const)(
  "retires its timer after %s removes retained results",
  (removal) => {
    vi.useFakeTimers();
    const first = makeSession({ id: "first", cleanupMs: 60_000 });
    const last = makeSession({ id: "last", cleanupMs: 180_000 });
    last.scopeKey = "retired";
    markExited(first, 0, null, "completed");
    markExited(last, 0, null, "completed");
    deleteSession(first.id);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(getFinishedSession(last.id)).toBe(last);
    if (removal === "delete") {
      deleteSession(last.id);
    } else if (removal === "scope") {
      clearFinishedSessionsForScopes(["retired"]);
    } else {
      resetProcessRegistryForTests();
    }
    expect(listFinishedSessions()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);
