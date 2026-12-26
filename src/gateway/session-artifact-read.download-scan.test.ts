import { expect, it } from "vitest";
import {
  replaceSessionEntry,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  selectSessionArtifacts,
  type SessionArtifactReadQuery,
  type SessionArtifactReadResult,
} from "./session-artifact-read.js";
import { messageEvent } from "./session-history-events.test-support.js";
import type { PreparedSessionHistoryReadTarget } from "./session-history-read.types.js";
import { createReadonlySessionHistoryReader } from "./session-history-readonly-reader.js";

const MESSAGES = 50;
const ARTIFACT_EVERY = 5;

it("stops the download scan at the requested artifact and keeps its id and numbering", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "download-scan",
      sessionKey: "agent:main:download-scan",
      storePath: `${state.sessionsDir()}/sessions.json`,
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const events: Record<string, unknown>[] = [
      { type: "session", version: 3, id: scope.sessionId },
    ];
    for (let index = 0; index < MESSAGES; index++) {
      const withFile = index % ARTIFACT_EVERY === ARTIFACT_EVERY - 1;
      const titled = Math.floor(index / ARTIFACT_EVERY) % 2 === 0;
      events.push(
        messageEvent(
          `m${index}`,
          {
            role: "assistant",
            content: [
              { type: "text", text: `message ${index}` },
              ...(withFile
                ? [
                    {
                      type: "file",
                      ...(titled ? { title: `report-${index}.txt` } : {}),
                      mimeType: "text/plain",
                      data: Buffer.from(`body ${index}`).toString("base64"),
                    },
                  ]
                : []),
            ],
          },
          index === 0 ? null : `m${index - 1}`,
        ),
      );
    }
    await replaceTranscriptEvents(scope, events);
    await waitForSessionTranscriptProjection(scope);
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const target: PreparedSessionHistoryReadTarget = {
      transcript: { ...scope, sessionFile: scope.sessionKey },
      database: { agentId: database.agentId, path: database.path },
      entryValidationKey: scope.sessionKey,
    };
    const reader = createReadonlySessionHistoryReader(target);
    const owner = new OpenClawAgentDatabaseReadOnlyScope();
    const select = async <Kind extends SessionArtifactReadQuery["kind"]>(
      query: Extract<SessionArtifactReadQuery, { kind: Kind }>,
    ) => {
      let visited = 0;
      const readers = {
        readSessionMessagesPageWithStatsAsync: reader.readSessionMessagesPageWithStatsAsync,
        readVisibleMessageBySeqAsync: reader.readVisibleMessageBySeqAsync,
        visitSessionMessagesAsync: (
          ...[readScope, visit, ...rest]: Parameters<typeof reader.visitSessionMessagesAsync>
        ) =>
          reader.visitSessionMessagesAsync(
            readScope,
            (message, seq) => {
              visited += 1;
              visit(message, seq);
            },
            ...rest,
          ),
      };
      const result = (await owner.run(target.database, () =>
        selectSessionArtifacts(target.transcript, query, readers),
      )) as Extract<SessionArtifactReadResult, { kind: Kind }>;
      return { result, visited };
    };

    const full = await select({
      kind: "list",
      sessionKey: scope.sessionKey,
      includeDownloadData: true,
    });
    expect(full.visited).toBe(MESSAGES);
    const listed = full.result.artifacts;
    expect(listed.map((artifact) => artifact.title)).toEqual([
      "report-4.txt",
      "file 2",
      "report-14.txt",
      "file 4",
      "report-24.txt",
      "file 6",
      "report-34.txt",
      "file 8",
      "report-44.txt",
      "file 10",
    ]);
    const messageIndex = (position: number) => (position + 1) * ARTIFACT_EVERY;

    for (const position of [1, 3, listed.length - 1]) {
      const expected = listed[position]!;
      const grant = await select({
        kind: "download-grant",
        sessionKey: scope.sessionKey,
        artifactId: expected.id,
      });
      expect(grant.visited).toBe(messageIndex(position));
      const selection = grant.result.selection;
      expect(selection?.kind).toBe("prepared");
      if (selection?.kind !== "prepared") {
        throw new Error("expected a prepared download");
      }
      expect(selection.download.artifact).toMatchObject({
        id: expected.id,
        title: expected.title,
        messageSeq: expected.messageSeq,
      });
      const response = await select({
        kind: "download-response",
        sessionKey: scope.sessionKey,
        artifactId: expected.id,
        response: { expectedDigest: selection.download.digest, method: "GET", headers: {} },
      });
      expect(response.visited).toBe(messageIndex(position));
      expect(Buffer.from(response.result.response!.body!).toString()).toBe(
        `body ${messageIndex(position) - 1}`,
      );
    }

    const batch = await select({
      kind: "list",
      sessionKey: scope.sessionKey,
      includeDownloadData: true,
      downloadArtifactIds: [listed[3]!.id, listed[1]!.id],
    });
    expect(batch.visited).toBe(messageIndex(3));
    expect(batch.result.artifacts).toEqual([listed[1], listed[3]]);

    const missing = await select({
      kind: "download-grant",
      sessionKey: scope.sessionKey,
      artifactId: "artifact_missing",
    });
    expect(missing.visited).toBe(MESSAGES);
    expect(missing.result.selection).toBeUndefined();

    // Hinted lookup reads only the hinted message (0 full-scan visits) for titled and untitled artifacts.
    const summarySynced = await owner.run(target.database, () =>
      reader.readArtifactSummaries({
        kind: "list",
        sessionKey: scope.sessionKey,
        includeDownloadData: false,
      }),
    );
    expect(summarySynced.summarySync?.sync).toBe("full");
    if (summarySynced.summarySync?.sync !== "full") {
      throw new Error("expected full summary sync cursor");
    }
    const currentCursor = {
      scopeToken: summarySynced.summarySync.cursor.scopeToken,
      indexedSeq: summarySynced.summarySync.cursor.indexedSeq,
      boundaryActivePosition: summarySynced.summarySync.cursor.boundaryActivePosition,
      postStart: summarySynced.summarySync.cursor.postStart,
      keptCount: summarySynced.summarySync.cursor.keptCount,
      visibleTotal: summarySynced.summarySync.cursor.visibleTotal,
      lastVisibleSeq: summarySynced.summarySync.cursor.lastVisibleSeq,
    };
    for (const position of [0, 1, listed.length - 1]) {
      const expected = listed[position]!;
      const hint = {
        messageSeq: expected.messageSeq!,
        title: expected.title,
        cursor: currentCursor,
      };
      const grant = await select({
        kind: "download-grant",
        sessionKey: scope.sessionKey,
        artifactId: expected.id,
        hint,
      });
      expect(grant.visited).toBe(0);
      expect(grant.result.selection?.kind).toBe("prepared");
      if (grant.result.selection?.kind !== "prepared") {
        throw new Error("expected prepared download via hint");
      }
      expect(grant.result.selection.download.artifact).toMatchObject({
        id: expected.id,
        title: expected.title,
        messageSeq: expected.messageSeq,
      });
      const response = await select({
        kind: "download-response",
        sessionKey: scope.sessionKey,
        artifactId: expected.id,
        response: {
          expectedDigest: grant.result.selection.download.digest,
          method: "GET",
          headers: {},
        },
        hint: { messageSeq: expected.messageSeq!, title: expected.title },
      });
      expect(response.visited).toBe(0);
      expect(Buffer.from(response.result.response!.body!).toString()).toBe(
        `body ${messageIndex(position) - 1}`,
      );
    }

    // Wrong or out-of-range hint falls back to the full scan and still returns the exact artifact.
    const last = listed[listed.length - 1]!;
    for (const badHint of [
      { messageSeq: 1, title: last.title, cursor: currentCursor },
      { messageSeq: MESSAGES + 50, title: last.title, cursor: currentCursor },
      { messageSeq: last.messageSeq!, title: "file 999", cursor: currentCursor },
    ]) {
      const fallback = await select({
        kind: "download-grant",
        sessionKey: scope.sessionKey,
        artifactId: last.id,
        hint: badHint,
      });
      expect(fallback.visited).toBe(MESSAGES);
      expect(fallback.result.selection?.kind).toBe("prepared");
    }

    // Same-length replacement transcript (50 messages -> 50 messages): remove the artifact at index 4
    // (seq 5), replace the untitled file bytes at the exact same block index in index 9 (seq 10, now
    // "file 1" instead of old "file 2"), and place a user-authored file at index 10 (seq 11).
    const oldSecond = listed[1]!;
    const replacementEvents: Record<string, unknown>[] = [
      { type: "session", version: 3, id: scope.sessionId },
    ];
    for (let index = 0; index < MESSAGES; index++) {
      const content =
        index === 9
          ? [
              { type: "text", text: `message ${index}` },
              {
                type: "file",
                mimeType: "text/plain",
                data: Buffer.from("replacement body").toString("base64"),
              },
            ]
          : index === 10
            ? [
                {
                  type: "file",
                  title: "user-only.txt",
                  mimeType: "text/plain",
                  data: Buffer.from("user body").toString("base64"),
                },
              ]
            : [{ type: "text", text: `replaced ${index}` }];
      replacementEvents.push(
        messageEvent(
          `r${index}`,
          { role: index === 10 ? "user" : "assistant", content },
          index === 0 ? null : `r${index - 1}`,
        ),
      );
    }
    await replaceTranscriptEvents(scope, replacementEvents);
    await waitForSessionTranscriptProjection(scope);

    // Stale cached hint for oldSecond ("file 2" at seq 10) must fail scopeToken check, fall back,
    // and never reconstruct the old ID or deliver replacement bytes.
    const staleReplacement = await select({
      kind: "download-grant",
      sessionKey: scope.sessionKey,
      artifactId: oldSecond.id,
      hint: { messageSeq: oldSecond.messageSeq!, title: oldSecond.title, cursor: currentCursor },
    });
    expect(staleReplacement.visited).toBe(MESSAGES);
    expect(staleReplacement.result.selection).toBeUndefined();

    // Role filter "assistant" excludes the user-authored file at seq 11 even with a direct valid hint.
    const replacedList = await select({
      kind: "list",
      sessionKey: scope.sessionKey,
      includeDownloadData: false,
    });
    const userArtifact = replacedList.result.artifacts.find((a) => a.title === "user-only.txt")!;
    expect(userArtifact).toBeDefined();
    const assistantFiltered = await select({
      kind: "download-grant",
      sessionKey: scope.sessionKey,
      artifactId: userArtifact.id,
      messageRole: "assistant",
      hint: { messageSeq: userArtifact.messageSeq!, title: userArtifact.title },
    });
    expect(assistantFiltered.result.selection).toBeUndefined();

    // After a reset, a stale hint returns undefined like main.
    await replaceTranscriptEvents(scope, [{ type: "session", version: 3, id: scope.sessionId }]);
    await waitForSessionTranscriptProjection(scope);
    const afterReset = await select({
      kind: "download-grant",
      sessionKey: scope.sessionKey,
      artifactId: last.id,
      hint: { messageSeq: last.messageSeq!, title: last.title, cursor: currentCursor },
    });
    expect(afterReset.result.selection).toBeUndefined();
  });
});
