import { afterEach, expect, test } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { createProcessSessionId } from "./bash-process-id.js";
import {
  addSession,
  appendOutput,
  getSession,
  markExited,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";

const OLD_BOOT = "000000000000";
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

const call = (action: string, sessionId: string, extra: Record<string, unknown> = {}) =>
  createProcessTool(scope).execute(action, { action, sessionId, ...extra });

async function expectMissing(action: string, sessionId: string, hiddenId?: string) {
  const result = await call(action, sessionId);
  expect(result.details).toMatchObject({ status: "failed" });
  expect(getTextContent(result)).toContain(`Process ${sessionId} is no longer tracked`);
  if (hiddenId) {
    expect(JSON.stringify(result)).not.toContain(hiddenId);
  }
  return result;
}

test.each(["poll", "log"])("%s accepts a short ID and returns the full one", async (action) => {
  const { session, id, shortId } = start();

  const running = await call(action, shortId);
  expect(running.details).toMatchObject({ status: "running", sessionId: id });
  expect(getTextContent(running)).toContain("command output");
  expect(JSON.stringify(running.content)).toContain(`${shortId} matched ${id} (npm test)`);

  appendOutput(session, "stdout", "last line\n");
  markExited(session, 0, null, "completed");
  const finished = await call(action, shortId);
  expect(finished.details).toMatchObject({ status: "completed", sessionId: id, exitCode: 0 });
  expect(getTextContent(finished)).toContain("last line");
  acknowledgeInternalToolResult(finished);

  const full = await call(action, id);
  expect(full.details).toMatchObject({ status: "completed", sessionId: id });
  expect(JSON.stringify(full.content)).not.toContain("matched");
});

test.each(["kill", "clear", "write", "send-keys", "submit", "paste"])(
  "%s needs the full ID",
  async (action) => {
    const { session, id, shortId } = start();
    await expectMissing(action, shortId, id);
    expect(getSession(id)).toBe(session);
    expect(session.cancellationRequested).not.toBe(true);
  },
);

test("refuses a short ID shared with a service that survived a restart", async () => {
  const { id, shortId } = start();
  const survivor = start({ id: `${shortId}:${OLD_BOOT}` });

  await expectMissing("poll", shortId, id);
  expect((await call("poll", survivor.id)).details).toMatchObject({ sessionId: survivor.id });
});

test("refuses a short ID that only matches a command from another boot", async () => {
  const { id } = start({ id: `calm-dune:${OLD_BOOT}` });
  await expectMissing("poll", "calm-dune", id);
});

test("does not match a different boot suffix or part of a name", async () => {
  const { id, shortId } = start();
  const otherBoot = await call("poll", `${shortId}:${OLD_BOOT}`);
  expect(otherBoot.details).toMatchObject({ status: "failed" });
  expect(getTextContent(otherBoot)).toContain("was started before the Gateway restarted");
  await expectMissing("poll", shortId.slice(0, -1), id);
});

test("answers the same for an out-of-scope short ID and an unknown one", async () => {
  const { id, shortId } = start({ scopeKey: "someone-else" });
  const hidden = await expectMissing("poll", shortId, id);
  const unknown = await expectMissing("poll", "no-such-command");
  expect(JSON.stringify(hidden).replaceAll(shortId, "ID")).toBe(
    JSON.stringify(unknown).replaceAll("no-such-command", "ID"),
  );
});

test("an out-of-scope command does not make a caller's short ID ambiguous", async () => {
  const { id, shortId } = start();
  start({ id: `${shortId}:${OLD_BOOT}`, scopeKey: "someone-else" });
  expect((await call("poll", shortId)).details).toMatchObject({ sessionId: id });
});

test("a short-ID poll does not fail a quiet scheduled run", async () => {
  const { shortId } = start();
  const args = { action: "poll", sessionId: shortId };
  const result = await call("poll", shortId);
  const observe = createToolTerminalObserver("run");
  const failed = (result.details as { status: string }).status === "failed";
  observe({
    toolName: "process",
    arguments: args,
    executionStarted: true,
    ...(failed
      ? { outcome: "failure", failure: { error: getTextContent(result) } }
      : { outcome: "success" }),
  });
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
  expect(payloads).toEqual([]);
  expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
});
