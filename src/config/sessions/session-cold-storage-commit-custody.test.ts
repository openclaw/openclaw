import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { appendExpectedSessionTranscriptTurn } from "./session-accessor.sqlite-transcript-turn.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "./session-entry-current-check.js";
import { withSessionTranscriptDeltaReader } from "./session-transcript-delta-read.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";

it.each(["restore alias", "delta alias", "maintenance replacement"] as const)(
  "refuses %s at the commit grant without further writes and preserves recoverable archive bytes",
  async (operation) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const originalPath = state.statePath("stores", "original.sqlite");
      const replacementPath = state.statePath("stores", "replacement.sqlite");
      const alias = state.statePath("stores", "requested.sqlite");
      const detached = `${originalPath}.detached`;
      const original = await createSessionColdStorageFixture(
        originalPath,
        "agent:main:cold-original",
      );
      const replacement = await createSessionColdStorageFixture(
        replacementPath,
        "agent:main:cold-replacement",
      );
      await runSessionColdStorageMaintenance({ config: maintenanceConfig(replacementPath) });
      if (operation !== "maintenance replacement") {
        await runSessionColdStorageMaintenance({ config: maintenanceConfig(originalPath) });
      }
      const before = [original.snapshot(), replacement.snapshot()];
      let originalBeforeGrant = before[0];
      const archives = [original, replacement].map((fixture) =>
        readSessionColdTranscript(fixture.database(), historicalId),
      );
      const directory = path.join(resolveSessionArtifactDirectory(originalPath), "cold");
      const files = fs
        .readdirSync(directory)
        .filter((name) => name.endsWith(".jsonl.zst"))
        .map((name) => ({
          pathname: path.join(directory, name),
          bytes: fs.readFileSync(path.join(directory, name)),
        }));
      expect(files.length).toBeGreaterThan(0);
      // Closing the seeded stores checkpoints the replacement before its file is copied.
      await closeOpenClawAgentDatabasesAsync();
      const replacementBytes = fs.readFileSync(replacementPath);
      if (operation !== "maintenance replacement") {
        fs.symlinkSync(originalPath, alias);
      }
      let commitRequests = 0;
      let replaced = false;
      const run = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
      const intercept = vi
        .spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation")
        .mockImplementation((params) =>
          run(
            params.expectedMessageType === "reclaimed"
              ? {
                  ...params,
                  onCommitRequest() {
                    commitRequests++;
                    originalBeforeGrant = original.snapshot();
                    if (operation !== "maintenance replacement") {
                      fs.unlinkSync(alias);
                      fs.symlinkSync(replacementPath, alias);
                    } else {
                      fs.renameSync(originalPath, detached);
                      replaced = true;
                      fs.copyFileSync(replacementPath, originalPath);
                    }
                    params.onCommitRequest();
                  },
                }
              : params,
          ),
        );
      try {
        const target = { ...original.scope, storePath: alias };
        const pending =
          operation === "delta alias"
            ? withSessionTranscriptDeltaReader(target, (reader) => reader.raw({}))
            : operation === "restore alias"
              ? restoreSessionColdTranscript(target)
              : runSessionColdStorageMaintenance({ config: maintenanceConfig(originalPath) });
        await expect(pending).rejects.toThrow(/changed|custody|physical|retired/i);
        expect(commitRequests).toBe(1);
        if (replaced) {
          expect(fs.readFileSync(originalPath)).toEqual(replacementBytes);
        }
      } finally {
        intercept.mockRestore();
        if (replaced) {
          fs.unlinkSync(originalPath);
          fs.renameSync(detached, originalPath);
        }
      }
      expect([original.snapshot(), replacement.snapshot()]).toEqual([
        originalBeforeGrant,
        before[1],
      ]);
      expect(
        [original, replacement].map((fixture) =>
          readSessionColdTranscript(fixture.database(), historicalId),
        ),
      ).toEqual(archives);
      for (const file of files) {
        expect(fs.readFileSync(file.pathname)).toEqual(file.bytes);
      }
      if (operation !== "maintenance replacement") {
        await restoreSessionColdTranscript(original.scope);
        expect(readSessionColdTranscript(original.database(), historicalId)).toBeUndefined();
        expect(original.snapshot()).toEqual(original.original);
      }
    }),
);

it("refuses standalone cold restoration when a same-store conversation alias is repointed at the commit grant", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const firstDir = state.statePath("stores", "conv-first");
    const secondDir = state.statePath("stores", "conv-second");
    const aliasDir = state.statePath("stores", "conv-alias");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    const firstStore = path.join(firstDir, "sessions.sqlite");
    const secondStore = path.join(secondDir, "sessions.sqlite");
    const aliasStore = path.join(aliasDir, "sessions.sqlite");
    const sessionKey = "agent:main:cold-conv-commit";
    const conversationAddress = {
      channel: "slack",
      accountId: "default",
      kind: "channel" as const,
      peerId: "channel:C_COLD_COMMIT",
    };
    const conversationEntry = (sessionId: string) => ({
      sessionId,
      updatedAt: 10,
      chatType: "channel" as const,
      delivery: normalizeSessionDeliveryState({
        context: {
          channel: conversationAddress.channel,
          accountId: conversationAddress.accountId,
          to: conversationAddress.peerId,
        },
      }),
    });
    const original = await createSessionColdStorageFixture(firstStore, sessionKey);
    const replacement = await createSessionColdStorageFixture(secondStore, sessionKey);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(firstStore) });
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(secondStore) });
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: firstStore },
      conversationEntry(historicalId),
    );
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: secondStore },
      conversationEntry(historicalId),
    );
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(firstDir, aliasDir, linkType);
    const beforeCold = readSessionColdTranscript(original.database(), historicalId);
    expect(beforeCold).toBeDefined();
    const beforeReplacement = replacement.snapshot();
    const readEntryRows = (db: ReturnType<typeof original.database>) =>
      db
        .prepare("SELECT session_key, entry_json FROM session_nodes WHERE session_key = ?")
        .all(sessionKey);
    const firstEntriesBefore = readEntryRows(original.database());
    const secondEntriesBefore = readEntryRows(replacement.database());
    const check = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId: "main",
      sessionKey,
      storePath: firstStore,
      matchGeneration: false,
      alternatives: [
        {
          conversations: [{ ...conversationAddress, storePath: aliasStore, sessionKey }],
        },
      ],
    });
    let commitRequests = 0;
    let originalBeforeGrant = original.snapshot();
    const run = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
    const intercept = vi
      .spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation")
      .mockImplementation((params) =>
        run(
          params.expectedMessageType === "reclaimed"
            ? {
                ...params,
                onCommitRequest() {
                  commitRequests++;
                  originalBeforeGrant = original.snapshot();
                  fs.unlinkSync(aliasDir);
                  fs.symlinkSync(secondDir, aliasDir, linkType);
                  params.onCommitRequest();
                },
              }
            : params,
        ),
      );
    const writeScope = {
      agentId: "main",
      sessionId: historicalId,
      sessionKey,
      storePath: firstStore,
    };
    try {
      expect(check.source.nativeSource).toBeFalsy();
      await expect(
        withSessionTranscriptWriteAssertion(writeScope, check.source, () =>
          appendExpectedSessionTranscriptTurn(writeScope, {
            expectedSessionId: historicalId,
            sessionFile: "synthetic-session.jsonl",
            touchSessionEntry: true,
            messages: [
              {
                eventId: "cold-commit-window-repoint",
                message: { role: "assistant", content: "Must not restore at commit" },
              },
            ],
          }),
        ),
      ).rejects.toThrow(/changed|custody|identity|selected session/i);
      expect(commitRequests).toBe(1);
    } finally {
      intercept.mockRestore();
      check.release();
    }
    expect(readSessionColdTranscript(original.database(), historicalId)).toEqual(beforeCold);
    expect(original.snapshot()).toEqual(originalBeforeGrant);
    expect(replacement.snapshot()).toEqual(beforeReplacement);
    expect(readEntryRows(original.database())).toEqual(firstEntriesBefore);
    expect(readEntryRows(replacement.database())).toEqual(secondEntriesBefore);
  }));
