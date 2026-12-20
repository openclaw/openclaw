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
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionEntryWithTranscript } from "./session-accessor.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import * as contextReader from "./session-transcript-context-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { TranscriptTurnAdmission } from "./transcript-entry-anchor.js";
import { hasSessionTranscriptContextText } from "./transcript.js";

afterEach(() => {
  vi.restoreAllMocks();
  memorySessionActorOwners.reset();
});

const timestamp = "2026-01-01T00:00:00.000Z";
const assistantText = 'Assistant root\nwith "exact" content';
const contextText =
  "[Example Bot (assistant)] " + assistantText + "\n[message id: root channel: example]";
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
  contextText?: string;
}> = [
  {
    name: "root before a later answer",
    events: [
      ...initial,
      user("later", "root"),
      {
        ...root,
        id: "answer",
        parentId: "later",
        message: makeAgentAssistantMessage({ content: [{ type: "text", text: "Newer answer" }] }),
      },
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
      {
        type: "message",
        id: "projected",
        parentId: "unrelated",
        timestamp,
        message: Object.assign(makeAgentUserMessage({ content: "A reply" }), {
          __openclaw: {
            modelPromptProjection: {
              version: 1,
              text: projectRuntimeContextFragments([
                { kind: "conversation-data", text: contextText },
              ]),
            },
          },
        }),
      },
    ],
    present: true,
  },
  {
    name: "edited root",
    events: [...cleared, context],
    contextText: contextText.replace(assistantText, 'with "exact" content'),
    present: false,
  },
];

describe.each(["sqlite", "memory"] as const)("%s context text presence", (backend) => {
  it.each(cases)(
    "$name",
    ({ events, present, fenceEntryId, contextText: requestedContext = contextText }) =>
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
        const available = await runWithSessionTranscriptReadFence(admission, () =>
          hasSessionTranscriptContextText({
            ...scope,
            contextText: requestedContext,
            matchesAssistantText: (text) => text === assistantText,
          }),
        );
        expect(available).toBe(present);
      }),
  );
});

it("retains the root on a bounded-read failure without hiding matcher errors", () =>
  withSessionState("context-presence-limits", async ({ scope }) => {
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3, timestamp },
      ...initial,
    ]);
    const read = vi.spyOn(contextReader, "readSessionTranscriptModelContextAsync");
    read.mockRejectedValueOnce(new RangeError("Required context exceeds the read limit"));
    expect(
      await hasSessionTranscriptContextText({
        ...scope,
        contextText,
        matchesAssistantText: () => true,
      }),
    ).toBe(false);
    read.mockRestore();
    const failure = new RangeError("Matcher failed");
    await expect(
      hasSessionTranscriptContextText({
        ...scope,
        contextText,
        matchesAssistantText: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  }));
