import { expect, it } from "vitest";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import {
  reviewScopes,
  withMatrixGateway,
  type MatrixClient,
} from "./server.invite-scope-matrix.test-support.js";

it("keeps an invited user's fork snapshots independently readable after source access is revoked", async ({
  signal,
}) => {
  await withMatrixGateway(signal, true, async ({ admin, connect, profiles }) => {
    const { client: owner } = await connect("creator", reviewScopes);
    const { client: guest } = await connect("invited-write", ["operator.read", "operator.write"]);
    const { key, sessionId } = await owner.request<{ key: string; sessionId: string }>(
      "sessions.create",
      {
        visibility: "shared",
        permissionMode: "workspace",
      },
    );
    const history = async (client: MatrixClient, sessionKey: string) =>
      (
        await client.request<{ messages: { content: unknown; __openclaw: { id: string } }[] }>(
          "chat.history",
          { sessionKey },
        )
      ).messages;
    const scope = { agentId: "main", sessionKey: key, sessionId };
    await appendTranscriptMessage(scope, {
      eventId: "first",
      parentId: null,
      message: { role: "user", content: "First question" },
    });
    const { messageId } = await admin.request<{ messageId: string }>("chat.inject", {
      sessionKey: key,
      message: "First answer",
    });
    await appendTranscriptMessage(scope, {
      eventId: "second",
      parentId: messageId,
      message: { role: "user", content: "Second question" },
    });
    await admin.request("chat.inject", { sessionKey: key, message: "Second answer" });
    const source = await history(owner, key);
    expect(source).toHaveLength(4);
    const entryId = source[2]?.["__openclaw"].id;
    expect.assert(entryId);
    const cut = () =>
      guest.request<{ sessionKey: string }>("sessions.fork", {
        sessionKey: key,
        entryId,
      });
    const full = () =>
      guest.request<{ key: string }>("sessions.create", {
        parentSessionKey: key,
        fork: true,
      });
    const denied = async () => {
      for (const request of [() => history(guest, key), cut, full]) {
        await expect(request()).rejects.toThrow(`Session "${key}" was not found.`);
      }
    };
    await denied();
    const member = { sessionKey: key, identityId: profiles.get("invited-write") };
    await admin.request("session.members.add", member);
    const contents = source.map(({ content }) => ({ content }));
    expect(await history(guest, key)).toMatchObject(contents);
    const { sessionKey: cutKey } = await cut();
    const { key: fullKey } = await full();
    await admin.request("session.members.remove", member);
    await admin.request("chat.inject", { sessionKey: key, message: "owner only" });
    await denied();
    expect(await history(owner, key)).toHaveLength(5);
    expect(await history(guest, cutKey)).toMatchObject(contents.slice(0, 2));
    expect(await history(guest, fullKey)).toMatchObject(contents);
    for (const child of [cutKey, fullKey]) {
      await expect(history(owner, child)).rejects.toThrow(`Session "${child}" was not found.`);
    }
  });
});
