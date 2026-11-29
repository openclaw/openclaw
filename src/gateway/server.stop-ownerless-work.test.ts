import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const HELD = /hold-[a-z0-9-]+/;

/** Keeps each `hold-<id>` reply streaming; `closed` reports a stream the Gateway stopped. */
function holdReplies(fixture: Fixture) {
  const open = new Set<string>();
  const closed = new Set<string>();
  fixture.providerReplies.reply = (body, response: ServerResponse) => {
    const id = body.includes("Generate a concise session title") ? undefined : HELD.exec(body)?.[0];
    if (!id) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    response.write(
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: `msg-${id}`, role: "assistant", content: [] },
      })}\n\n`,
    );
    open.add(id);
    response.on("close", () => {
      open.delete(id);
      closed.add(id);
    });
  };
  return { held: (id: string) => open.has(id), closed: (id: string) => closed.has(id) };
}

const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 15_000 });

async function createSession(fixture: Fixture, who: "sender" | "invited", label: string) {
  const { key } = await fixture[who].request<{ key: string }>("sessions.create", {
    agentId: "main",
    label,
    visibility: "shared",
  });
  return key;
}

/** alice (administrator) schedules a turn into the session: work with no recorded requester. */
async function holdScheduledTurn(fixture: Fixture, sessionKey: string, id: string) {
  const job = await fixture.sender.request<{ id: string }>("cron.add", {
    name: id,
    agentId: "main",
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: `session:${sessionKey}`,
    payload: { kind: "agentTurn", message: `Reply to ${id}` },
    delivery: { mode: "none" },
  });
  await fixture.sender.request("cron.run", { id: job.id, mode: "force" });
}

it("keeps a session member from stopping the owner's scheduled turn, while the owner can", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      // carol is an uncapped invitee with operator.write: she may send in alice's session.
      const sessionKey = await createSession(fixture, "sender", "Owner schedule");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey,
        identityId: fixture.carol.id,
      });
      await holdScheduledTurn(fixture, sessionKey, "hold-scheduled");
      await until(() => stream.held("hold-scheduled"), "scheduled turn streaming");

      await expect(fixture.invited.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: false,
      });
      await expect(
        fixture.invited.request("sessions.abort", { key: sessionKey }),
      ).resolves.not.toMatchObject({ status: "aborted" });
      // Both Stop responses arrive after the plan ran; a stopped turn would already be closing.
      expect(stream.held("hold-scheduled")).toBe(true);

      await expect(fixture.sender.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: true,
      });
      await until(() => stream.closed("hold-scheduled"), "owner stopped the scheduled turn");
    },
    { cronEnabled: true },
  );
});

it("lets a non-admin creator stop scheduled work in their session and a member stop their own run", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      // carol (non-admin) creates the session; alice schedules a turn into it.
      const sessionKey = await createSession(fixture, "invited", "Creator schedule");
      await holdScheduledTurn(fixture, sessionKey, "hold-creator");
      await until(() => stream.held("hold-creator"), "scheduled turn streaming");
      await expect(fixture.invited.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: true,
      });
      await until(() => stream.closed("hold-creator"), "creator stopped the scheduled turn");

      // In alice's session, carol starts a run and stops it herself.
      const shared = await createSession(fixture, "sender", "Member run");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey: shared,
        identityId: fixture.carol.id,
      });
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey: shared,
        message: "Reply to hold-own",
        idempotencyKey: "hold-own",
      });
      await until(() => stream.held("hold-own"), "member run streaming");
      await expect(
        fixture.invited.request("chat.abort", { sessionKey: shared }),
      ).resolves.toMatchObject({ aborted: true });
      await until(() => stream.closed("hold-own"), "member stopped her own run");
    },
    { cronEnabled: true },
  );
});

it("keeps a capped invitee from stopping the owner's scheduled turn", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      const sessionKey = await createSession(fixture, "sender", "Capped invitee");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey,
        identityId: fixture.carol.id,
        access: "send",
      });
      await holdScheduledTurn(fixture, sessionKey, "hold-capped");
      await until(() => stream.held("hold-capped"), "scheduled turn streaming");
      await expect(fixture.invited.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: false,
      });
      expect(stream.held("hold-capped")).toBe(true);
      await fixture.sender.request("chat.abort", { sessionKey });
      await until(() => stream.closed("hold-capped"), "owner stopped the scheduled turn");
    },
    { cronEnabled: true, maxInvitedAccess: "send" },
  );
});
