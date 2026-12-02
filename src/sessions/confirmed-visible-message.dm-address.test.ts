import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  listConversations,
  prepareConversationRegistryScope,
} from "../config/sessions/conversation-registry.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../config/sessions/session-accessor.sqlite-read.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { commitConfirmedVisibleMessage } from "./confirmed-visible-message.js";

const USER_ID = "158704089813745664";
const DM_CHANNEL_ID = "1565341975262265534";
const DIRECT_SESSION_KEY = `agent:texter:discord:default:direct:${USER_ID}`;
const CHANNEL_SESSION_KEY = `agent:texter:discord:channel:${DM_CHANNEL_ID}`;

describe("confirmed visible message for a Discord DM's base channel address", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      for (const dir of tempDirs.dirs) {
        await closeOpenClawAgentDatabasesAsync(dir);
      }
      cleanup();
    }),
  );

  it("records the confirmed send in the existing direct conversation, not a new DM-channel one", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const dir = tempDirs.make("openclaw-dm-address-");
      const storePath = path.join(dir, "agents", "texter", "sessions", "sessions.json");
      const config = { session: { store: storePath } };
      // Exactly one current conversation: the DM is addressed to a user, but its
      // native transport id is the DM channel the confirmed send reports.
      await replaceSessionEntry(
        { sessionKey: DIRECT_SESSION_KEY, storePath },
        {
          sessionId: "direct-session",
          updatedAt: 1,
          chatType: "direct",
          delivery: {
            kind: "external",
            context: { channel: "discord", to: `user:${USER_ID}` },
            route: { channel: "discord", target: { to: `user:${USER_ID}` } },
            origin: {
              provider: "discord",
              from: `discord:${USER_ID}`,
              to: `user:${USER_ID}`,
              chatType: "direct",
              nativeChannelId: DM_CHANNEL_ID,
              nativeDirectUserId: USER_ID,
            },
          },
        },
      );

      const result = await commitConfirmedVisibleMessage({
        config,
        channel: "discord",
        to: `channel:${DM_CHANNEL_ID}`,
        payload: { text: "The visible result" },
        deliveryId: "confirmed-send",
        payloadIndex: 0,
        producer: { agentId: "texter" },
      });
      expect(result).toMatchObject({ ok: true });

      const entry = loadSessionEntryReadOnly({ sessionKey: DIRECT_SESSION_KEY, storePath });
      expect(entry).toBeDefined();
      const messages = (
        await loadTranscriptEvents({
          sessionKey: DIRECT_SESSION_KEY,
          sessionId: entry!.sessionId,
          storePath,
        })
      )
        .map(readTranscriptEventMessage)
        .filter(Boolean);
      expect(messages).toEqual([
        expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "The visible result" }],
        }),
      ]);

      expect(
        loadSessionEntryReadOnly({ sessionKey: CHANNEL_SESSION_KEY, storePath }),
      ).toBeUndefined();
      const scope = await prepareConversationRegistryScope({ agentId: "texter", config });
      const conversations = await listConversations(scope, { channel: "discord" });
      expect(conversations.map((conversation) => conversation.target)).toEqual([`user:${USER_ID}`]);
    });
  });
});
