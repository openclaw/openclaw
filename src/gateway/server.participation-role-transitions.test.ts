import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import {
  chatEvents,
  type Fixture,
  holdReplies,
  startHeld,
  until,
} from "./server.participation-access-loss.test-support.js";

function roleControls(fixture: Fixture, signal: AbortSignal) {
  const { sender, invited, providerRequests } = fixture;
  const create = async (label: string) =>
    (
      await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label, visibility: "shared" },
        { signal },
      )
    ).key;
  const canSee = async (sessionKey: string) =>
    (
      await invited.request<{ sessions: { key: string }[] }>("sessions.list", {}, { signal })
    ).sessions.some(({ key }) => key === sessionKey);
  const calls = (id: string) =>
    providerRequests.filter(
      (body) =>
        !body.includes("Generate a concise session title") && body.includes(`Reply to ${id}`),
    ).length;
  const terminals = (id: string) =>
    chatEvents(fixture, id)
      .filter(({ state }) => state === "aborted" || state === "final" || state === "error")
      .map(({ state, stopReason }) => ({ state, stopReason }));
  const setRole = async (
    role: "invited" | "creator",
    others: "write" | "invited",
    removeCeiling: boolean,
  ) => {
    const { hash } = await sender.request<{ hash: string }>("config.get", {}, { signal });
    await sender.request(
      "config.patch",
      {
        baseHash: hash,
        raw: JSON.stringify({
          gateway: {
            roles: {
              definitions: {
                [role]: {
                  scopes: ["operator.read", "operator.write"],
                  sessions: { others, ...(removeCeiling && { maxInvitedAccess: null }) },
                },
              },
            },
          },
        }),
      },
      { signal },
    );
  };
  return { create, canSee, calls, terminals, setRole };
}

it.for([
  ["invited", "writer"],
  ["write", "writer"],
  ["write", "bounded reader"],
] as const)(
  "applies membership removal to preparing and streaming sends after switching to %s (%s)",
  async ([others, device], { signal }) => {
    const widened = others === "write";
    const bounded = device === "bounded reader";
    const independent = widened && !bounded;
    const role = widened ? "invited" : "creator";
    const claimed = "hold-streaming";
    const firstOutput = createDeferred<unknown>();
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const { sender, carol } = fixture;
        const { create, canSee, setRole, calls, terminals } = roleControls(fixture, signal);
        const preparing = "preparing-direct";
        const claimedKey = await create(claimed);
        const preparingKey = await create(preparing);
        const probeKey = await create("No invitation");
        expect(await canSee(probeKey)).toBe(!widened);
        const membership = (sessionKey: string) => ({
          agentId: "main",
          sessionKey,
          identityId: carol.id,
        });
        for (const key of [claimedKey, preparingKey]) {
          await sender.request(
            "session.members.add",
            { ...membership(key), ...(bounded && { access: "send" }) },
            { signal },
          );
        }
        const replies = holdReplies(fixture);
        const release = createDeferred();
        await startHeld(fixture, signal, "invited", claimedKey, claimed);
        try {
          // Gate the role change on visible output, including a premature terminal
          // event in the assertion if the first cold dispatch fails.
          expect(await withinTest(firstOutput.promise, signal)).toMatchObject({
            state: "delta",
            deltaText: `partial ${claimed}`,
          });
          expect(replies.held(claimed)).toBe(true);
          const dispatch = chatDispatch.startChatDispatch;
          using delayed = vi
            .spyOn(chatDispatch, "startChatDispatch")
            .mockImplementationOnce(async (params) => {
              await release.promise;
              return await dispatch(params);
            });
          try {
            await startHeld(fixture, signal, "invited", preparingKey, preparing);
            expect(delayed).toHaveBeenCalledOnce();
            await setRole(role, others, bounded);
            expect(await canSee(probeKey)).toBe(widened);
            for (const id of [claimed, preparing]) {
              expect(getRpcSource(id)?.input.abortSignal.aborted).toBe(false);
            }
            expect([
              terminals(claimed),
              terminals(preparing),
              calls(claimed),
              calls(preparing),
            ]).toEqual([[], [], 1, 0]);
            for (const key of [claimedKey, preparingKey]) {
              await sender.request("session.members.remove", membership(key), { signal });
            }
          } finally {
            release.resolve();
            await delayed.mock.results[0]?.value;
          }
        } finally {
          replies.release(claimed);
        }
        for (const id of [claimed, preparing]) {
          await until(() => terminals(id).length > 0, `terminal chat event for ${id}`);
        }
        const expected = independent
          ? { state: "final", stopReason: "stop" }
          : { state: "aborted", stopReason: "access-removed" };
        expect
          .soft([claimed, preparing].map((id) => ({ id, calls: calls(id), events: terminals(id) })))
          .toEqual([
            { id: claimed, calls: 1, events: [expected] },
            { id: preparing, calls: independent ? 1 : 0, events: [expected] },
          ]);
        const next = "fresh-after-removal";
        const fresh = startHeld(fixture, signal, "invited", preparingKey, next);
        if (independent) {
          await fresh;
          await until(() => terminals(next).length > 0, "fresh send finishes");
          expect(terminals(next)).toEqual([{ state: "final", stopReason: "stop" }]);
        } else {
          await expect(fresh).rejects.toThrow(/not found|not visible|access denied|missing scope/i);
        }
        expect(calls(next)).toBe(independent ? 1 : 0);
      },
      {
        carolRole: role,
        onInvitedEvent: ({ event, payload }) => {
          if (
            event === "chat" &&
            isRecord(payload) &&
            payload.runId === claimed &&
            payload.state !== "status"
          ) {
            firstOutput.resolve(payload);
          }
        },
        invitedScopes: bounded ? ["operator.read"] : ["operator.read", "operator.write"],
        maxInvitedAccess: bounded ? "send" : undefined,
      },
    );
  },
);

it("stops the original preparing send when a renewed ordinary invitation is removed", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { sender, carol } = fixture;
      const { create, canSee, calls, terminals, setRole } = roleControls(fixture, signal);
      const sessionKey = await create("Renewed member");
      const idleKey = await create("Idle renewal");
      const probe = await create("No invitation");
      const members = [sessionKey, idleKey].map((key) => ({
        agentId: "main",
        sessionKey: key,
        identityId: carol.id,
      }));
      for (const member of members) {
        await sender.request("session.members.add", { ...member, access: "send" }, { signal });
      }
      const original = "preparing-original";
      const fresh = "renewed-writer";
      const release = createDeferred();
      const dispatch = chatDispatch.startChatDispatch;
      using delayed = vi
        .spyOn(chatDispatch, "startChatDispatch")
        .mockImplementationOnce(async (params) => {
          await release.promise;
          return await dispatch(params);
        });
      try {
        await startHeld(fixture, signal, "invited", sessionKey, original);
        expect(delayed).toHaveBeenCalledOnce();
        const source = getRpcSource(original)?.input.abortSignal;
        expect(source?.aborted).toBe(false);
        await setRole("invited", "write", true);
        expect(await canSee(probe)).toBe(true);
        for (const member of members) {
          await sender.request("session.members.remove", member, { signal });
        }
        expect
          .soft(
            { aborted: source?.aborted, calls: calls(original), events: terminals(original) },
            "first removal",
          )
          .toEqual({ aborted: false, calls: 0, events: [] });
        for (const member of members) {
          await sender.request("session.members.add", member, { signal });
        }
        const { members: rows } = await sender.request<{
          members: { identityId: string; access?: string }[];
        }>("session.members.listEvidence", { agentId: "main", sessionKey }, { signal });
        expect(rows.filter((row) => row.identityId === carol.id).map((row) => row.access)).toEqual([
          undefined,
        ]);
        await setRole("invited", "invited", false);
        expect(await canSee(probe)).toBe(false);
        await startHeld(fixture, signal, "invited", idleKey, fresh);
        await until(() => terminals(fresh).length > 0, "the renewed member's fresh send finishes");
        expect({ calls: calls(fresh), events: terminals(fresh) }).toEqual({
          calls: 1,
          events: [{ state: "final", stopReason: "stop" }],
        });
        expect
          .soft({ aborted: source?.aborted, events: terminals(original) }, "before final removal")
          .toEqual({ aborted: false, events: [] });
        await sender.request(
          "session.members.remove",
          { agentId: "main", sessionKey, identityId: carol.id },
          { signal },
        );
        expect
          .soft(
            { aborted: source?.aborted, calls: calls(original) },
            "final removal before dispatch release",
          )
          .toEqual({ aborted: true, calls: 0 });
      } finally {
        release.resolve();
        await delayed.mock.results[0]?.value;
      }
      await until(() => terminals(original).length > 0, "terminal for the original run");
      expect({ calls: calls(original), events: terminals(original) }).toEqual({
        calls: 0,
        events: [{ state: "aborted", stopReason: "access-removed" }],
      });
      const denied = "after-renewal-removal";
      await expect(startHeld(fixture, signal, "invited", sessionKey, denied)).rejects.toThrow(
        /not found|not visible|access denied|missing scope/i,
      );
      expect(calls(denied)).toBe(0);
    },
    { maxInvitedAccess: "send", invitedScopes: ["operator.read", "operator.write"] },
  );
});
