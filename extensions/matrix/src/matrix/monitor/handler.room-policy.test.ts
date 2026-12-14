import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as matrixTargets from "../../resolve-targets.js";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import { resolveMatrixMonitorConfig } from "./config.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixTextMessageEvent,
} from "./handler.test-helpers.js";

vi.mock("../send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../send.js")>()),
  sendReadReceiptMatrix: vi.fn(async () => {}),
}));

beforeEach(() => installMatrixMonitorTestRuntime());
afterEach(() => vi.restoreAllMocks());

async function receiveRoomMessage(
  body: string,
  options: Parameters<typeof createMatrixHandlerTestHarness>[0] = {},
) {
  const { handler, runPrepared } = createMatrixHandlerTestHarness({
    isDirectMessage: false,
    roomsConfig: { "!room:example.org": { requireMention: false } },
    ...options,
  });
  await handler(
    "!room:example.org",
    createMatrixTextMessageEvent({
      eventId: "$message",
      body,
      originServerTs: 123_456,
    }),
  );
  return runPrepared.mock.calls[0]?.[0].ctxPayload;
}

describe("Matrix inbound room identity", () => {
  it("applies existing room and sender policy before waiting for a key", async () => {
    const event = (sender: string) => ({
      event_id: "$ciphertext",
      origin_server_ts: 123_456,
      sender,
      type: "m.room.encrypted",
      content: {},
    });
    const { shouldAwaitDecryption, runPrepared } = createMatrixHandlerTestHarness({
      isDirectMessage: false,
      groupPolicy: "allowlist",
      groupAllowFrom: ["@owner:example.org"],
      cfg: { channels: { matrix: { groupAllowFrom: ["@owner:example.org"] } } },
      roomsConfig: {
        "!room:example.org": { requireMention: false },
        "!disabled:example.org": { enabled: false },
      },
    });
    const wait = (room: string, sender: string) => shouldAwaitDecryption(room, event(sender));
    await expect(wait("!room:example.org", "@owner:example.org")).resolves.toBe(true);
    await expect(wait("!room:example.org", "@mallory:example.org")).resolves.toBe(false);
    await expect(wait("!unlisted:example.org", "@owner:example.org")).resolves.toBe(false);
    await expect(wait("!disabled:example.org", "@owner:example.org")).resolves.toBe(false);
    await expect(wait("!room:example.org", "@bot:example.org")).resolves.toBe(false);
    await expect(
      shouldAwaitDecryption("!room:example.org", {
        ...event("@owner:example.org"),
        unsigned: { redacted_because: {} },
      }),
    ).resolves.toBe(false);
    expect(runPrepared).not.toHaveBeenCalled();
  });

  it("retains direct-room key recovery without sending an early pairing reply", async () => {
    const { shouldAwaitDecryption, upsertPairingRequest } = createMatrixHandlerTestHarness({
      isDirectMessage: true,
      dmPolicy: "pairing",
    });
    await expect(
      shouldAwaitDecryption("!dm:example.org", {
        event_id: "$ciphertext",
        origin_server_ts: 123_456,
        sender: "@stranger:example.org",
        type: "m.room.encrypted",
        content: {},
      }),
    ).resolves.toBe(true);
    expect(upsertPairingRequest).not.toHaveBeenCalled();
  });

  it.each(["x", 1, true, null, []])(
    "applies sender policy to an invalid relation %j",
    async (relation) => {
      const { handler, recordInboundSession } = createMatrixHandlerTestHarness({
        isDirectMessage: false,
        groupPolicy: "allowlist",
        roomsConfig: {
          "!room:example.org": { users: ["@alice:example.org"], requireMention: false },
        },
      });
      const event = createMatrixTextMessageEvent({ eventId: "$blocked", body: "hello" });
      event.sender = "@mallory:example.org";
      event.content["m.relates_to"] = relation;

      // A rejected sender must settle rather than hold the durable room lane.
      for (const type of ["m.room.message", "m.reaction", "m.location", "m.poll.start"]) {
        await expect(handler("!room:example.org", { ...event, type })).resolves.toBeUndefined();
      }
      expect(recordInboundSession).not.toHaveBeenCalled();

      await handler("!room:example.org", {
        ...event,
        event_id: "$allowed",
        sender: "@alice:example.org",
      });
      expect(recordInboundSession).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["FYI: no reply needed", undefined, { kind: "normal", source: "message" }],
    ["/status", "text", { kind: "text-slash", source: "text", authorized: true }],
  ] as const)("preserves command metadata for %s", async (body, source, turn) => {
    const ctx = await receiveRoomMessage(body, {
      groupAllowFrom: ["@user:example.org"],
      cfg: { channels: { matrix: { groupAllowFrom: ["@user:example.org"] } } },
      shouldHandleTextCommands: () => true,
      hasControlCommand: (text) => text === "/status",
    });
    expect(ctx).toMatchObject({ CommandAuthorized: true, CommandTurn: turn });
    expect(ctx?.CommandSource).toBe(source);
  });

  it("uses the resolved room identity for policy, not its display name", async () => {
    const groups = {
      "#trusted:example.org": { requireMention: false, tools: { allow: ["exec"] } },
      "*": { requireMention: true, tools: { deny: ["exec"] } },
    };
    const cfg = { channels: { matrix: { groups } } };
    vi.spyOn(matrixTargets, "resolveMatrixTargets").mockImplementation(async ({ inputs }) =>
      inputs.map((input) => ({ input, resolved: true, id: "!room:example.org" })),
    );
    const { roomsConfig } = await resolveMatrixMonitorConfig({
      cfg,
      roomsConfig: groups,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    });
    const ctx = await receiveRoomMessage("hello", {
      cfg,
      roomsConfig,
      getRoomInfo: async () => ({ name: "#spoofed:example.org", altAliases: [] }),
    });
    expect(ctx).toMatchObject({
      GroupChannel: "!room:example.org",
      GroupId: "!room:example.org",
      GroupSubject: "#spoofed:example.org",
      GroupRequireMention: false,
      ConversationToolPolicy: { allow: ["exec"] },
    });
  });
});
