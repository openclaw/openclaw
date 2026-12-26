import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { assertAdoptedChatSendSessionSettings } from "./chat-send-session-settings.js";

const cases: Array<{
  name: string;
  entry: Pick<SessionEntry, "permissionMode" | "toolOverrides">;
  expectedPermissionMode?: SessionEntry["permissionMode"];
  adopted: boolean;
}> = [
  { name: "no saved settings", entry: {}, adopted: true },
  { name: "a saved permission mode", entry: { permissionMode: "workspace" }, adopted: false },
  {
    name: "saved tool overrides",
    entry: { toolOverrides: { mcpServers: { github: false } } },
    adopted: false,
  },
  {
    name: "a settings expectation it does not meet",
    entry: {},
    expectedPermissionMode: "full",
    adopted: false,
  },
];

it.each(cases)(
  "a chat.send admitted with an absent session's settings adopts an entry with $name: $adopted",
  ({ entry, expectedPermissionMode, adopted }) => {
    const check = () =>
      assertAdoptedChatSendSessionSettings({
        admitted: Object.freeze({ permissionMode: undefined, toolOverrides: undefined }),
        entry,
        expectedPermissionMode,
        expectedToolOverrides: undefined,
      });
    if (adopted) {
      expect(check).not.toThrow();
    } else {
      expect(check).toThrow(
        "This chat already has its own permission settings. Send the message again.",
      );
    }
  },
);
