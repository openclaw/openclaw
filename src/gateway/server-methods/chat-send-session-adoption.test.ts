import { expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createChatSendSessionInitialization } from "./chat-send-session-binding.js";
import {
  assertAdoptedChatSendSessionSettings,
  SESSION_SETTINGS_CHANGED_MESSAGE,
} from "./chat-send-session-settings.js";

const created: SessionEntry = { sessionId: "created", updatedAt: 1, lifecycleRevision: "r1" };

const cases: Array<{
  name: string;
  entry: SessionEntry;
  expected: { expectedPermissionMode?: SessionEntry["permissionMode"] };
  adopted: boolean;
}> = [
  { name: "matching settings", entry: created, expected: {}, adopted: true },
  {
    name: "a saved permission mode",
    entry: { ...created, permissionMode: "workspace" },
    expected: {},
    adopted: false,
  },
  {
    name: "saved tool overrides",
    entry: { ...created, toolOverrides: { mcpServers: { github: false } } },
    expected: {},
    adopted: false,
  },
  {
    name: "a settings expectation the created session does not meet",
    entry: created,
    expected: { expectedPermissionMode: "full" },
    adopted: false,
  },
];

it.each(cases)(
  "a first chat.send admitted for an absent session adopts a concurrent creation with $name: $adopted",
  async ({ entry, expected, adopted }) => {
    const adoptConcurrentSessionCreation = vi.fn(async () => {});
    const options = createChatSendSessionInitialization({
      sessionKey: "agent:main:new-chat",
      agentId: "main",
      needsCreationBinding: true,
      assertAdoptedSessionSettings: (adoptedEntry) =>
        assertAdoptedChatSendSessionSettings({
          admitted: Object.freeze({ permissionMode: undefined, toolOverrides: undefined }),
          entry: adoptedEntry,
          expectedPermissionMode: expected.expectedPermissionMode,
          expectedToolOverrides: undefined,
        }),
      authorization: {
        assertCurrent: () => {},
        assertTargetCurrent: () => {},
        bindCreation: () => {},
        adoptConcurrentSessionCreation,
      },
      getSessionInitializationOptions: () => ({}),
    })();
    const adoption = options.adoptConcurrentSessionCreation!(entry);
    if (!adopted) {
      await expect(adoption).rejects.toThrow(SESSION_SETTINGS_CHANGED_MESSAGE);
      expect(adoptConcurrentSessionCreation).not.toHaveBeenCalled();
      return;
    }
    await adoption;
    expect(adoptConcurrentSessionCreation).toHaveBeenCalledWith({
      sessionKey: "agent:main:new-chat",
      agentId: "main",
      sessionId: "created",
      lifecycleRevision: "r1",
    });
  },
);
