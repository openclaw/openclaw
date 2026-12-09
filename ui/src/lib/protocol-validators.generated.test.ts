import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { AgentRuntimeRestrictionErrorDetailsSchema } from "../../../packages/gateway-protocol/src/agent-runtime-restriction-error-details.js";
import { isSessionParticipantIdentity } from "../../../packages/gateway-protocol/src/compiled/sender-identity.js";
import {
  SessionApprovalEventSchema,
  SessionApprovalReplaySchema,
} from "../../../packages/gateway-protocol/src/schema/approvals.js";
import { BoardSnapshotSchema } from "../../../packages/gateway-protocol/src/schema/board.js";
import {
  AgentActivityItemSchema,
  ChatHistoryParamsSchema,
  ChatPendingInputsPageSchema,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { ProgressCardSchema } from "../../../packages/gateway-protocol/src/schema/progress-card.js";
import { SessionParticipantIdentitySchema } from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import { SessionsCreateParamsSchema } from "../../../packages/gateway-protocol/src/schema/sessions-create.js";
import {
  SessionsGoalClearParamsSchema,
  SessionsGoalUpdateParamsSchema,
} from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import {
  MessageReactionSummarySchema,
  SessionReactionEventSchema,
} from "../../../packages/gateway-protocol/src/schema/sessions-reactions.js";
import {
  SessionPermissionModeSchema,
  SessionRowSchema,
  SessionToolOverridesSchema,
} from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  SessionNarrationEventSchema,
  SessionObserverDigestSchema,
  SessionsFilesGetResultSchema,
} from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { TalkVoiceChangeEventSchema } from "../../../packages/gateway-protocol/src/schema/talk-voice.js";
import { readTranscriptSenderIdentity as readSourceSenderIdentity } from "../../../src/chat/sender-identity.js";
import { readTranscriptDisplayPosition } from "../../../src/chat/transcript-display-position.js";
import { CHAT_TRANSCRIPT_METADATA_KEYS } from "../pages/chat/chat-transcript-metadata.ts";
import { readTranscriptSenderIdentity as readBrowserSenderIdentity } from "./chat/sender-identity.ts";
import * as activityChecks from "./protocol-validators.generated/activity.js";
import * as approvalChecks from "./protocol-validators.generated/approvals.js";
import * as boardChecks from "./protocol-validators.generated/board.js";
import * as historyStateChecks from "./protocol-validators.generated/history-state.js";
import * as sessionFileChecks from "./protocol-validators.generated/session-files.js";
import * as sessionInputChecks from "./protocol-validators.generated/session-input.js";
import * as talkVoiceChecks from "./protocol-validators.generated/talk-voice.js";
import * as transcriptChecks from "./protocol-validators.generated/transcript.js";

const checks = {
  ...activityChecks,
  ...approvalChecks,
  ...boardChecks,
  ...sessionInputChecks,
  ...talkVoiceChecks,
  ...sessionFileChecks,
  ...transcriptChecks,
  ...historyStateChecks,
  isSessionParticipantIdentity,
};

it.each([
  { type: "profile", id: "profile-1" },
  { type: "agent", id: "agent-1" },
  { type: "legacy", actorType: "user", source: null, id: "" },
  { type: "remote", pluginId: "slack", domain: "workspace", idKind: "user", id: "user-1" },
  { type: "observation", pluginId: null, accountId: null, senderKind: "bot", id: "actor-1" },
  { type: "profile", id: "profile-1", displayName: "Extra field" },
  { type: "profile", id: " " },
  { type: "profile", id: "a".repeat(513) },
  null,
])("keeps source and browser transcript attribution in parity for %j", (value) => {
  expect(readSourceSenderIdentity(value)).toEqual(readBrowserSenderIdentity(value));
});
const activity = { itemId: "tool-1", phase: "start", kind: "tool", title: "Read file" };
const approval = {
  id: "approval:1",
  urlPath: "/approve/approval%3A1",
  createdAtMs: 1,
  expiresAtMs: 2,
  status: "pending",
  presentation: {
    kind: "exec",
    commandText: "git status",
    commandPreview: "git status",
    warningText: null,
    host: "gateway",
    nodeId: null,
    agentId: "main",
    allowedDecisions: ["allow-once", "deny"],
  },
};
const goalIdentity = { sessionKey: "s", goalId: "g", operationId: "o", issuedAtMs: 1 };
const reaction = {
  sessionKey: "s",
  agentId: "main",
  sessionId: "session-1",
  messageId: "message-1",
  emoji: "👍",
  action: "added",
  actor: { type: "human", id: "user-1" },
  reactions: [],
};
const voice = { changeId: "c", voiceSessionId: "v", sessionKey: "s", voice: "a" };
const restriction = {
  code: "AGENT_RUNTIME_RESTRICTED",
  runtimeId: "native",
  runtimeLabel: "Native",
  reason: "permission-mode",
};
const observer = { sessionKey: "s", revision: 1, updatedAt: 0, health: "on-track" };
const progress = { sessionKey: "s", revision: 1, updatedAt: 0 };
const replay = { sessionKey: "s", updatedAtMs: 1, truncated: false };
const createFields = SessionsCreateParamsSchema.properties;

type Fixture = { name: keyof typeof checks; schema: TSchema; valid: unknown; invalid: unknown };
const board = {
  sessionKey: "agent:main:dashboard",
  revision: 1,
  tabs: [{ tabId: "overview", title: "Overview", position: 0, chatDock: "right" }],
  widgets: [
    {
      name: "chart",
      tabId: "overview",
      contentKind: "html",
      sizeW: 12,
      sizeH: 8,
      position: 0,
      grantState: "none",
      revision: 1,
    },
  ],
};
const actionsQuery = {
  name: "main-ci",
  bindingId: "github.actions.runs",
  params: {
    repository: "owner/repo",
    workflow: null,
    branch: "🐚".repeat(255),
    status: "🐚".repeat(32),
    created: null,
    perPage: 30,
    excludePullRequests: true,
  },
  fields: ["id", "conclusion"],
};
const boardWithQuery = (query: unknown) => ({
  ...board,
  widgets: [{ ...board.widgets[0], declared: { queries: [query] } }],
});
const boardWithWidget = (fields: object) => ({
  ...board,
  widgets: [{ ...board.widgets[0], ...fields }],
});
const queryBoard = boardWithQuery(actionsQuery);
const queryParamsWithoutWorkflow = Object.fromEntries(
  Object.entries(actionsQuery.params).filter(([key]) => key !== "workflow"),
);
const recovery = {
  action: "use-native-permissions",
  sessionId: "session-1",
  expectedPermissionMode: "guarded",
  expectedSandboxMode: "off",
  expectedNativeRuntimeConsent: null,
};
const duplicateDecisions = {
  ...approval,
  presentation: {
    ...approval.presentation,
    allowedDecisions: ["allow-once", "allow-once", "deny"],
  },
};
const historySchema = Type.Object(
  {
    stateRevision: Type.Required(ChatHistoryParamsSchema).properties.knownState,
    pendingInputs: Type.Optional(ChatPendingInputsPageSchema),
    sessionInfo: Type.Optional(SessionRowSchema),
  },
  { additionalProperties: false },
);
const history = {
  stateRevision: { pendingInputs: "inputs-1", sessionInfo: "session-1" },
  pendingInputs: { items: [], total: 0 },
  sessionInfo: { key: "s", kind: "direct", sessionId: "session-1", hasMessages: false },
};
const fileReadMetadataSchema = Type.Pick(SessionsFilesGetResultSchema, ["root", "source"]);
const invalidOwner = { key: "s", kind: "direct", owner: { actor: { type: "unknown" } } };

describe("standalone browser protocol validation", () => {
  it("keeps bounded display positions and strips unrelated persisted fields", () => {
    const expected = {
      source: "🦞".repeat(128),
      rawSeq: 3,
      activity: { afterRawSeq: 2, scopeId: "🦞".repeat(1024), startOrder: 0 },
    };
    expect(
      readTranscriptDisplayPosition({
        ...expected,
        unknown: true,
        activity: { ...expected.activity, unknown: true },
      }),
    ).toEqual(expected);
    for (const invalid of [
      { source: "🦞".repeat(129), rawSeq: 0 },
      { source: "s", rawSeq: Number.MAX_SAFE_INTEGER + 1 },
      { source: "s", rawSeq: 0, activity: { afterRawSeq: 0, scopeId: "a", startOrder: 0 } },
      { source: "s", rawSeq: 1, activity: { afterRawSeq: null, scopeId: "", startOrder: 0 } },
    ]) {
      expect(readTranscriptDisplayPosition(invalid)).toBeUndefined();
    }
  });

  it.each`
    name                                       | schema                                                        | valid                                                                                       | invalid
    ${"isBoardSnapshot"}                       | ${BoardSnapshotSchema}                                        | ${board}                                                                                    | ${{ ...board, tabs: [], widgets: [{}] }}
    ${"isBoardSnapshot"}                       | ${BoardSnapshotSchema}                                        | ${queryBoard}                                                                               | ${boardWithQuery({ ...actionsQuery, params: queryParamsWithoutWorkflow })}
    ${"isBoardSnapshot"}                       | ${BoardSnapshotSchema}                                        | ${queryBoard}                                                                               | ${boardWithQuery({ ...actionsQuery, params: { ...actionsQuery.params, perPage: 31 } })}
    ${"isBoardSnapshot"}                       | ${BoardSnapshotSchema}                                        | ${queryBoard}                                                                               | ${boardWithQuery({ ...actionsQuery, fields: ["head_sha"] })}
    ${"isBoardSnapshot"}                       | ${BoardSnapshotSchema}                                        | ${queryBoard}                                                                               | ${boardWithQuery({ ...actionsQuery, params: { ...actionsQuery.params, actor: "other" } })}
    ${"isSessionParticipantIdentity"}          | ${SessionParticipantIdentitySchema}                           | ${{ type: "remote", pluginId: "slack", domain: "workspace", idKind: "user", id: "user-1" }} | ${{ type: "profile", id: "profile-1", displayName: "Extra field" }}
    ${"isSessionReactionEvent"}                | ${SessionReactionEventSchema}                                 | ${reaction}                                                                                 | ${{ ...reaction, reactions: [{ emoji: "👍", count: 0, identities: [] }] }}
    ${"isMessageReactionSummary"}              | ${MessageReactionSummarySchema}                               | ${{ emoji: "👍", count: 1, identities: [{ id: "peer" }] }}                                  | ${{ emoji: "👍", count: 0, identities: [] }}
    ${"isTalkVoiceChangeEvent"}                | ${TalkVoiceChangeEventSchema}                                 | ${{ ...voice, phase: "requested" }}                                                         | ${{ ...voice, phase: "ready" }}
    ${"isAgentActivityItem"}                   | ${AgentActivityItemSchema}                                    | ${activity}                                                                                 | ${{ ...activity, startedAt: Infinity }}
    ${"isAgentRuntimeRestrictionErrorDetails"} | ${AgentRuntimeRestrictionErrorDetailsSchema}                  | ${{ ...restriction, recovery }}                                                             | ${{ ...restriction, recovery: { action: "use-native-permissions", sessionId: "session-1" } }}
    ${"isSessionObserverDigest"}               | ${SessionObserverDigestSchema}                                | ${{ ...observer, headline: "😀".repeat(120) }}                                              | ${{ ...observer, headline: "😀".repeat(121) }}
    ${"isSessionNarrationEvent"}               | ${SessionNarrationEventSchema}                                | ${{ sessionKey: "s", runId: "r", text: "" }}                                                | ${{ sessionKey: "s", runId: "r", text: "", extra: true }}
    ${"isSessionApprovalEvent"}                | ${SessionApprovalEventSchema}                                 | ${{ sessionKey: "s", updatedAtMs: 1, phase: "pending", approval }}                          | ${{ sessionKey: "s", updatedAtMs: 1, phase: "terminal", approval }}
    ${"isSessionApprovalReplay"}               | ${SessionApprovalReplaySchema}                                | ${{ ...replay, approvals: [approval] }}                                                     | ${{ ...replay, approvals: [duplicateDecisions] }}
    ${"isSessionsGoalUpdateParams"}            | ${SessionsGoalUpdateParamsSchema}                             | ${{ ...goalIdentity, action: "edit", objective: "Ship" }}                                   | ${{ ...goalIdentity, action: "pause", objective: "Ship" }}
    ${"isSessionsGoalClearParams"}             | ${SessionsGoalClearParamsSchema}                              | ${goalIdentity}                                                                             | ${{ ...goalIdentity, issuedAtMs: -1 }}
    ${"isSessionWorktreeSource"}               | ${createFields.worktreeSource}                                | ${"empty"}                                                                                  | ${"repository"}
    ${"isSessionDeviceFolder"}                 | ${createFields.deviceFolder}                                  | ${{ deviceId: "device-1", path: "/work" }}                                                  | ${{ deviceId: "device-1", path: "" }}
    ${"isSessionRepository"}                   | ${createFields.repository}                                    | ${{ url: "https://example.test/repo.git" }}                                                 | ${{ url: "https://example.test/repo.git", unexpected: 1 }}
    ${"isSessionFastMode"}                     | ${createFields.fastMode}                                      | ${"ultrafast"}                                                                              | ${"fast"}
    ${"isSessionCyberAccessProgram"}           | ${createFields.cyberAccessProgram}                            | ${"daybreak_blue"}                                                                          | ${"unknown"}
    ${"isSessionTitleSource"}                  | ${createFields.titleSource}                                   | ${"😀".repeat(1000)}                                                                        | ${"😀".repeat(1001)}
    ${"isSessionPermissionMode"}               | ${SessionPermissionModeSchema}                                | ${"guarded"}                                                                                | ${"unrestricted"}
    ${"isSessionToolOverrides"}                | ${SessionToolOverridesSchema}                                 | ${{ mcpToolsDeny: { server: ["tool"] } }}                                                   | ${{ mcpToolsDeny: { server: [123] } }}
    ${"isSessionFileReadMetadata"}             | ${fileReadMetadataSchema}                                     | ${{ source: { workspaceId: "repository", root: null, fileRoot: null } }}                    | ${{ source: { workspaceId: "repository", root: null, fileRoot: 42 } }}
    ${"isChatHistoryState"}                    | ${historySchema}                                              | ${history}                                                                                  | ${{ stateRevision: { sessionInfo: "session-1" }, sessionInfo: invalidOwner }}
    ${"isChatTranscriptMetadata"}              | ${Type.Pick(SessionRowSchema, CHAT_TRANSCRIPT_METADATA_KEYS)} | ${{ key: "s", kind: "direct", contextTokens: 32768, owner: { actor: { type: "human" } } }}  | ${invalidOwner}
    ${"isProgressCard"}                        | ${ProgressCardSchema}                                         | ${{ ...progress, steps: [{ step: "Ship", status: "pending" }] }}                            | ${{ ...progress, steps: [{ step: "Ship", status: "unknown" }] }}
  `(
    "preserves canonical $name acceptance and rejection",
    ({ name, schema, valid, invalid }: Fixture) => {
      const check = checks[name];
      expect(Value.Check(schema, valid)).toBe(true);
      expect(check(valid)).toBe(true);
      expect(Value.Check(schema, invalid)).toBe(false);
      expect(check(invalid)).toBe(false);
      for (const value of [undefined, null, [], {}, 0, false, "", { ...activity, extra: true }]) {
        expect(check(value)).toBe(Value.Check(schema, value));
      }
    },
  );

  it.each([
    {
      name: "root revision zero without accepting widget revision zero",
      accepted: { ...board, revision: 0 },
      rejected: boardWithWidget({ revision: 0 }),
    },
    {
      name: "read-only registered content metadata",
      accepted: boardWithWidget({
        contentOwner: "registered",
        registeredContentKind: "legacy-chart",
      }),
      rejected: boardWithWidget({
        contentOwner: "registered",
        registeredContentKind: "Legacy-chart",
      }),
    },
    ...["tab", "widget"].map((owner) => ({
      name: owner + " tab identifiers",
      accepted: {
        ...boardWithWidget({ tabId: "a".repeat(40) }),
        tabs: [{ ...board.tabs[0], tabId: "a".repeat(40) }],
      },
      rejected:
        owner === "tab"
          ? { ...board, tabs: [{ ...board.tabs[0], tabId: "a".repeat(41) }] }
          : boardWithWidget({ tabId: "INVALID" }),
    })),
    ...["widget", "query"].map((owner) => ({
      name: owner + " bounded names",
      accepted: boardWithWidget({
        name: "a".repeat(64),
        declared: { queries: [{ ...actionsQuery, name: "a".repeat(64) }] },
      }),
      rejected:
        owner === "widget"
          ? boardWithWidget({ name: "a".repeat(65) })
          : boardWithQuery({ ...actionsQuery, name: "INVALID" }),
    })),
    ...["tab", "title", "kindLabel"].map((owner) => ({
      name: owner + " independent Unicode label bounds",
      accepted: {
        ...boardWithWidget({ title: "short", kindLabel: "🦊".repeat(80) }),
        tabs: [{ ...board.tabs[0], title: "🦊".repeat(80) }],
      },
      rejected:
        owner === "tab"
          ? { ...board, tabs: [{ ...board.tabs[0], title: "🦊".repeat(81) }] }
          : boardWithWidget({ [owner]: "🦊".repeat(81) }),
    })),
    ...["workflow", "branch", "status", "created"].map((field) => {
      const limit = field === "workflow" || field === "branch" ? 255 : 32;
      return {
        name: field + " independent query bounds",
        accepted: boardWithQuery({
          ...actionsQuery,
          params: {
            ...actionsQuery.params,
            workflow: "w".repeat(255),
            branch: null,
            status: null,
            created: "c".repeat(32),
            [field]: "🦊".repeat(limit),
          },
        }),
        rejected: boardWithQuery({
          ...actionsQuery,
          params: { ...actionsQuery.params, [field]: "🦊".repeat(limit + 1) },
        }),
      };
    }),
  ])("preserves Board $name", ({ accepted, rejected }) => {
    expect(Value.Check(BoardSnapshotSchema, accepted)).toBe(true);
    expect(checks.isBoardSnapshot(accepted)).toBe(true);
    expect(Value.Check(BoardSnapshotSchema, rejected)).toBe(false);
    expect(checks.isBoardSnapshot(rejected)).toBe(false);
  });

  it("retains bounded delegation receipts while cleaning unknown nested fields", () => {
    const value = {
      ...activity,
      delegation: [
        {
          runId: "child",
          childSessionKey: "agent:main:subagent:child",
          status: "done",
          runtimeMs: 42,
          secret: "discard",
        },
      ],
    };
    const canonical = structuredClone(value);
    checks.cleanAgentActivityItem(value);
    expect(value).toEqual(Value.Clean(AgentActivityItemSchema, canonical));
    expect(checks.isAgentActivityItem(value)).toBe(true);
    expect(
      checks.isAgentActivityItem({
        ...value,
        delegation: [{ ...value.delegation[0], runtimeMs: -1 }],
      }),
    ).toBe(false);
  });

  it("cleans activity's unknown own keys while retaining its scalar values", () => {
    const value = { ...activity, extra: { nested: true }, startedAt: Number.NaN };
    Object.defineProperty(value, "hidden", { value: true, configurable: true });
    const canonical = { ...value };
    Object.defineProperty(canonical, "hidden", { value: true, configurable: true });
    expect(checks.cleanAgentActivityItem(value)).toBe(value);
    expect(value).toEqual(Value.Clean(AgentActivityItemSchema, canonical));
    expect(Object.getOwnPropertyNames(value)).toEqual(Object.getOwnPropertyNames(canonical));
    expect(checks.isAgentActivityItem(value)).toBe(false);
    expect(checks.cleanAgentActivityItem(null)).toBeNull();
  });
});
