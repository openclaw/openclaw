import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
} from "./server.participation-access-loss.test-support.js";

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
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const { sender, invited, carol, providerRequests } = fixture;
        const create = async (label: string) =>
          (
            await sender.request<{ key: string }>(
              "sessions.create",
              { agentId: "main", label, visibility: "shared" },
              { signal },
            )
          ).key;
        const claimed = "hold-streaming";
        const preparing = "preparing-direct";
        const claimedKey = await create(claimed);
        const preparingKey = await create(preparing);
        const probeKey = await create("No invitation");
        const canSeeProbe = async () =>
          (
            await invited.request<{ sessions: { key: string }[] }>("sessions.list", {}, { signal })
          ).sessions.some(({ key }) => key === probeKey);
        expect(await canSeeProbe()).toBe(!widened);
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
        const calls = (id: string) =>
          providerRequests.filter(
            (body) =>
              !body.includes("Generate a concise session title") && body.includes(`Reply to ${id}`),
          ).length;
        const terminals = (id: string) =>
          chatEvents(fixture, id)
            .filter(({ state }) => state === "aborted" || state === "final" || state === "error")
            .map(({ state, stopReason }) => ({ state, stopReason }));
        const replies = holdReplies(fixture);
        const release = createDeferred();
        await startHeld(fixture, signal, "invited", claimedKey, claimed);
        try {
          await until(() => replies.held(claimed), "provider is streaming the claimed send");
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
                          sessions: { others, ...(bounded && { maxInvitedAccess: null }) },
                        },
                      },
                    },
                  },
                }),
              },
              { signal },
            );
            expect(await canSeeProbe()).toBe(widened);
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
        invitedScopes: bounded ? ["operator.read"] : ["operator.read", "operator.write"],
        maxInvitedAccess: bounded ? "send" : undefined,
      },
    );
  },
);
