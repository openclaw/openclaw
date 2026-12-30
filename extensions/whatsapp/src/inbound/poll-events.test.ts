import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWhatsAppPollEventProcessor } from "./poll-events.js";

const baileysMocks = vi.hoisted(() => ({
  decryptPollVote: vi.fn(),
}));

vi.mock("baileys", async () => {
  const actual = await vi.importActual<typeof import("baileys")>("baileys");
  return { ...actual, decryptPollVote: baileysMocks.decryptPollVote };
});

describe("WhatsApp poll events", () => {
  beforeEach(() => {
    baileysMocks.decryptPollVote.mockReset();
  });

  it("normalizes poll creation and subsequent vote changes", () => {
    const mondayHash = createHash("sha256").update("Monday").digest();
    const voteTimestampMs = 1_700_000_000_123;
    baileysMocks.decryptPollVote.mockReturnValue({ selectedOptions: [mondayHash] });
    const processor = createWhatsAppPollEventProcessor();
    expect(
      processor.processMessage(
        {
          key: { id: "poll-1", remoteJid: "group@g.us", fromMe: true },
          messageTimestamp: 100,
          message: {
            messageContextInfo: { messageSecret: Buffer.from("secret") },
            pollCreationMessageV3: {
              name: "When?",
              options: [{ optionName: "Monday" }, { optionName: "Tuesday" }],
            },
          },
        },
        "15550000000@s.whatsapp.net",
      ),
    ).toEqual({
      kind: "poll_created",
      updateId: "poll-1",
      pollId: "poll-1",
      groupJid: "group@g.us",
      pollCreatorJid: "15550000000@s.whatsapp.net",
      question: "When?",
      options: ["Monday", "Tuesday"],
      timestampMs: 100_000,
      direction: "outbound",
    });

    const voteMessage = {
      key: {
        id: "vote-1",
        remoteJid: "group@g.us",
        participant: "15551111111@s.whatsapp.net",
        fromMe: false,
      },
      pushName: "Alex",
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: {
            id: "poll-1",
            remoteJid: "group@g.us",
            fromMe: true,
          },
          vote: { encPayload: Buffer.from("payload"), encIv: Buffer.from("iv") },
          senderTimestampMs: voteTimestampMs,
        },
      },
    };
    expect(processor.processMessage(voteMessage, "15550000000@s.whatsapp.net")).toEqual({
      kind: "poll_vote",
      updateId: "vote-1",
      pollId: "poll-1",
      groupJid: "group@g.us",
      pollCreatorJid: "15550000000@s.whatsapp.net",
      voterJid: "15551111111@s.whatsapp.net",
      voterName: "Alex",
      selectedOptions: ["Monday"],
      addedOptions: ["Monday"],
      removedOptions: [],
      timestampMs: voteTimestampMs,
      direction: "inbound",
    });

    baileysMocks.decryptPollVote.mockReturnValueOnce({ selectedOptions: [] });
    expect(
      processor.processMessage(
        { ...voteMessage, key: { ...voteMessage.key, id: "vote-2" } },
        "15550000000@s.whatsapp.net",
      ),
    ).toMatchObject({
      updateId: "vote-2",
      selectedOptions: [],
      addedOptions: [],
      removedOptions: ["Monday"],
    });
  });

  it("normalizes decrypted votes delivered by Baileys messages.update", () => {
    const mondayHash = createHash("sha256").update("Monday").digest();
    const voteTimestampMs = 1_700_000_000_123;
    const processor = createWhatsAppPollEventProcessor();
    processor.processMessage(
      {
        key: { id: "poll-1", remoteJid: "group@g.us", fromMe: true },
        messageTimestamp: 100,
        message: {
          messageContextInfo: { messageSecret: Buffer.from("secret") },
          pollCreationMessageV3: {
            name: "When?",
            options: [{ optionName: "Monday" }, { optionName: "Tuesday" }],
          },
        },
      },
      "15550000000@s.whatsapp.net",
    );

    expect(
      processor.processMessageUpdate(
        { id: "poll-1", remoteJid: "group@g.us", fromMe: true },
        {
          pollUpdates: [
            {
              pollUpdateMessageKey: {
                id: "vote-1",
                remoteJid: "group@g.us",
                participant: "15551111111@s.whatsapp.net",
                fromMe: false,
              },
              vote: { selectedOptions: [mondayHash] },
              senderTimestampMs: voteTimestampMs,
            },
          ],
        },
        "15550000000@s.whatsapp.net",
      ),
    ).toEqual([
      {
        kind: "poll_vote",
        updateId: "vote-1",
        pollId: "poll-1",
        groupJid: "group@g.us",
        pollCreatorJid: "15550000000@s.whatsapp.net",
        voterJid: "15551111111@s.whatsapp.net",
        selectedOptions: ["Monday"],
        addedOptions: ["Monday"],
        removedOptions: [],
        timestampMs: voteTimestampMs,
        direction: "inbound",
      },
    ]);
  });

  it("tries the linked-device LID for both creator and voter on a fromMe poll vote", () => {
    const mondayHash = createHash("sha256").update("Monday").digest();
    baileysMocks.decryptPollVote.mockImplementation(
      (_vote: unknown, context: { pollCreatorJid: string; voterJid: string }) => {
        if (
          context.pollCreatorJid !== "999999999999999@lid" ||
          context.voterJid !== "999999999999999@lid"
        ) {
          throw new Error("wrong creator or voter identity");
        }
        return { selectedOptions: [mondayHash] };
      },
    );
    const processor = createWhatsAppPollEventProcessor();
    processor.processMessage(
      {
        key: { id: "poll-1", remoteJid: "group@g.us", fromMe: true },
        message: {
          messageContextInfo: { messageSecret: Buffer.from("secret") },
          pollCreationMessageV3: {
            name: "When?",
            options: [{ optionName: "Monday" }],
          },
        },
      },
      "15550000000@s.whatsapp.net",
    );

    expect(
      processor.processMessage(
        {
          key: { id: "vote-1", remoteJid: "group@g.us", fromMe: true },
          message: {
            pollUpdateMessage: {
              pollCreationMessageKey: { id: "poll-1", remoteJid: "group@g.us", fromMe: true },
              vote: { encPayload: Buffer.from("payload"), encIv: Buffer.from("iv") },
            },
          },
        },
        "15550000000@s.whatsapp.net",
        ["999999999999999@lid"],
      ),
    ).toMatchObject({
      kind: "poll_vote",
      pollId: "poll-1",
      voterJid: "999999999999999@lid",
      selectedOptions: ["Monday"],
    });
    expect(baileysMocks.decryptPollVote).toHaveBeenCalledTimes(4);
  });

  it("ignores votes when the original poll is unavailable", () => {
    const processor = createWhatsAppPollEventProcessor();
    expect(
      processor.processMessage(
        {
          key: {
            id: "vote-1",
            remoteJid: "group@g.us",
            participant: "15551111111@s.whatsapp.net",
          },
          message: {
            pollUpdateMessage: {
              pollCreationMessageKey: { id: "missing" },
              vote: { encPayload: Buffer.from("payload"), encIv: Buffer.from("iv") },
            },
          },
        },
        "15550000000@s.whatsapp.net",
      ),
    ).toBeUndefined();
  });

  it("does not retain polls created by another WhatsApp account", () => {
    const processor = createWhatsAppPollEventProcessor();
    expect(
      processor.processMessage(
        {
          key: { id: "poll-1", remoteJid: "group@g.us", fromMe: false },
          message: {
            messageContextInfo: { messageSecret: Buffer.from("secret") },
            pollCreationMessageV3: {
              name: "When?",
              options: [{ optionName: "Monday" }],
            },
          },
        },
        "15550000000@s.whatsapp.net",
      ),
    ).toBeUndefined();
    expect(
      processor.processMessageUpdate(
        { id: "poll-1", remoteJid: "group@g.us", fromMe: false },
        { pollUpdates: [] },
        "15550000000@s.whatsapp.net",
      ),
    ).toEqual([]);
  });
});
