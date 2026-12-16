import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
} from "../../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { mergeCanonicalUserProfiles } from "../../state/user-profile-writes.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { mentionRoles, withMentionInbox } from "../mention-inbox.test-support.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { chatHistoryHandlers } from "./chat-history-handler.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { listSessions } from "./sessions-read-cache.test-support.js";
import { sessionReadHandlers } from "./sessions-read.js";
import { callSessionSharingHandler } from "./sessions-sharing.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";

const sessionKey = "agent:main:merged-member";
const sessionId = "merged-member";
const scopes = ["operator.read", "operator.write"] as const;

it("keeps a merged-away profile's session grant for the surviving person until removal", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      gateway: {
        roles: {
          default: "guest",
          definitions: {
            guest: {
              agents: "*",
              scopes: [...scopes],
              sessions: { others: "invited", maxInvitedAccess: "send" },
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("owner@merged-member.test");
    const placeholder = ensureProfileForEmail("placeholder@merged-member.test");
    const person = ensureProfileForEmail("person@merged-member.test");
    const scope = { agentId: "main", sessionKey, sessionId };
    await upsertSessionEntryCore(scope, {
      sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner.id },
    });
    await addSessionMember(scope, {
      identityId: placeholder.id,
      addedBy: owner.id,
      access: "send",
    });
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const clientFor = (profileId: string) => {
      const client = sharingPolicyClient({ user: profileId, scopes: [...scopes] });
      prepareGatewayRecipientProfile(client);
      return client;
    };
    const context = await createHistoryReadContext({
      getRuntimeConfig: () => cfg,
      broadcast: vi.fn(),
      broadcastToConnIds: vi.fn(),
    });
    const read = async (client: GatewayClient, method: "chat.history" | "sessions.describe") => {
      const respond = vi.fn<RespondFn>();
      const handler =
        method === "chat.history" ? chatHistoryHandlers[method] : sessionReadHandlers[method];
      await expectDefined(
        handler,
        method,
      )({
        req: { type: "req", id: "merged-member", method },
        params: method === "chat.history" ? { sessionKey } : { key: sessionKey },
        client,
        context,
        respond,
        isWebchatConnect: () => false,
      });
      return respond.mock.calls[0];
    };
    const history = async (client: GatewayClient) => (await read(client, "chat.history"))?.[0];
    const sidebar = async (client: GatewayClient) =>
      (
        await listSessions({ context, client, request: { agentId: "main", limit: 50 } })
      ).sessions.map((row) => row.key);
    const describe = async (client: GatewayClient) =>
      (await read(client, "sessions.describe"))?.[1] as { session: unknown };

    expect(await history(clientFor(person.id))).toBe(false);
    await addSessionMember(scope, { identityId: person.id, addedBy: owner.id, access: "read" });
    await mergeCanonicalUserProfiles(placeholder.id, person.id);
    const merged = clientFor(person.id);
    expect(await sidebar(merged)).toEqual([sessionKey]);
    expect(await history(merged)).toBe(true);
    expect((await describe(merged)).session).toMatchObject({
      sharingRole: "member",
      invitedAccess: "send",
    });

    const ownerClient = clientFor(owner.id);
    const listed = await callSessionSharingHandler(
      "session.members.listEvidence",
      { sessionKey },
      context,
      ownerClient,
    );
    expect(listed[0]?.[0]).toBe(true);
    // Stored rows keep the raw ID; the roster lists the person under their merge head.
    expect(listed[0]?.[1]).toMatchObject({
      members: [{ identityId: person.id, addedBy: owner.id, access: "send" }],
    });

    const changed = await callSessionSharingHandler(
      "session.members.setAccess",
      { sessionKey, identityId: person.id, access: "suggest" },
      context,
      ownerClient,
    );
    expect(changed[0]?.[0]).toBe(true);
    expect(
      (await readSessionMembersInWorker(scope)).members.map((member) => member.access),
    ).toEqual(["suggest", "suggest"]);
    expect((await describe(clientFor(person.id))).session).toMatchObject({
      invitedAccess: "suggest",
    });

    const removed = await callSessionSharingHandler(
      "session.members.remove",
      { sessionKey, identityId: person.id },
      context,
      ownerClient,
    );
    expect(removed[0]?.[0]).toBe(true);
    expect((await readSessionMembersInWorker(scope)).members).toEqual([]);
    const after = clientFor(person.id);
    expect(await sidebar(after)).toEqual([]);
    expect(await history(after)).toBe(false);
    expect((await describe(after)).session).toBeNull();
  }));

it("delivers a mention addressed to a merged-away member to the surviving person", () =>
  withMentionInbox(
    async (f) => {
      setUserProfileRole(f.bob.id, "guest");
      setUserProfileRole(f.carol.id, "guest");
      await addSessionMember(
        { agentId: "main", sessionKey: "agent:main:dashboard:mention-test" },
        { identityId: f.carol.id, addedBy: f.alice.id },
      );
      await f.post("to-carol", { recipientProfileIds: [f.carol.id] });
      expect(await f.items(f.carolClient)).toHaveLength(1);
      await mergeCanonicalUserProfiles(f.carol.id, f.bob.id);
      expect(await f.items(f.bobClient)).toEqual([
        expect.objectContaining({ messageId: "message-to-carol" }),
      ]);
    },
    mentionRoles({
      guest: { agents: "*", scopes: ["operator.read"], sessions: { others: "invited" } },
    }),
  ));
