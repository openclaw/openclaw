import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { resolveStateDir } from "../config/paths.js";
import { getMediaDir } from "../media/store.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const files = ["inside.png", "outside.png", "link.png", "upload.png", "board.png"];
const invitation = {
  maxInvitedAccess: "send",
  invitedScopes: ["operator.sessions.read"],
} satisfies Parameters<typeof withInvitedGuestGateway>[2];

async function shareSession(
  { sender, carol, providerReplies, state }: Fixture,
  signal: AbortSignal,
) {
  const png = (r: number) => createSolidPngBuffer(1, 1, { r, g: 64, b: 128 });
  const outside = state.path("private", "outside.png");
  await fs.mkdir(path.dirname(outside), { recursive: true });
  await fs.writeFile(outside, png(10));
  await fs.writeFile(path.join(state.workspaceDir, "inside.png"), png(20));
  await fs.symlink(outside, path.join(state.workspaceDir, "link.png"));
  const shared = [
    path.join(getMediaDir(), "inbound", "upload.png"),
    path.join(resolveStateDir(), "canvas", "board.png"),
  ];
  for (const [index, file] of shared.entries()) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, png(30 + index));
  }
  const { key } = await sender.request<{ key: string }>(
    "sessions.create",
    { agentId: "main", label: "Shared report", visibility: "shared", permissionMode: "full" },
    { signal },
  );
  const target = { agentId: "main", sessionKey: key };
  const member = { ...target, identityId: carol.id };
  await sender.request("session.members.add", { ...member, access: "send" }, { signal });
  const turn = async (client: Fixture["sender"], name: string) => {
    providerReplies.reply = (_body, response) =>
      writeOpenAiResponsesText(response, {
        text: `Report ${name}\nMEDIA:./inside.png\nMEDIA:${outside}\nMEDIA:./link.png\n${shared.map((file) => `MEDIA:${file}`).join("\n")}`,
        messageId: `message-${name}`,
        responseId: `response-${name}`,
      });
    await client.request(
      "chat.send",
      { ...target, message: `Show ${name}`, idempotencyKey: name },
      { signal },
    );
    const { status } = await sender.request<{ status: string }>(
      "agent.wait",
      { runId: name },
      { signal },
    );
    const history = await sender.request<{ messages: unknown[] }>("chat.history", target, {
      signal,
    });
    const blocks = history.messages
      .filter(isRecord)
      .filter(({ role, content }) => role === "assistant" && Array.isArray(content))
      .filter((message) => JSON.stringify(message).includes(`Report ${name}`))
      .flatMap(({ content }) => content as unknown[]);
    const images = blocks.filter((block) => isRecord(block) && block.type === "image");
    const text = JSON.stringify(blocks);
    return {
      status,
      images: files.filter((file) => JSON.stringify(images).includes(file)),
      answered: text.includes(`Report ${name}`),
      showsPath: text.includes(path.dirname(outside)),
    };
  };
  return { member, turn };
}

it("keeps reply attachments within the folder of the person who asked", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { sender, invited, providerReplies } = fixture;
      const { member, turn } = await shareSession(fixture, signal);
      expect.soft(await turn(sender, "owner")).toMatchObject({
        status: "ok",
        images: ["inside.png", "outside.png", "upload.png", "board.png"],
      });
      expect.soft(await turn(invited, "participant")).toEqual({
        status: "ok",
        images: ["inside.png"],
        answered: true,
        showsPath: false,
      });
      let removal: Promise<unknown> | undefined;
      providerReplies.beforeReply = async () => {
        removal ??= sender.request("session.members.remove", member, { signal });
        await removal;
      };
      expect.soft(await turn(invited, "removed")).toMatchObject({ images: [] });
      expect(removal).toBeDefined();
    },
    invitation,
  );
});

it("attaches no workspace files for a participant who may not read them", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { turn } = await shareSession(fixture, signal);
      expect(await turn(fixture.invited, "participant")).toEqual({
        status: "ok",
        images: [],
        answered: true,
        showsPath: false,
      });
    },
    { ...invitation, invitedTools: ["sessions_history"] },
  );
});
