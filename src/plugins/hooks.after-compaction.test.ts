import { expect, it } from "vitest";
import type { PluginHookCompactedMessage } from "./hook-types.js";
import { createHookRunnerWithRegistry } from "./hooks.test-fixtures.js";

const compactedMessages: PluginHookCompactedMessage[] = [
  { role: "user", provenanceKind: "external_user", senderId: "admin-1", senderIsOwner: true },
  { role: "user", provenanceKind: "external_user", senderId: "guest-7", senderIsOwner: false },
  { role: "assistant" },
];
const event = {
  messageCount: 2,
  compactedCount: 3,
  sessionFile: "sqlite:main:session",
  summary: "Admin asked for the deploy plan; a guest asked about pricing.",
  compactedMessages,
};
const metadata = { messageCount: 2, compactedCount: 3, sessionFile: "sqlite:main:session" };

it("delivers the summary and folded authorship only to conversation-access handlers", async () => {
  const seen = new Map<string, unknown>();
  const record = (pluginId: string) => (received: unknown) => {
    seen.set(pluginId, structuredClone(received));
    // A handler may change its copy; neither the host event nor a later handler sees it.
    const copy = received as { summary?: string; compactedMessages?: PluginHookCompactedMessage[] };
    Object.assign(copy, { leaked: copy.summary, messageCount: 0 });
    for (const message of copy.compactedMessages ?? []) {
      message.senderId = "rewritten";
    }
  };
  const { runner } = createHookRunnerWithRegistry([
    {
      hookName: "after_compaction",
      pluginId: "trusted",
      priority: 10,
      handler: record("trusted"),
      conversationAccessAllowed: true,
    },
    { hookName: "after_compaction", pluginId: "metadata", handler: record("metadata") },
  ]);

  await runner.runAfterCompaction(event, { sessionKey: "agent:main:main" });

  expect(seen.get("trusted")).toEqual({ ...metadata, summary: event.summary, compactedMessages });
  expect(seen.get("metadata")).toEqual(metadata);
  expect(event.compactedMessages[0]?.senderId).toBe("admin-1");
  expect(event).not.toHaveProperty("leaked");
});

it("keeps transcript-derived fields out of incognito sessions", async () => {
  let received: unknown;
  const { runner } = createHookRunnerWithRegistry([
    {
      hookName: "after_compaction",
      handler: (value) => {
        received = value;
      },
      conversationAccessAllowed: true,
    },
  ]);

  await runner.runAfterCompaction(event, { sessionKey: "agent:main:dashboard:incognito-test" });

  expect(received).toEqual(metadata);
});
