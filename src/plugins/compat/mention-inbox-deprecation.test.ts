import { expect, it, vi } from "vitest";
import { PluginInstance } from "../plugin-instance.js";
import { warnMentionInboxDeprecation } from "./mention-inbox-deprecation.js";
import { listPluginCompatRecords } from "./registry.js";

const methods = [
  "list",
  "dismiss",
  "recordCommittedInput",
  "invalidate",
  "validateRecipients",
] as const;

it("lists every deprecated Inbox method and its awaited replacement without a removal date", () => {
  const record = listPluginCompatRecords().find(
    ({ code }) => code === "mention-inbox-sync-persistence",
  );
  expect(record?.removalGate).toBe("stable-deprecation-period");
  expect(record?.removeAfter).toBeUndefined();
  const prefix = "GatewayRequestHandlerOptions.context.mentionInbox.";
  expect(record?.surfaces.filter((surface) => surface.startsWith(prefix)).toSorted()).toEqual(
    methods.map((method) => prefix + method).toSorted(),
  );
  for (const method of methods) {
    expect(record?.replacement).toContain(`mentionInbox.${method}Async(`);
  }
});

it("warns once per plugin and Inbox family, including after a plugin reload", async () => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const first = new PluginInstance("mention-compat-first");
  const second = new PluginInstance("mention-compat-second");
  const reloaded = new PluginInstance("mention-compat-first");
  try {
    first.run(() => {
      for (const method of methods) {
        warnMentionInboxDeprecation(method);
        warnMentionInboxDeprecation(method);
      }
    });
    second.run(() => {
      warnMentionInboxDeprecation("validateRecipients");
      warnMentionInboxDeprecation("list");
    });
    reloaded.run(() => {
      for (const method of methods) {
        warnMentionInboxDeprecation(method);
      }
    });
    expect(warning).toHaveBeenCalledTimes(2);
    for (const { plugin, method } of [
      { plugin: "mention-compat-first", method: "list" },
      { plugin: "mention-compat-second", method: "validateRecipients" },
    ]) {
      const calls = warning.mock.calls.filter(
        ([message]) =>
          String(message).includes(plugin) && String(message).includes(`mentionInbox.${method} `),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toContain(`mentionInbox.${method}Async`);
      expect(calls[0]?.[0]).toContain("validateRecipients still validates synchronously");
      expect(calls[0]?.[0]).toContain(
        "After the source message commits, await recordCommittedInputAsync",
      );
      expect(calls[0]?.[0]).toContain(
        "Removal requires an announced ordinary stable release window",
      );
      expect(calls[0]?.[1]).toMatchObject({
        code: "DEP_SESSION_PERSISTENCE",
        type: "DeprecationWarning",
      });
    }
  } finally {
    warning.mockRestore();
    await Promise.all([first.dispose(), second.dispose(), reloaded.dispose()]);
  }
});
