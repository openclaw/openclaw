import { readFile } from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  isSessionEntryDataSql,
  observeHostDataSql,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { withSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import { MEDIA_MAX_BYTES, saveMediaBuffer } from "../../media/store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";
import { invokeHandler } from "./sessions-rewind.handler.test-support.js";
import {
  cfg,
  invokeMessageCut,
  mutationMethods,
  seedMessageCutSource,
  useMessageCutStorageFixture,
} from "./sessions-rewind.storage.test-support.js";

useMessageCutStorageFixture();

const sessionKey = "agent:main:dashboard:incognito-source";
const authority = { assertCurrent() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };

async function expectBranches(branches: [string, boolean][]) {
  const respond = await invokeHandler("sessions.branches.list", undefined, {
    params: { sessionKey },
  });
  const expected = expect.arrayContaining(
    branches.map(([leafEntryId, active]) => expect.objectContaining({ leafEntryId, active })),
  );
  expect(respond).toHaveBeenCalledWith(true, { branches: expected }, undefined);
}

it.each(mutationMethods)("acquires memory history for unbound %s", (method) =>
  withOpenClawTestState({ label: "message-cut-memory-actor" }, async (state) => {
    await state.writeConfig(cfg);
    const scope = expectDefined(
      await withSessionActorStorage(
        { sessionKey, agentId: "main", env: state.env },
        { create: true, lifetime, authority },
        () => seedMessageCutSource(true),
      ),
      "message-cut memory session",
    );
    const captured = expectDefined(captureSessionActorStorageOwner(scope, authority), "owner");
    const sql = observeHostDataSql();
    try {
      await expectBranches([
        ["user-2", true],
        ["alternate-user", false],
      ]);
      const mutation = invokeMessageCut(method, scope);
      expect(await mutation.error).toBeUndefined();
      expect(mutation.respond).toHaveBeenCalledWith(
        true,
        method === "sessions.fork"
          ? { sessionKey: expect.stringContaining("incognito-"), editorText: "What did I say?" }
          : method === "sessions.rewind"
            ? { editorText: "What did I say?" }
            : {},
        undefined,
      );
      const current = captured.owner?.readSession(scope.sessionKey, authority)?.entry;
      if (method === "sessions.fork") {
        expect(current?.sessionId).toBe(scope.sessionId);
      } else {
        // In-place cuts keep the transcript identity; no generation is retired.
        expect(current?.previousSessionId).toBeUndefined();
        expect(current?.sessionId).toBe(scope.sessionId);
        await expectBranches([
          [method === "sessions.rewind" ? "assistant-1" : "alternate-user", true],
        ]);
      }
      expect(sql.queries.filter(isSessionEntryDataSql)).toEqual([]);
    } finally {
      sql.restore();
      memorySessionActorOwners.closeDatabase(captured);
    }
  }),
);

it("returns private video references tied to the selected message and destination", () =>
  withOpenClawTestState({ label: "message-cut-memory-video" }, async (state) => {
    await state.writeConfig(cfg);
    const scope = expectDefined(
      await withSessionActorStorage(
        { sessionKey, agentId: "main", env: state.env },
        { create: true, lifetime, authority },
        async () => {
          const source = await seedMessageCutSource(true);
          const clip = await readFile("ui/src/e2e/fixtures/video-poster.mp4");
          const bytes = Buffer.alloc(MEDIA_MAX_BYTES + 1);
          clip.copy(bytes);
          const saved = await saveMediaBuffer(bytes, "video/mp4", "inbound", bytes.length);
          await appendTranscriptMessage(source, {
            eventId: "video-entry",
            message: {
              role: "user",
              content: [
                { type: "text", text: "Keep this private video" },
                { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
              ],
              __openclaw: {
                media: [
                  { url: `media://inbound/${saved.id}`, contentType: "video/mp4", kind: "video" },
                ],
              },
            },
          });
          return { ...source, mediaId: saved.id };
        },
      ),
      "private video session",
    );
    const captured = expectDefined(captureSessionActorStorageOwner(scope, authority), "owner");
    try {
      const client = createSessionMutationTestClient("owner");
      client.connect.caps = [GATEWAY_CLIENT_CAPS.SESSION_EDITOR_STORED_VIDEO];
      for (const method of ["sessions.fork", "sessions.rewind"] as const) {
        const respond = await invokeHandler(method, "video-entry", {
          params: { sessionKey, entryId: "video-entry" },
          client,
        });
        const [ok, reply] = respond.mock.calls[0]!;
        expect(ok).toBe(true);
        expect(reply.editorAttachments).toMatchObject([
          { mimeType: "image/png", data: "aW1hZ2U=" },
          {
            sizeBytes: MEDIA_MAX_BYTES + 1,
            storedVideo: {
              sessionKey,
              sessionId: scope.sessionId,
              mediaId: scope.mediaId,
              entryId: "video-entry",
              ...(method === "sessions.rewind"
                ? { targetSessionKey: sessionKey, rewindControlId: expect.any(String) }
                : { targetSessionKey: reply.sessionKey }),
            },
          },
        ]);
      }
    } finally {
      memorySessionActorOwners.closeDatabase(captured);
    }
  }));
