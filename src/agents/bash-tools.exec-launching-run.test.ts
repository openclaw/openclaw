import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { chatRef } from "../sessions/chat-ref.js";
import { withSessionControllerOwner } from "../sessions/session-controller.context.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { wakeForOwed } from "../sessions/wake.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  getFinishedSession,
  getSession,
  listRunningSessions,
  waitForExecScope,
} from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { fullGatewayExec, runningSession } from "./bash-tools.lifecycle.test-support.js";
import {
  createCatalogCodeModeHarness,
  pluginToolWithExecute,
  resetCodeModeTestState,
} from "./code-mode.test-support.js";
import { createAttemptResults, launchingRun, startingRun } from "./exec-result-offers.js";
import { followMcpTask } from "./mcp-task-background.js";

// mock-isolation: the wake is recorded; launch, exit, notifier and session controller are real.
vi.mock("../sessions/wake.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/wake.js")>()),
  wakeForOwed: vi.fn(() => ({ withdraw: () => true, settled: Promise.resolve(true) })),
}));

const CHAT = "agent:main:main";
const OTHER = "agent:main:other";
const SHARED_RUN_ID = "shared-run-id";
let state: OpenClawTestState;
let storePath: string;
const open: ReplyOperation[] = [];

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only", prefix: "exec-launching-run-" });
  storePath = path.join(state.sessionsDir(), "sessions.json");
  setRuntimeConfigSnapshot({
    agents: { defaults: { workspace: state.root } },
    session: { store: storePath },
  });
  for (const sessionKey of [CHAT, OTHER]) {
    await replaceSessionEntry(
      { storePath, agentId: "main", sessionKey },
      { sessionId: `${sessionKey}-id`, updatedAt: Date.now() },
    );
  }
  vi.mocked(wakeForOwed).mockClear();
});
afterEach(async () => {
  open.splice(0).forEach((operation) => operation.complete());
  resetProcessRegistryForTests();
  await state.cleanup();
});

function startOperation(sessionKey = CHAT, isEmbedded = true) {
  const operation = createReplyOperation({
    sessionKey,
    sessionId: `${sessionKey}-id`,
    resetTriggered: false,
  });
  open.push(operation);
  if (isEmbedded) {
    createAttemptResults(operation, () => []);
  }
  return operation;
}

const readerOf = (operation: ReplyOperation) =>
  startingRun(chatRef({ agentId: "main", storePath, sessionKey: CHAT }), {
    startedBy: new WeakRef(operation),
  } as Parameters<typeof startingRun>[1]);

async function launch(operation: ReplyOperation | undefined, resultsTo = CHAT) {
  const exec = createExecTool({
    ...fullGatewayExec,
    allowBackground: true,
    notifyOnExit: true,
    agentId: "main",
    sessionKey: resultsTo,
    scopeKey: resultsTo,
    runId: SHARED_RUN_ID,
  });
  const go = path.join(state.root, "go");
  const command = `until [ -e '${go}' ]; do sleep 0.02; done; exit 7`;
  const execute = () => exec.execute("call", { command, background: true });
  const started = await (operation ? withSessionControllerOwner(operation, execute) : execute());
  const { sessionId } = runningSession(started.details);
  return {
    sessionId,
    async exit() {
      await fs.writeFile(go, "");
      await waitForExecScope(resultsTo);
      await vi.waitFor(() => expect(wakeForOwed).toHaveBeenCalledOnce());
      return vi.mocked(wakeForOwed).mock.calls[0]![0].startedBy;
    },
  };
}

it
  .skipIf(process.platform === "win32")
  .each<
    [
      string,
      () => Promise<{ exit: () => Promise<unknown>; expected?: ReturnType<typeof readerOf> }>,
    ]
  >([
    [
      "to the operation that launched it",
      async () => {
        const operation = startOperation();
        const expected = readerOf(operation);
        expect(expected).toBeDefined();
        return { ...(await launch(operation)), expected };
      },
    ],
    [
      "to no operation once that one ended",
      async () => {
        const operation = startOperation();
        const command = await launch(operation);
        operation.complete();
        return command;
      },
    ],
    [
      "to no operation once another one with its run ID took over",
      async () => {
        const operation = startOperation();
        const command = await launch(operation);
        operation.complete();
        startOperation();
        return command;
      },
    ],
    [
      "to no operation when none launched it, although one is running",
      async () => {
        startOperation();
        return await launch(undefined);
      },
    ],
    [
      "to no operation when its results go to another chat",
      async () => {
        startOperation(OTHER);
        return await launch(startOperation(), OTHER);
      },
    ],
    [
      "to no operation without an embedded attempt",
      async () => await launch(startOperation(CHAT, false)),
    ],
  ])("gives a finished command %s", async (_name, play) => {
  const { exit, expected } = await play();
  expect(await exit()).toBe(expected);
});

it.skipIf(process.platform === "win32")("keeps the operation out of saved data", async () => {
  const operation = startOperation();
  const command = await launch(operation);
  const session = getSession(command.sessionId)!;
  expect(session.startedBy?.deref()).toBe(operation);
  await command.exit();
  expect(JSON.stringify(getFinishedSession(command.sessionId)?.startedBy)).toBe("{}");
  const to = chatRef({ agentId: "main", storePath, sessionKey: CHAT });
  expect(startingRun(to, { ...session, startedBy: undefined })).toBeUndefined();
  expect(launchingRun()).toBeUndefined();
});

it("binds no operation to an MCP job, whose result always gets its own turn", async () => {
  await withSessionControllerOwner(startOperation(), () =>
    followMcpTask(
      { agentId: "main", sessionKey: CHAT, scopeKey: CHAT, runId: SHARED_RUN_ID, backgroundMs: 1 },
      { cancel: async () => undefined, settle: () => new Promise(() => {}) },
      {
        serverName: "research",
        toolName: "report",
        label: "report",
        waits: false,
        acquireLease: () => () => {},
      },
    ),
  );
  const [job] = listRunningSessions();
  expect(job).toMatchObject({ mcpTask: true, startedByRunId: SHARED_RUN_ID });
  expect(job!.startedBy).toBeUndefined();
});

it.each(["node", "quickjs"] as const)(
  "knows the operation in a tool that a code mode script calls (%s)",
  async (executor) => {
    const operation = startOperation();
    const bound: unknown[] = [];
    const tool = pluginToolWithExecute("fake_launch", "launches a command", async () => {
      bound.push(launchingRun()?.deref());
      return { content: [{ type: "text", text: "launched" }], details: {} };
    });
    const script = createCatalogCodeModeHarness([tool], { codeMode: { executor } });
    await withSessionControllerOwner(operation, () =>
      script.complete("return await fake_launch({});"),
    );
    await resetCodeModeTestState();
    expect(bound).toEqual([operation]);
  },
);
