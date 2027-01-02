import { afterEach, expect, it, vi } from "vitest";
import { createTestReplyOperation } from "../../../auto-reply/reply/reply-run-registry.test-helpers.js";
import { writeSessionEntry } from "../../../config/sessions/session-accessor.sqlite-entry-store.js";
import { applySessionEntryOperation } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { testing as controllerTesting } from "../../../sessions/session-controller.test-support.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { createShellCallAdmission } from "./attempt-shell-call.js";

const mailbox = vi.hoisted(() => ({ sources: [] as unknown[] }));

vi.mock("../../../sessions/session-controller.identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-controller.identity.js")>()),
  isCurrentSessionControllerOperation: () => true,
  getSessionControllerEntryForOperation: (operation: unknown) => ({
    mailbox: { claim: { operation, inputs: [], sources: mailbox.sources } },
  }),
}));

afterEach(() => controllerTesting.resetSessionControllerForTest());

const route = { originatingChannel: "telegram", originatingTo: "123" };
const requesterOrigin = { chatType: "direct", conversationId: "123", senderName: "Anna" };
const sourcePolicy = {
  settings: {},
  sender: { senderName: "Anna", chatType: "direct" as const, conversationId: "123" },
};
const userTurn = { ...route, originatingReplyToId: "10", run: { requesterOrigin } };
const restartTurn = (
  execution: { deliver?: false; restartRequester?: { replyToId?: string } } | undefined,
  sourceTool = "restart",
) => ({
  ...route,
  run: {
    internalEventExecution: execution && { ...execution, requesterOrigin },
    inputProvenance: { kind: "internal_system", sourceTool },
  },
});

async function captureNotice(sources: unknown[]) {
  mailbox.sources = sources;
  const runId = "shell-notice-run";
  const db = openOpenClawAgentDatabase({ agentId: "main" });
  const target = {
    agentId: "main",
    sessionId: "shell-notice-session",
    sessionKey: "agent:main:main",
    storePath: db.path,
    expectedWriterRunId: runId,
    expectedLifecycleRevision: "rev",
  };
  writeSessionEntry(db, target.sessionKey, {
    sessionId: target.sessionId,
    lifecycleRevision: target.expectedLifecycleRevision,
    activeWriterRunId: runId,
    updatedAt: 1,
  });
  const admit = createShellCallAdmission({
    admittedRunContext: createTestAdmittedRunContext(runId),
    replyOperation: createTestReplyOperation({ sessionId: target.sessionId }),
    runId,
    sessionKey: target.sessionKey,
    sessionTarget: target,
  })!;
  await admit("call");
  await admit("second call");
  const row = await applySessionEntryOperation(
    target,
    { kind: "shell-call", runId },
    { preserveActivity: true, skipMaintenance: true },
  );
  return row?.pendingShellCalls?.notice;
}

it.each([
  {
    name: "a channel request",
    sources: [userTurn],
    notice: { channel: "telegram", to: "123", replyToId: "10", sourcePolicy },
  },
  {
    name: "a direct message answered in its own channel",
    sources: [
      {
        ...userTurn,
        originatingChannel: "slack",
        originatingTo: "user:U1",
        originatingDeliveryTo: "channel:D1",
      },
    ],
    notice: { channel: "slack", to: "channel:D1", replyToId: "10", sourcePolicy },
  },
  {
    name: "a delivering restart continuation on the requester's saved route",
    sources: [restartTurn({ restartRequester: { replyToId: "10" } })],
    notice: { channel: "telegram", to: "123", replyToId: "10", sourcePolicy },
  },
  { name: "a restart continuation on the session's latest route", sources: [restartTurn({})] },
  {
    name: "a silent restart continuation",
    sources: [restartTurn({ deliver: false, restartRequester: {} })],
  },
  { name: "restart provenance without a host event", sources: [restartTurn(undefined)] },
  {
    name: "a restart continuation collected with input",
    sources: [restartTurn({ restartRequester: {} }), userTurn],
  },
  ...["exec", "cron", "heartbeat", "tool_handoff"].map((sourceTool) => ({
    name: `the ${sourceTool} event`,
    sources: [restartTurn({ restartRequester: {} }, sourceTool)],
  })),
])("saves the reply route and limits only for its own requester: $name", ({ sources, notice }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const saved = await captureNotice(sources);
    expect(saved && { ...saved, operatorSource: undefined }).toEqual(
      notice && { ...notice, operatorSource: undefined },
    );
  }),
);
