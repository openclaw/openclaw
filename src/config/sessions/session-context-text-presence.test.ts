import assert from "node:assert/strict";
import type { SessionTreeEntry } from "@openclaw/agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  projectRuntimeContextFragments,
} from "../../agents/internal-runtime-context.js";
import { withSessionState } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../../agents/test-helpers/agent-message-fixtures.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionEntryWithTranscript } from "./session-accessor.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import {
  readSessionContextTextPresence,
  type SessionContextTextPresence,
} from "./session-context-text-presence.js";
import type { ContextEntry } from "./session-model-context-window.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import type { SessionTranscriptMaintenanceFacts } from "./session-transcript-hydration.types.js";
import { readSessionTranscriptMaintenance } from "./session-transcript-maintenance-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { TranscriptTurnAdmission } from "./transcript-entry-anchor.js";
import { createTranscriptPayloadUpdater, prepareTranscriptPayload } from "./transcript-payload.js";
import { hasSessionTranscriptContextText } from "./transcript.js";

afterEach(() => memorySessionActorOwners.reset());

const timestamp = "2026-01-01T00:00:00.000Z";
const assistantText = 'Assistant root\nwith "exact" content';
const contextText = `[Example Bot (assistant)] ${assistantText}\n[message id: root channel: example]`;
const options: SessionContextTextPresence = {
  contextText,
  maxBytes: 1024 * 1024,
  maxEvents: 100,
};
const user = (id: string, parentId: string | null, content = "A reply"): SessionTreeEntry => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message: makeAgentUserMessage({ content }),
});
const root = {
  type: "message",
  id: "root",
  parentId: "question",
  timestamp,
  message: makeAgentAssistantMessage({ content: [{ type: "text", text: assistantText }] }),
} satisfies SessionTreeEntry;
const initial = [user("question", null), root];
const reset: SessionTreeEntry = {
  type: "reset",
  id: "reset",
  parentId: "root",
  timestamp,
  reason: "reset",
};
const cleared = [...initial, reset, user("unrelated", "reset")];
const projectedUser = (content: string, text: string): SessionTreeEntry => ({
  ...user("projected", "unrelated", content),
  message: Object.assign(makeAgentUserMessage({ content }), {
    __openclaw: { modelPromptProjection: { version: 1, text } },
  }),
});
const context: SessionTreeEntry = {
  type: "custom_message",
  id: "context",
  parentId: "unrelated",
  timestamp,
  customType: OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  display: false,
  content: contextText,
  details: {
    source: "openclaw-runtime-context",
    runtimeContextCarrier: true,
    fragments: [{ kind: "conversation-data", text: contextText }],
  },
};
const compact: SessionTreeEntry = {
  type: "compaction",
  id: "compact",
  parentId: "later",
  firstKeptEntryId: "later",
  summary: "Earlier conversation",
  tokensBefore: 100,
  timestamp,
};
const cases: Array<{
  name: string;
  events: SessionTreeEntry[];
  present: boolean;
  fenceEntryId?: string;
  paging?: boolean;
  matchText?: string;
  options?: Partial<SessionContextTextPresence>;
}> = [
  { name: "original assistant", events: [...initial, user("reply", "root")], present: true },
  {
    name: "commentary-only assistant",
    events: [
      user("question", null),
      { ...root, message: Object.assign({}, root.message, { phase: "commentary" }) },
      user("reply", "root"),
    ],
    present: true,
  },
  {
    name: "commentary in a mixed-phase assistant entry",
    events: [
      user("question", null),
      {
        ...root,
        message: {
          ...root.message,
          content: [
            { type: "text", text: assistantText, textSignature: '{"v":1,"phase":"commentary"}' },
            { type: "text", text: "NO_REPLY", textSignature: '{"v":1,"phase":"final_answer"}' },
          ],
        },
      },
    ],
    present: true,
  },
  {
    name: "assistant candidate continuation",
    events: [
      ...initial,
      {
        ...root,
        id: "newest",
        parentId: "root",
        message: makeAgentAssistantMessage({ content: [{ type: "text", text: "Newer answer" }] }),
      },
    ],
    matchText: "Rendered root",
    paging: true,
    present: false,
  },
  { name: "reset then unrelated input", events: cleared, present: false },
  {
    name: "admission before a later reset",
    events: [
      ...initial,
      user("fenced", "root"),
      { ...reset, parentId: "fenced" },
      user("unrelated", "reset"),
    ],
    fenceEntryId: "fenced",
    present: true,
  },
  {
    name: "reset-retained assistant",
    events: [...initial, { ...reset, firstKeptEntryId: "question" }, user("later", "reset")],
    present: true,
  },
  {
    name: "compacted-away assistant",
    events: [...initial, user("later", "root"), compact],
    present: false,
  },
  {
    name: "compaction-retained assistant",
    events: [...initial, user("later", "root"), { ...compact, firstKeptEntryId: "root" }],
    present: true,
  },
  {
    name: "recovered context carrier",
    events: [...cleared, context, user("reply", "context")],
    present: true,
  },
  {
    name: "native prompt projection",
    events: [
      ...cleared,
      projectedUser(
        "A reply",
        projectRuntimeContextFragments([{ kind: "conversation-data", text: contextText }]),
      ),
    ],
    present: true,
  },
  {
    name: "root envelope in user context",
    events: [...cleared, user("quoted", "unrelated", contextText)],
    present: true,
  },
  {
    name: "partial root envelope",
    events: [...cleared, user("quoted", "unrelated", assistantText)],
    present: false,
  },
  {
    name: "projection replaces canonical root quote",
    events: [...cleared, projectedUser(contextText, "Unrelated model-visible text")],
    present: false,
  },
  {
    name: "edited root",
    events: [...cleared, context],
    matchText: 'with "exact" content',
    options: {
      contextText: contextText.replace(assistantText, 'with "exact" content'),
    },
    present: false,
  },
  {
    name: "byte budget",
    events: initial,
    options: { maxBytes: 1 },
    present: false,
  },
  {
    name: "event budget",
    events: [...initial, user("reply", "root")],
    options: { maxEvents: 1 },
    present: false,
  },
];

async function expectCandidatePages(
  read: (request: SessionContextTextPresence) => Promise<SessionTranscriptMaintenanceFacts>,
  request: SessionContextTextPresence,
) {
  const first = await read(request);
  assert(first.contextTextCandidates && first.version);
  expect(first.contextTextCandidates.texts).toEqual(["Newer answer"]);
  const cursor = { ...first.contextTextCandidates.cursor, version: first.version };
  const second = await read({ ...request, cursor });
  expect(second.contextTextCandidates?.texts).toEqual([assistantText]);
  for (const continuation of [
    { ...request, cursor, maxBytes: cursor.readBytes },
    { ...request, cursor, maxEvents: cursor.readEvents },
    { ...request, cursor: { ...cursor, entryId: "missing" } },
    { ...request, cursor: { ...cursor, version: { ...cursor.version, generation: "changed" } } },
  ]) {
    const result = await read(continuation);
    expect(result.contextTextPresent).toBe(false);
    expect(result.contextTextCandidates).toBeUndefined();
  }
}

describe.each(["sqlite", "memory"] as const)("%s context text presence", (backend) => {
  it.each(cases)(
    "$name",
    ({ events, present, fenceEntryId, paging, matchText = assistantText, options: override }) =>
      withOpenClawTestState({ label: "context-presence" }, async (state) => {
        const incognito = backend === "memory";
        const scope = {
          agentId: "main",
          env: state.env,
          sessionId: "context-presence",
          sessionKey: "agent:main:dashboard:context-presence",
          storePath: incognito
            ? resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env })
            : state.statePath("transcript.sqlite"),
        };
        const created = await createSessionEntryWithTranscript(scope, () => ({
          ok: true,
          entry: {
            sessionId: scope.sessionId,
            updatedAt: 1,
            ...(incognito ? { incognito: true as const } : {}),
          },
          transcriptEvents: [
            { type: "session", id: scope.sessionId, version: 3, timestamp },
            ...events,
          ],
        }));
        expect(created.ok).toBe(true);
        let admission: TranscriptTurnAdmission | undefined;
        if (fenceEntryId) {
          const anchor = await readActiveTranscriptEntryAnchorAsync({
            ...scope,
            entryId: fenceEntryId,
          });
          assert(anchor);
          admission = { ...anchor, logicalTurnId: "turn", role: "user" };
        }
        const reader = runWithSessionTranscriptReadFence(admission, () =>
          prepareSessionTranscriptHydration(scope),
        );
        const read = (page: SessionContextTextPresence) =>
          reader.readMaintenance({
            operation: "context-text-presence",
            ...page,
          });
        const request = { ...options, ...override };
        let facts = await read(request);
        while (facts.contextTextCandidates && facts.version) {
          if (facts.contextTextCandidates.texts.includes(matchText)) {
            break;
          }
          facts = await read({
            ...request,
            cursor: { ...facts.contextTextCandidates.cursor, version: facts.version },
          });
        }
        expect(
          facts.contextTextPresent ||
            facts.contextTextCandidates?.texts.includes(matchText) === true,
        ).toBe(present);
        if (paging) {
          await expectCandidatePages(read, request);
        }
      }),
  );
});

it("stops payload acquisition at an oversized entry or a candidate page", () => {
  const newest: ContextEntry = { ...root, seq: 1 };
  const older: ContextEntry = { ...root, id: "older", seq: 0 };
  const read = vi.fn((entry: ContextEntry, maxBytes: number) =>
    maxBytes < 10 ? undefined : { event: entry, bytes: 10 },
  );
  expect(
    readSessionContextTextPresence([newest, older], read, options).contextTextCandidates?.texts,
  ).toEqual([assistantText]);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockClear();
  expect(
    readSessionContextTextPresence([newest, older], read, { ...options, maxBytes: 9 })
      .contextTextPresent,
  ).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
});

it("does not acquire older SQLite payloads after a match or an exhausted byte budget", () =>
  withSessionState("context-presence-payloads", async ({ scope }) => {
    const older = user("question", null, "Older payload ".repeat(4096));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3, timestamp },
      older,
      root,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const payload = prepareTranscriptPayload(database.db, JSON.stringify(older));
    assert(payload.event_zstd);
    createTranscriptPayloadUpdater(
      database.db,
      scope.sessionId,
    )({
      ...payload,
      event_zstd: Buffer.from([1, 2, 3]),
      seq: 1,
    });
    const request = { operation: "context-text-presence" as const, ...options };
    expect(
      readSessionTranscriptMaintenance(database, scope, request).contextTextCandidates?.texts,
    ).toEqual([assistantText]);
    expect(
      readSessionTranscriptMaintenance(database, scope, {
        ...request,
        maxBytes: 1,
      }).contextTextPresent,
    ).toBe(false);
  }));

it("resumes by canonical context entry identity rather than raw sequence order", () => {
  const newest: ContextEntry = { ...root, id: "placed", seq: 1 };
  const older: ContextEntry = { ...root, id: "older", seq: 7 };
  const read = vi.fn((entry: ContextEntry) => ({ event: entry, bytes: 10 }));
  const request = { ...options };
  const first = readSessionContextTextPresence([newest, older], read, request);
  assert(first.contextTextCandidates);
  const second = readSessionContextTextPresence([newest, older], read, {
    ...request,
    cursor: {
      ...first.contextTextCandidates.cursor,
      version: { generation: "generation", rawSeq: 7, updatedAt: 1 },
    },
  });
  expect(second.contextTextCandidates?.cursor).toMatchObject({
    entryId: "older",
    readBytes: 20,
    readEvents: 2,
  });
  expect(read.mock.calls.map(([entry]) => entry.id)).toEqual(["placed", "older"]);
});

it("matches transported assistant text locally across bounded owner pages", () =>
  withSessionState("context-presence-local-matcher", async ({ scope }) => {
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3, timestamp },
      ...initial,
      {
        ...root,
        id: "newest",
        parentId: "root",
        message: makeAgentAssistantMessage({ content: [{ type: "text", text: "Newer answer" }] }),
      },
    ]);
    const matchesAssistantText = vi.fn((text: string) => text === assistantText);
    expect(
      await hasSessionTranscriptContextText({
        ...scope,
        contextText,
        matchesAssistantText,
      }),
    ).toBe(true);
    expect(matchesAssistantText.mock.calls.map(([text]) => text)).toEqual([
      "Newer answer",
      assistantText,
    ]);
    expect(
      await hasSessionTranscriptContextText({
        ...scope,
        contextText,
        matchesAssistantText: () => false,
      }),
    ).toBe(false);
  }));
