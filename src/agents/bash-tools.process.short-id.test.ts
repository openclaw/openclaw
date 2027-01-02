import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createProcessSessionId } from "./bash-process-id.js";
import {
  addSession,
  appendOutput,
  getFinishedSession,
  getSession,
  markExited,
  recordNotifyOnExitRemoval,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { buildExecRunningResult } from "./bash-tools.exec-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";
import { isToolResultError } from "./tool-result-error.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";

const OLD_BOOT = "000000000000";
const UNKNOWN = "no-such-command";
const scope = { scopeKey: "caller" };

afterEach(() => {
  resetProcessRegistryForTests();
  resetDiagnosticSessionStateForTest();
});

function start(overrides: Partial<ProcessSession> = {}) {
  const id = overrides.id ?? createProcessSessionId();
  const session = Object.assign(
    createProcessSessionFixture({ id, command: "npm test", backgrounded: true }),
    { scopeKey: scope.scopeKey, ...overrides },
  );
  addSession(session);
  appendOutput(session, "stdout", "command output\n");
  return { session, id, shortId: id.slice(0, id.lastIndexOf(":")) };
}

type Result = Awaited<ReturnType<ReturnType<typeof createProcessTool>["execute"]>>;
const call = (action: string, sessionId: string) =>
  createProcessTool(scope).execute(action, { action, sessionId });

function expectSameAsUnknown(result: Result, sessionId: string, unknown: Result) {
  expect(getTextContent(unknown)).toContain(`Process ${UNKNOWN} is no longer tracked`);
  expect(JSON.stringify(result).replaceAll(sessionId, "ID")).toBe(
    JSON.stringify(unknown).replaceAll(UNKNOWN, "ID"),
  );
}

test.each(["poll", "log", "kill", "clear", "write", "send-keys", "submit", "paste"])(
  "%s answers a short ID with the full one and does nothing",
  async (action) => {
    const { session, id, shortId } = start();
    const result = await call(action, shortId);
    expect(result.details).toMatchObject({ status: "failed" });
    expect(getTextContent(result)).toBe(
      `${shortId} is not a full session ID. Matching command: ${id} (npm test), running. Check that it is the one you mean, then retry with the full ID.`,
    );
    expect(getSession(id)).toBe(session);
    expect(session.cancellationRequested).not.toBe(true);
    expect(getTextContent(await call("poll", id))).toContain("command output");
  },
);

test.each(["poll", "log", "clear"])(
  "%s by short ID keeps a finished command's output and completion notice",
  async (action) => {
    const { session, id, shortId } = start();
    markExited(session, 0, null, "completed");
    const removeNotice = vi.fn(() => true);
    recordNotifyOnExitRemoval(session, removeNotice);

    const refused = await call(action, shortId);
    acknowledgeInternalToolResult(refused);
    expect(getTextContent(refused)).toContain(`${id} (npm test), completed.`);
    expect(getFinishedSession(id)).toBe(session);
    expect(removeNotice).not.toHaveBeenCalled();

    const full = await call("poll", id);
    expect(getTextContent(full)).toContain("command output");
    acknowledgeInternalToolResult(full);
    expect(removeNotice).toHaveBeenCalledOnce();
  },
);

test("lists every match, including a service kept from before a restart", async () => {
  const { id, shortId } = start();
  const kept = start({ id: `${shortId}:${OLD_BOOT}`, command: "npm run serve" });
  const text = getTextContent(await call("poll", shortId));
  expect(text).toContain("Matching commands: ");
  expect(text).toContain(`${id} (npm test), running`);
  expect(text).toContain(`${kept.id} (npm run), running`);
});

test("names a single match kept from before a restart", async () => {
  const { id } = start({ id: `calm-dune:${OLD_BOOT}`, title: "Serve preview files" });
  expect(getTextContent(await call("poll", "calm-dune"))).toContain(
    `Matching command: ${id} (Serve preview files), running.`,
  );
});

test("keeps MCP titles out of short-ID diagnostics and ordinary exec follow-ups", async () => {
  const { session, id, shortId } = start({
    command: "mcp example search",
    title: "Server supplied title",
    mcpTask: true,
  });
  const text = getTextContent(await call("poll", shortId));
  expect(text).toContain(`${id} (mcp example), running`);
  expect(text).not.toContain("Server supplied title");

  const current = start().session;
  const followUp = buildExecRunningResult({ session: current, startedAt: 2 }, 10, []);
  expect(getTextContent(followUp)).toContain(`${id} (mcp example)`);
  expect(getTextContent(followUp)).not.toContain("Server supplied title");
  expect(session.title).toBe("Server supplied title");
});

test("preserves identifying text in an untitled command list label", async () => {
  start({ command: `tail "/logs/${" ".repeat(60)}preview${" ".repeat(60)}.log"` });
  const listed = await createProcessTool(scope).execute("list", { action: "list" });
  expect(getTextContent(listed)).toContain(":: tail /logs/ preview .log");
});

test("does not infer a restart or reveal a command from a mistyped full ID", async () => {
  const { id } = start();
  const typo = id.slice(0, -1) + (id.endsWith("0") ? "1" : "0");
  const result = await call("poll", typo);
  const text = getTextContent(result);
  expect(result.details).toMatchObject({ status: "failed" });
  expect(text).toContain("may be incorrect or from before a Gateway restart");
  expect(text).not.toContain(id);
  expect(text).not.toContain("command output");
});

test("keeps the existing answer for partial names and hidden commands", async () => {
  const { shortId } = start();
  const hidden = start({ scopeKey: "someone-else" });
  const unknown = await call("poll", UNKNOWN);
  const partial = shortId.slice(0, -1);
  expectSameAsUnknown(await call("poll", partial), partial, unknown);
  expectSameAsUnknown(await call("poll", hidden.shortId), hidden.shortId, unknown);
});

test.each([
  ["succeeds after a retry with the full ID", true],
  ["still fails without a retry", false],
])("a quiet scheduled run %s", async (_name, retry) => {
  const { shortId } = start();
  const observe = createToolTerminalObserver("run");
  const poll = async (sessionId: string) => {
    const result = await call("poll", sessionId);
    observe({
      toolName: "process",
      arguments: { action: "poll", sessionId },
      executionStarted: true,
      ...(isToolResultError(result)
        ? { outcome: "failure", failure: { error: getTextContent(result) } }
        : { outcome: "success" }),
    });
    return getTextContent(result) ?? "";
  };
  const offered = /Matching command: (\S+)/.exec(await poll(shortId))?.[1];
  if (retry) {
    await poll(offered ?? "");
  }
  const { lastToolError } = observe({
    toolName: "exec",
    arguments: { command: "true" },
    executionStarted: true,
    outcome: "success",
  });
  const payloads = buildPayloads({
    isCronTrigger: true,
    assistantTexts: ["NO_REPLY"],
    lastToolError,
  });
  expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(!retry);
});

describe("with a parent session", () => {
  const parent = "agent:main:short-id-parent";
  const child = "agent:main:subagent:short-id-child";
  const own = { scopeKey: child, agentId: "main" };
  const parents = { scopeKey: parent, agentId: "main" };
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;

  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "process-short-id" });
    setRuntimeConfigSnapshot({});
    openOpenClawStateDatabase();
    for (const [sessionKey, parentSessionKey] of [
      [parent, undefined],
      [child, parent],
    ] as const) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: 1, parentSessionKey },
      );
    }
  });
  afterAll(async () => {
    await state.cleanup();
  });

  const pollAsChild = (sessionId: string, includeAncestors = true) =>
    createProcessTool({
      scopeKey: child,
      sessionKey: child,
      agentId: "main",
      includeAncestors,
    }).execute("poll", { action: "poll", sessionId });
  const failingReads = () =>
    vi
      .spyOn(sessionReads, "withSessionEntryReadOnlyInWorker")
      .mockRejectedValue(new Error("chain read failed"));

  test("names an own command without reading the parent chain", async () => {
    const { id, shortId } = start(own);
    using reads = failingReads();
    expect(getTextContent(await pollAsChild(shortId))).toContain(`Matching command: ${id} `);
    expect(reads).not.toHaveBeenCalled();
  });

  test("names own and parent commands and reads each session in the chain once", async () => {
    const { id, shortId } = start(own);
    const other = start({ ...parents, id: `${shortId}:${OLD_BOOT}` });
    using reads = vi.spyOn(sessionReads, "withSessionEntryReadOnlyInWorker");
    const text = getTextContent(await pollAsChild(shortId));
    expect(text).toContain(id);
    expect(text).toContain(other.id);
    expect(reads.mock.calls.map(([target]) => target.sessionKey)).toEqual([child, parent]);
  });

  test("hides a parent's command from a caller without parent access", async () => {
    const { shortId } = start(parents);
    expectSameAsUnknown(
      await pollAsChild(shortId, false),
      shortId,
      await pollAsChild(UNKNOWN, false),
    );
  });

  test("names only own commands when the parent chain cannot be read", async () => {
    const { id, shortId } = start(own);
    const other = start({ ...parents, id: `${shortId}:${OLD_BOOT}` });
    const parentOnly = start(parents);
    using reads = failingReads();
    const text = getTextContent(await pollAsChild(shortId));
    expect(text).toContain(`Matching command: ${id} `);
    expect(text).not.toContain(other.id);
    expect(reads).toHaveBeenCalledOnce();
    expectSameAsUnknown(
      await pollAsChild(parentOnly.shortId),
      parentOnly.shortId,
      await pollAsChild(UNKNOWN),
    );
  });
});
