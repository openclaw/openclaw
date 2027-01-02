import type { IncomingMessage } from "node:http";
import https from "node:https";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  attachManagedOutgoingMediaToMessage,
  cleanupManagedOutgoingMediaRecords,
  createManagedOutgoingMediaBlocks,
} from "./managed-image-attachments.js";
import { listManagedImageRecordEntries } from "./managed-image-record-store.js";
import {
  reviewScopes,
  withMatrixGateway,
  type MatrixClient,
} from "./server.invite-scope-matrix.test-support.js";

const sweep = () =>
  cleanupManagedOutgoingMediaRecords({
    scheduledSweep: { intervalMs: 20, signal: new AbortController().signal },
  });

it("opens inherited files through each fork until the last chat showing them is deleted", async ({
  signal,
}) => {
  await withMatrixGateway(signal, true, async ({ admin, connect, profiles, port }) => {
    const { client: owner } = await connect("creator", reviewScopes);
    const { client: guest } = await connect("invited-write", ["operator.read", "operator.write"]);
    const open = async (client: MatrixClient, sessionKey: string, artifactId: string) => {
      const result = await client.request<{ url: string }>("artifacts.download", {
        sessionKey,
        artifactId,
      });
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        https
          .get(
            {
              host: "127.0.0.1",
              port,
              path: result.url,
              rejectUnauthorized: false,
              agent: false,
            },
            resolve,
          )
          .on("error", reject);
      });
      expect(response.statusCode).toBe(200);
      return { result: JSON.stringify(result), body: await buffer(response) };
    };
    const remaining = async () => (await listManagedImageRecordEntries({})).length;

    for (const transcriptStorage of ["v1", "v2"] as const) {
      const config = getRuntimeConfig();
      setRuntimeConfigSnapshot({
        ...config,
        session: { ...config.session, transcriptStorage },
      });
      const { key, sessionId } = await owner.request<{ key: string; sessionId: string }>(
        "sessions.create",
        { permissionMode: "workspace" },
      );
      const send = async (id: string, parentId: string | null, shade: number) => {
        const scope = { agentId: "main", sessionKey: key, sessionId };
        const body = createSolidPngBuffer(2, 2, { r: shade, g: 0, b: 0 });
        const blocks = await createManagedOutgoingMediaBlocks({
          sessionKey: key,
          agentId: "main",
          items: [{ url: `data:image/png;base64,${body.toString("base64")}`, trustedLocal: false }],
        });
        await appendTranscriptMessage(scope, {
          eventId: `${id}-request`,
          parentId,
          message: { role: "user", content: id },
        });
        await appendTranscriptMessage(scope, {
          eventId: id,
          parentId: `${id}-request`,
          message: {
            ...makeAssistantMessageFixture({
              content: [{ type: "text", text: id }],
              stopReason: "stop",
              errorMessage: undefined,
            }),
            openclawDisplayContent: blocks,
          },
        });
        expect(await attachManagedOutgoingMediaToMessage({ messageId: id, blocks })).toBe(true);
        return { artifactId: String(blocks[0]?.artifactId), body };
      };
      const fork = (parentSessionKey: string, surface?: "side-chat") =>
        owner.request<{ key: string; sessionId: string }>("sessions.create", {
          parentSessionKey,
          fork: true,
          surface,
        });

      const first = await send("first", null, 40);
      const { key: sideChat, sessionId: sideChatId } = await fork(key, "side-chat");
      const { key: nested } = await fork(sideChat);
      const later = await send("later", "first", 80);
      const { sessionKey: cut } = await owner.request<{ sessionKey: string }>("sessions.fork", {
        sessionKey: key,
        entryId: "later-request",
      });
      if (transcriptStorage === "v2") {
        const { db } = openOpenClawAgentDatabase({ agentId: "main" });
        expect(db.prepare("SELECT session_id FROM transcript_v2_ranges").all()).not.toEqual([]);
      }
      const member = { sessionKey: sideChat, identityId: profiles.get("invited-write") };
      await admin.request("session.members.add", member);

      const expectForksOpen = async () => {
        for (const sessionKey of [sideChat, nested, cut]) {
          const opened = await open(owner, sessionKey, first.artifactId);
          expect(opened.body).toEqual(first.body);
          expect(opened.result).not.toContain(key.split(":").at(-1));
          await expect(open(owner, sessionKey, later.artifactId)).rejects.toThrow(
            "artifact not found",
          );
        }
        expect((await open(guest, sideChat, first.artifactId)).body).toEqual(first.body);
        for (const sessionKey of [key, nested, cut]) {
          await expect(open(guest, sessionKey, first.artifactId)).rejects.toThrow();
        }
      };
      await expectForksOpen();
      expect((await open(owner, key, later.artifactId)).body).toEqual(later.body);

      await owner.request("sessions.patch", {
        key: sideChat,
        expectedSessionId: sideChatId,
        sidebarRoot: true,
      });
      await admin.request("sessions.delete", { key });
      await expectForksOpen();
      await sweep();
      await expectForksOpen();
      expect(await remaining()).toBe(1);

      await admin.request("session.members.remove", member);
      await expect(open(guest, sideChat, first.artifactId)).rejects.toThrow();
      await admin.request("sessions.delete", { key: sideChat });
      await admin.request("sessions.delete", { key: cut });
      await sweep();
      expect((await open(owner, nested, first.artifactId)).body).toEqual(first.body);
      await admin.request("sessions.delete", { key: nested });
      await sweep();
      expect(await remaining()).toBe(0);
    }
  });
});
