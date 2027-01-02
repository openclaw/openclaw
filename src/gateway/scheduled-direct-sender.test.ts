import { expect, it, onTestFinished, vi } from "vitest";
import * as agentLifecycle from "../agents/agent-lifecycle-registry.js";
import {
  captureSessionEventTargetForHost,
  prepareSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-target.js";
import type { ChannelSecurityDmPolicy } from "../channels/plugins/types.core.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { normalizeCronAuthenticatedChannelRequester } from "../cron/tools-allow-provenance.js";
import { writeChannelPairingStateSnapshot } from "../pairing/pairing-store-sqlite.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import { OperatorRefusalError } from "./operator-refusal.js";

type Account = Partial<ChannelSecurityDmPolicy> & {
  enabled?: boolean;
  offline?: boolean;
  config?: { direct: Record<string, Account> };
  paired?: string[];
};
type Case = {
  accounts?: Record<string, Account>;
  chatType?: string;
  loaded?: boolean;
  senderId?: string;
};

const classifyEntryAuthentication = (entry: string) =>
  /^(<@|user:T1\/)?U\d/i.test(entry) ? ("asserted" as const) : ("mutable" as const);
const listed = (...allowFrom: string[]): Account => ({ policy: "allowlist", allowFrom });

async function admit(
  { accounts = {}, chatType = "direct", loaded = true, senderId = "123" }: Case,
  run: (
    requester: Parameters<typeof admitScheduledRequesterGrant>[2],
    start: () => Promise<string>,
  ) => Promise<void>,
) {
  onTestFinished(clearRuntimeConfigSnapshot);
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    setRuntimeConfigSnapshot({});
    writeChannelPairingStateSnapshot("telegram", {
      version: 1,
      requests: [],
      allowFrom: Object.fromEntries(
        Object.entries(accounts).map(([id, { paired = [] }]) => [id, paired]),
      ),
    });
    const plugin: ChannelPlugin<Account> = {
      ...createChannelTestPluginBase({ id: "telegram" }),
      config: {
        listAccountIds: () => Object.keys(accounts),
        resolveAccount: (_cfg, accountId) => accounts[accountId ?? "default"] ?? {},
      },
      security: {
        resolveDmPolicy: ({ account }) => {
          if (account.offline) {
            throw new Error("account offline");
          }
          return {
            policy: "pairing",
            allowFromPath: "channels.telegram.",
            approveHint: "",
            normalizeEntry: (entry) => entry.replace(/^telegram:/, ""),
            ...account,
          };
        },
      },
    };
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(
      createTestRegistry(loaded ? [{ pluginId: "telegram", source: "test", plugin }] : []),
      null,
      "default",
    );
    try {
      const sender = normalizeCronAuthenticatedChannelRequester({
        version: 1,
        channel: "telegram",
        accountId: "default",
        senderId,
        chatType,
      });
      if (!sender) {
        throw new Error("Expected a saved sender");
      }
      const requester = { kind: "channel", requester: sender } as const;
      await run(requester, () =>
        admitScheduledRequesterGrant({}, "main", requester).then(
          () => "runs",
          (error: unknown) => (error instanceof OperatorRefusalError ? error.refusal : "failed"),
        ),
      );
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  });
}

const blocked = { direct: { "123": { enabled: false }, "*": listed("123") } };
const stopped: Record<string, Case> = {
  "listed but blocked by the rule for their own chat": {
    accounts: { default: { ...listed("123"), config: blocked } },
  },
  "blocked while the bot is open to everyone": {
    accounts: { default: { policy: "open", config: blocked } },
  },
  "not on the list": { accounts: { default: listed("456") } },
  "another ID contains theirs": { accounts: { default: listed("91234") } },
  "old pairing after switching to a list": {
    accounts: { default: { ...listed("456"), paired: ["123"] } },
  },
  "empty list": { accounts: { default: listed() } },
  "pairing removed": { accounts: { default: { paired: ["456"] } } },
  "refused by both accounts": { accounts: { default: listed("456"), work: listed("789") } },
  "other account is switched off": {
    accounts: { default: listed("456"), work: { ...listed("123"), enabled: false } },
  },
  "verified ID that isn't a number": {
    senderId: "U1A",
    accounts: { default: { ...listed("U2B"), classifyEntryAuthentication } },
  },
};
const running: Record<string, Case> = {
  "blocked on this account but allowed on another": {
    accounts: { default: { policy: "open", config: blocked }, work: listed("123") },
  },
  "blocked on another account only": {
    accounts: { default: listed("123"), work: { policy: "open", config: blocked } },
  },
  listed: { accounts: { default: listed("456", "123") } },
  "listed with a prefix": { accounts: { default: listed("telegram:123") } },
  "listed as a phone number": { senderId: "123", accounts: { default: listed("+123") } },
  "allowed by a rule for their own chat": {
    accounts: { default: { ...listed("456"), config: { direct: { "123": listed("123") } } } },
  },
  "a rule for every direct chat": {
    accounts: { default: { ...listed("456"), config: { direct: { "*": listed("123") } } } },
  },
  "paired but not listed": { accounts: { default: { paired: ["123"] } } },
  "allowed on another account": { accounts: { default: listed("456"), work: listed("123") } },
  "open to everyone": { accounts: { default: { policy: "open" } } },
  "direct messages off": { accounts: { default: { policy: "disabled" } } },
  "star on the list": { accounts: { default: listed("*") } },
  "username on the list": { accounts: { default: listed("@maya") } },
  "access group on the list": { accounts: { default: listed("accessGroup:team") } },
  "verified ID in lower case": {
    senderId: "U1A",
    accounts: { default: { ...listed("u1a"), classifyEntryAuthentication } },
  },
  "verified ID as a mention": {
    senderId: "U1A",
    accounts: { default: { ...listed("<@U1A>"), classifyEntryAuthentication } },
  },
  "verified ID with its workspace": {
    senderId: "U1A",
    accounts: { default: { ...listed("user:T1/U1A"), classifyEntryAuthentication } },
  },
  "name on a list of verified IDs": {
    senderId: "U1A",
    accounts: { default: { ...listed("maya"), classifyEntryAuthentication } },
  },
  "ID that can't be compared": {
    senderId: "uuid:1a",
    accounts: { default: listed("456") },
  },
  "account can't answer": { accounts: { default: { offline: true } } },
  "another account can't answer": {
    accounts: { default: listed("456"), work: { offline: true } },
  },
  "account switched off": { accounts: { default: { ...listed("456"), enabled: false } } },
  "saved account removed": { accounts: { work: listed("456") } },
  "channel not loaded": { loaded: false },
  "created in a group": { chatType: "group", accounts: { default: listed("456") } },
  "saved without a kind of chat": { chatType: "", accounts: { default: listed("456") } },
};

it.each(Object.entries(stopped))("doesn't start for a direct sender: %s", (_name, input) =>
  admit(input, async (_requester, start) => {
    expect(await start()).toBe("channel-access-ended");
  }),
);

it.each(Object.entries(running))("starts for a sender: %s", (_name, input) =>
  admit(input, async (_requester, start) => {
    expect(await start()).toBe("runs");
  }),
);

it("starts again once the sender may write again", async () => {
  const account = listed("456");
  await admit({ accounts: { default: account } }, async (_requester, start) => {
    expect(await start()).toBe("channel-access-ended");
    account.allowFrom = ["456", "123"];
    expect(await start()).toBe("runs");
  });
});

it.each([
  ["removed", "456", "channel"],
  ["still allowed", "123", undefined],
] as const)("decides a reminder in an existing chat: %s", (_name, entry, refused) =>
  admit({ accounts: { default: listed(entry) } }, async (requester) => {
    const sessionKey = "agent:main:main";
    using _ = vi.spyOn(agentLifecycle, "prepareAgentDeletionBlocked").mockReturnValue(() => false);
    await replaceSessionEntry({ sessionKey }, { sessionId: "reminder", updatedAt: 1 });
    const target = await captureSessionEventTargetForHost("main", sessionKey, {
      scheduledRequester: requester,
    });
    const prepared = prepareSessionEventTargetForHost(target, { scheduledRun: true });
    if (refused) {
      await expect(prepared).rejects.toThrow("no longer has access to this channel");
    } else {
      (await prepared).release();
    }
  }),
);
