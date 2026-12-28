import { afterEach, expect, it, vi } from "vitest";
import { createTestReplyOperation } from "../../../auto-reply/reply/reply-run-registry.test-helpers.js";
import { writeSessionEntry } from "../../../config/sessions/session-accessor.sqlite-entry-store.js";
import { applySessionEntryOperation } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { testing as controllerTesting } from "../../../sessions/session-controller.test-support.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "../../admitted-run-context.test-support.js";
import type { RequesterOrigin } from "../../requester-origin.js";
import { createShellCallAdmission } from "./attempt-shell-call.js";

const mailbox = vi.hoisted(() => ({ sources: [] as unknown[] }));
const admitted = vi.hoisted(() => ({ authority: undefined as unknown }));

vi.mock("../../admitted-run-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../admitted-run-context.js")>()),
  readRunOperatorAuthority: () => admitted.authority as AdmittedRunOperatorAuthority | undefined,
}));

vi.mock("../../../sessions/session-controller.identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-controller.identity.js")>()),
  isCurrentSessionControllerOperation: () => true,
  getSessionControllerEntryForOperation: (operation: unknown) => ({
    mailbox: { claim: { operation, sources: mailbox.sources } },
  }),
}));

afterEach(() => {
  admitted.authority = undefined;
  controllerTesting.resetSessionControllerForTest();
});

const route = { originatingChannel: "telegram", originatingTo: "123" };
const userTurn = { ...route, originatingReplyToId: "10", run: {} };
const restartTurn = (
  execution:
    | {
        deliver?: false;
        restartRequester?: { replyToId?: string };
        toolPolicyCeilingOrigin?: RequesterOrigin;
      }
    | undefined,
  sourceTool = "restart",
) => ({
  ...route,
  run: {
    internalEventExecution: execution,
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
    notice: { channel: "telegram", to: "123", replyToId: "10" },
  },
  {
    name: "a delivering restart continuation on the requester's saved route",
    sources: [restartTurn({ restartRequester: { replyToId: "10" } })],
    notice: { channel: "telegram", to: "123", replyToId: "10" },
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
])("saves the reply route only for its own requester: $name", ({ sources, notice }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const saved = await captureNotice(sources);
    expect(saved && { ...saved, operatorSource: undefined }).toEqual(
      notice && { ...notice, operatorSource: undefined },
    );
  }),
);

it.each([
  { name: "a direct turn", resumed: false },
  { name: "a direct turn already resumed in another chat", resumed: true },
  { name: "a group turn", resumed: false, group: true },
  { name: "a group turn already resumed in another chat", resumed: true, group: true },
])("saves what the requester's message said for a turn resumed after a crash: $name", (row) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const sender = { channelId: "telegram", accountId: "default", senderId: "2222" };
    admitted.authority = createTestOperatorAuthority({
      profileId: "owner",
      scopes: ["operator.admin"],
      channelOwner: sender,
    });
    const requesterOrigin: RequesterOrigin = {
      sessionKey: "agent:main:main",
      ...(row.group
        ? {
            chatType: row.resumed ? undefined : ("group" as const),
            groupId: "-100500",
            groupChannel: "Ops",
          }
        : { chatType: "direct" as const, conversationId: "2222" }),
      senderId: "2222",
      senderAliases: ["uuid:1"],
      senderName: "Requester",
    };
    const resumed = restartTurn({
      restartRequester: {},
      toolPolicyCeilingOrigin: requesterOrigin,
    });
    const saved = await captureNotice([
      row.resumed
        ? {
            ...resumed,
            run: {
              ...resumed.run,
              requesterOrigin: { sessionKey: "agent:main:main", chatType: "group", groupId: "ops" },
            },
          }
        : { ...userTurn, run: { requesterOrigin } },
    ]);
    expect(saved?.operatorSource).toEqual({
      kind: "channel-owner",
      sender,
      senderAliases: ["uuid:1"],
      ...(row.group ? { groupId: "-100500" } : { conversationId: "2222" }),
    });
  }),
);
