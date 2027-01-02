import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type { CronConfig } from "../config/types.cron.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { assertValidCronUpdatePatch } from "../gateway/server-methods/cron-input-validation.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { resolveCronReportDestination } from "./delivery-preview.js";
import {
  cronTestDeps,
  cronTestInput,
  cronTestJob,
} from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { resolveCronRequesterExecutionRevision } from "./service/jobs-tool-policy.js";
import type { CronServiceDeps } from "./service/state.js";
import { loadCronStore, saveCronStore } from "./store.js";
import type { CronDelivery, CronJobCreate, CronJobPatch, CronStoredJob } from "./types.js";

const { makeStorePath } = setupCronServiceSuite();

beforeEach(() => {
  setActivePluginRegistry(
    createTestRegistry(
      [["telegram", "tg"], ["slack"]].map(([id, ...aliases]) => {
        const channelId = expectDefined(id, "channel id");
        const plugin = expectDefined(getLoadedChannelPlugin(channelId), "channel fixture");
        return {
          pluginId: channelId,
          source: "test",
          plugin: {
            ...plugin,
            messaging: { ...plugin.messaging, targetPrefixes: [channelId, ...aliases] },
          },
        };
      }),
    ),
  );
});

afterEach(resetPluginRuntimeStateForTest);
const a = "-1001111111111";
const b = "-1002222222222";
const c = "-1003333333333";
const primary = { mode: "announce", channel: "telegram", to: a, threadId: 33 } as const;
const move = { delivery: { channel: "telegram", to: b, threadId: 77 } };
const topic = { after: 1, threadId: 41 };
const owned = { owner: { sessionKey: "agent:main:owner" } };
const slack = { mode: "announce", channel: "slack", to: "channel:C123" } as const;
const account = { accountId: "slack-alerts" };
const alertAccount = { ...owned, delivery: slack, failureAlert: { after: 1, ...account } };
const nestedAccount = { ...owned, delivery: { ...slack, failureDestination: account } };
const inherited = { delivery: primary, failureAlert: topic };
const nested = { ...primary, failureDestination: { threadId: 41 } };
const notify = "https://example.test/notify";
const nestedWebhook = { ...primary, failureDestination: { mode: "webhook", to: notify } } as const;
const nestedChat = { mode: "announce", to: b, threadId: 55 } as const;
const nestedSlack = { ...primary, failureDestination: { ...slack, ...account } };
const inheritedWebhook = {
  agentId: "old",
  delivery: { ...primary, failureDestination: { to: notify } },
};
const failureRoutes = {
  agents: {
    old: { failureAlert: { mode: "webhook" } },
    next: { failureAlert: { channel: "telegram", to: b, threadId: 55 } },
  },
} satisfies CronConfig;
const scoped = {
  agents: {
    old: { delivery: { channel: "telegram", to: b, threadId: 55 } },
    next: { delivery: { channel: "telegram", to: a, threadId: 77 } },
  },
};
const clear = { to: null, channel: null };
type TopicCase = {
  name: string;
  initial: Partial<CronJobCreate>;
  patch: CronJobPatch;
  followUp?: {
    mode: "none" | "announce" | "webhook";
    threadId?: number;
    patch: CronJobPatch;
    config?: CronConfig;
  };
  config?: CronConfig;
  configuredChannels?: boolean;
  expected: { to: string; threadId?: number; accountId?: string } | "repair" | "disabled";
  destination?: NonNullable<CronStoredJob["delivery"]>["failureDestination"];
  alertDestination?: CronStoredJob["failureAlert"];
  marker?: boolean;
};

function snapshotConfig(cronConfig: CronConfig): OpenClawConfig {
  return {
    cron: cronConfig,
    channels: {
      telegram: {
        botToken: "test-telegram-token",
        accounts: {
          default: { botToken: "test-default-token" },
          "report-account": { botToken: "test-report-token" },
          "shared-account": { botToken: "test-shared-token" },
        },
      },
      slack: { botToken: "test-slack-token", appToken: "test-slack-app-token" },
    },
  };
}

const cases: TopicCase[] = [
  {
    name: "ownerless nested announcement follows the report topic after an account change",
    initial: { delivery: { ...slack, failureDestination: { mode: "announce", ...account } } },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "a nested destination switches the account's channel",
    initial: {
      ...alertAccount,
      delivery: { ...slack, failureDestination: { channel: "slack", to: "channel:C456" } },
    },
    patch: { delivery: { failureDestination: { channel: "telegram", to: c } } },
    expected: { to: c },
  },
  {
    name: "changing the agent switches the default report channel",
    initial: { ...alertAccount, agentId: "old", delivery: { mode: "announce" } },
    patch: { agentId: "next" },
    config: {
      agents: {
        old: { delivery: { channel: "slack", to: "channel:C123" } },
        next: scoped.agents.next,
      },
    },
    expected: { to: a, threadId: 77 },
  },
  {
    name: "owned account-only alert inherits the new topic",
    initial: alertAccount,
    patch: move,
    marker: true,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "owned account-only destination inherits the new topic",
    initial: nestedAccount,
    patch: move,
    marker: true,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "direct alert follows another move after losing its account",
    initial: alertAccount,
    patch: move,
    followUp: { mode: "announce", patch: { delivery: { to: c, threadId: 99 } } },
    expected: { to: c, threadId: 99 },
  },
  {
    name: "direct destination follows a topic change in the new chat",
    initial: nestedAccount,
    patch: move,
    followUp: { mode: "announce", patch: { delivery: { threadId: 88 } } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "muted channel move clears the inherited account before resuming",
    initial: { ...alertAccount, delivery: { ...slack, mode: "none" } },
    patch: move,
    followUp: { mode: "none", patch: { delivery: { mode: "announce" } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "explicit alert account on the new channel",
    initial: alertAccount,
    patch: { ...move, failureAlert: account },
    expected: { to: b, ...account },
  },
  {
    name: "same-channel move retains the account",
    initial: nestedAccount,
    patch: { delivery: { to: "channel:C456" } },
    expected: { to: "channel:C456", ...account },
  },
  {
    name: "independent alert stays on Slack",
    initial: {
      ...alertAccount,
      failureAlert: { ...account, after: 1, channel: "slack", to: "channel:C456" },
    },
    patch: move,
    expected: { to: "channel:C456", ...account },
  },
  {
    name: "unknown previous channel keeps the account",
    initial: { ...alertAccount, delivery: { mode: "announce", channel: "last" } },
    patch: move,
    expected: { to: b, ...account },
  },
  { name: "chat move", initial: inherited, patch: move, expected: { to: b, threadId: 77 } },
  {
    name: "session and clear restore the same chat via new agent defaults",
    initial: { ...inherited, sessionKey: "agent:old:report" },
    patch: { sessionKey: "agent:next:report", delivery: clear },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent and clear restore the same chat via new agent defaults",
    initial: { ...inherited, agentId: "old" },
    patch: { agentId: "next", delivery: clear },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent and recipient change from the old default to the same chat",
    initial: { agentId: "next", delivery: { mode: "announce" }, failureAlert: topic },
    patch: { agentId: "old", delivery: { ...primary, threadId: 77 } },
    config: scoped,
    expected: { to: a, threadId: 41 },
  },
  {
    name: "agent alone selects a different default chat",
    initial: { agentId: "next", delivery: { mode: "announce" }, failureAlert: topic },
    patch: { agentId: "old" },
    config: scoped,
    expected: { to: b, threadId: 55 },
  },
  {
    name: "thread-only failure destination",
    initial: { delivery: nested },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "move with job alerts disabled, then enable them",
    initial: { delivery: nested, failureAlert: false },
    patch: move,
    followUp: { mode: "announce", patch: { failureAlert: { after: 1 } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "move with global alerts disabled, then enable the job alert",
    initial: { delivery: nested },
    config: { failureAlert: { enabled: false } },
    patch: move,
    followUp: { mode: "announce", patch: { failureAlert: { after: 1 } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "thread-only destination with explicit replacement",
    initial: { delivery: nested },
    patch: { delivery: { ...move.delivery, failureDestination: { threadId: 88 } } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "implicit last chat",
    initial: { delivery: { mode: "announce", channel: "last" }, failureAlert: topic },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "channel without a recipient",
    initial: { delivery: { mode: "announce", channel: "telegram" }, failureAlert: topic },
    patch: move,
    expected: { to: b, threadId: 77 },
  },
  {
    name: "enable announcements after none",
    initial: { delivery: { mode: "none" }, failureAlert: topic },
    patch: { delivery: { mode: "announce", ...move.delivery } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "enable announcements in the same chat",
    initial: { delivery: { ...primary, mode: "none" }, failureAlert: topic },
    patch: { delivery: { mode: "announce" } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "move while announcements are off, then enable them",
    initial: { delivery: { ...primary, mode: "none" }, failureAlert: topic },
    patch: move,
    followUp: { mode: "none", threadId: 77, patch: { delivery: { mode: "announce" } } },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "switch failure alerts from a webhook to the report chat",
    initial: {
      delivery: primary,
      failureAlert: { mode: "webhook", to: "https://example.invalid/notify" },
    },
    patch: { failureAlert: { mode: "announce" } },
    expected: primary,
  },
  {
    name: "switch an inherited webhook to the report chat",
    initial: { delivery: primary, failureAlert: { to: "https://example.invalid/notify" } },
    config: { failureAlert: { mode: "webhook" } },
    patch: { failureAlert: { mode: "announce" } },
    expected: primary,
  },
  {
    name: "discard stale Slack selectors when only the job alert supplied a webhook URL",
    initial: { delivery: primary, failureAlert: { to: notify } },
    config: { failureAlert: { mode: "webhook", channel: "slack", threadId: 41 } },
    patch: { failureAlert: { mode: "announce" } },
    expected: primary,
    destination: { channel: undefined, threadId: undefined },
    alertDestination: { mode: "announce" },
  },
  {
    name: "switch an inherited webhook to a topic in the report chat",
    initial: { delivery: primary },
    config: { failureAlert: { mode: "webhook", to: "https://example.invalid/notify" } },
    patch: { failureAlert: { mode: "announce", threadId: 41 } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "switch a nested failure destination from a webhook to the report chat",
    initial: { delivery: nestedWebhook },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "switch an inherited nested webhook to the report chat",
    initial: { delivery: { ...primary, failureDestination: { to: notify } } },
    config: { failureAlert: { mode: "webhook" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
    destination: { mode: "announce" },
  },
  {
    name: "drop the job webhook topic after removing its only implicit nested URL",
    initial: {
      delivery: { ...primary, failureDestination: { to: notify } },
      failureAlert: { mode: "webhook", threadId: 41 },
    },
    config: { failureAlert: { mode: "webhook" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
    destination: { mode: "announce" },
    alertDestination: { mode: "webhook" },
  },
  {
    name: "edit the nested topic while failure alerts are disabled for the job",
    initial: {
      delivery: { ...primary, failureDestination: { mode: "announce", threadId: 41 } },
      failureAlert: false,
    },
    patch: { delivery: { failureDestination: { threadId: 88 } } },
    expected: "disabled",
    destination: { mode: "announce", threadId: 88 },
  },
  {
    name: "edit the nested topic while failure alerts are disabled globally",
    initial: { delivery: { ...primary, failureDestination: { mode: "announce", threadId: 41 } } },
    config: { failureAlert: { enabled: false } },
    patch: { delivery: { failureDestination: { threadId: 88 } } },
    expected: "disabled",
    destination: { mode: "announce", threadId: 88 },
  },
  {
    name: "pin a still-valid inherited webhook after its default changes to announce",
    initial: { delivery: { ...primary, failureDestination: { to: notify } } },
    config: { failureAlert: { mode: "announce" } },
    patch: { delivery: { failureDestination: { mode: "webhook" } } },
    expected: { to: notify },
    destination: nestedWebhook.failureDestination,
  },
  {
    name: "prefer the default report topic over the global webhook after switching to chat",
    configuredChannels: true,
    initial: {
      delivery: { mode: "announce", failureDestination: nestedWebhook.failureDestination },
    },
    config: {
      delivery: { channel: "telegram", to: a, threadId: 33 },
      failureAlert: { mode: "webhook", to: "https://example.test/global" },
    },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { ...primary, accountId: "default" },
    destination: { ...primary, accountId: "default" },
  },
  {
    name: "inherit the webhook URL when a job alert keeps its former chat channel",
    initial: {
      delivery: primary,
      failureAlert: { mode: "announce", channel: "telegram", to: b, threadId: 55 },
    },
    config: { failureAlert: { mode: "webhook", to: notify } },
    patch: { failureAlert: { mode: "webhook" } },
    expected: { to: notify },
  },
  {
    name: "keep the job-level webhook's configured URL after switching the nested destination to chat",
    initial: { delivery: nestedWebhook, failureAlert: { mode: "webhook" } },
    config: { failureAlert: { mode: "webhook", to: "https://example.test/global" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: "https://example.test/global" },
  },
  {
    name: "keep a job-level failure webhook ahead of an announcement using the report default",
    initial: {
      delivery: { mode: "announce", failureDestination: nestedWebhook.failureDestination },
      failureAlert: { mode: "webhook", to: "https://example.test/job" },
    },
    config: { delivery: { channel: "telegram", to: a, threadId: 33 } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: "https://example.test/job" },
  },
  {
    name: "inherit the new agent's failure route after leaving a nested webhook",
    initial: inheritedWebhook,
    config: failureRoutes,
    patch: { agentId: "next", delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: b, threadId: 55 },
    destination: { mode: "announce" },
  },
  {
    name: "inherit the failure chat when only the agent changes transport",
    initial: inheritedWebhook,
    config: failureRoutes,
    patch: { agentId: "next" },
    expected: { to: b, threadId: 55 },
    destination: {},
  },
  {
    name: "keep a pinned failure webhook when the primary webhook becomes identical on an agent move",
    initial: {
      agentId: "old",
      delivery: { mode: "webhook", to: "https://example.test/primary" },
      failureAlert: { to: notify },
    },
    config: {
      agents: {
        old: { failureAlert: { mode: "webhook", to: "https://example.test/default" } },
        next: { failureAlert: { mode: "webhook", to: "https://example.test/next" } },
      },
    },
    patch: { agentId: "next", delivery: { to: notify } },
    expected: "disabled",
    alertDestination: { to: notify },
  },
  {
    name: "clear a job-level webhook recipient when its inherited nested transport becomes chat",
    initial: { delivery: nestedWebhook, failureAlert: { to: "https://example.test/job" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
    alertDestination: {},
  },
  {
    name: "keep an explicit job recipient when its inherited nested transport becomes chat",
    initial: { delivery: nestedWebhook, failureAlert: { to: "https://example.test/job" } },
    patch: {
      delivery: { failureDestination: { mode: "announce" } },
      failureAlert: { to: c, threadId: 88 },
    },
    expected: { to: c, threadId: 88 },
    alertDestination: { to: c, threadId: 88 },
  },
  {
    name: "preserve a saved nested account clear across an inherited transport change",
    initial: {
      agentId: "old",
      delivery: { ...primary, failureDestination: { to: notify, accountId: undefined } },
    },
    config: {
      agents: {
        old: failureRoutes.agents.old,
        next: {
          failureAlert: { ...failureRoutes.agents.next.failureAlert, accountId: "chat-default" },
        },
      },
    },
    patch: { agentId: "next" },
    expected: { to: b },
    destination: { accountId: undefined },
  },
  {
    name: "clear the old webhook account on a prefixed-recipient nested switch",
    initial: {
      agentId: "old",
      delivery: { ...primary, failureDestination: { to: notify, accountId: "webhook-account" } },
    },
    config: failureRoutes,
    patch: { delivery: { failureDestination: { to: "telegram:-1003333333333" } } },
    expected: { to: "telegram:-1003333333333" },
    destination: { to: "telegram:-1003333333333" },
  },
  {
    name: "keep a replacement account on a prefixed-recipient nested switch",
    initial: {
      agentId: "old",
      delivery: { ...primary, failureDestination: { to: notify, accountId: "webhook-account" } },
    },
    config: failureRoutes,
    patch: {
      delivery: {
        failureDestination: { to: "telegram:-1003333333333", accountId: "chat-account" },
      },
    },
    expected: { to: "telegram:-1003333333333", accountId: "chat-account" },
    destination: { to: "telegram:-1003333333333", accountId: "chat-account" },
  },
  {
    name: "preserve an explicit topic clear when the mode switch removes the webhook URL",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { ...nestedWebhook.failureDestination, threadId: undefined },
      },
    },
    config: { failureAlert: { channel: "telegram", to: b, threadId: 55 } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: b },
    destination: { mode: "announce", threadId: undefined },
    marker: true,
  },
  {
    name: "preserve a saved nested account clear when explicitly leaving webhook mode",
    initial: {
      delivery: {
        ...primary,
        failureDestination: { ...nestedWebhook.failureDestination, accountId: undefined },
      },
    },
    config: { failureAlert: { channel: "telegram", to: b, accountId: "chat-default" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: b },
    destination: { mode: "announce", accountId: undefined },
  },
  {
    name: "clear the job webhook account when its agent switches to chat",
    initial: {
      agentId: "old",
      delivery: primary,
      failureAlert: { to: notify, accountId: "webhook-account" },
    },
    config: failureRoutes,
    patch: { agentId: "next" },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "clear a job webhook account even when its URL was inherited",
    initial: { agentId: "old", delivery: primary, failureAlert: { accountId: "webhook-account" } },
    config: {
      agents: {
        old: { failureAlert: { mode: "webhook", to: notify } },
        next: failureRoutes.agents.next,
      },
    },
    patch: { agentId: "next" },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "keep an explicit replacement job account on an agent transport change",
    initial: {
      agentId: "old",
      delivery: primary,
      failureAlert: { to: notify, accountId: "webhook-account" },
    },
    config: failureRoutes,
    patch: { agentId: "next", failureAlert: { accountId: "chat-account" } },
    expected: { to: b, accountId: "chat-account" },
  },
  {
    name: "inherit the failure chat when an agent move changes the job alert transport",
    initial: { agentId: "old", delivery: primary, failureAlert: { to: notify, threadId: 41 } },
    config: failureRoutes,
    patch: { agentId: "next" },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "retain a valid job webhook URL when the new agent selects webhook mode",
    initial: { agentId: "old", delivery: primary, failureAlert: { to: notify } },
    config: {
      agents: {
        old: { failureAlert: { mode: "announce", channel: "telegram", to: b } },
        next: { failureAlert: { mode: "webhook", to: "https://example.test/default" } },
      },
    },
    patch: { agentId: "next" },
    expected: { to: notify },
  },
  {
    name: "retain a valid job webhook URL when the new session agent selects webhook mode",
    initial: { sessionKey: "agent:old:report", delivery: primary, failureAlert: { to: notify } },
    config: {
      agents: {
        old: { failureAlert: { mode: "announce", channel: "telegram", to: b } },
        next: { failureAlert: { mode: "webhook", to: "https://example.test/default" } },
      },
    },
    patch: { sessionKey: "agent:next:report" },
    expected: { to: notify },
  },
  {
    name: "inherit the failure chat when a session-agent move changes the job alert transport",
    initial: { sessionKey: "agent:old:report", delivery: primary, failureAlert: { to: notify } },
    config: failureRoutes,
    patch: { sessionKey: "agent:next:report" },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "keep an explicit job-alert replacement on an agent transport change",
    initial: { agentId: "old", delivery: primary, failureAlert: { to: notify } },
    config: failureRoutes,
    patch: { agentId: "next", failureAlert: { to: c, threadId: 88 } },
    expected: { to: c, threadId: 88 },
  },
  {
    name: "inherit the failure chat when only the session agent changes transport",
    initial: { delivery: inheritedWebhook.delivery, sessionKey: "agent:old:report" },
    config: failureRoutes,
    patch: { sessionKey: "agent:next:report" },
    expected: { to: b, threadId: 55 },
    destination: {},
  },
  {
    name: "keep an explicit failure mode during an agent-only move",
    initial: { agentId: "old", delivery: nestedWebhook },
    config: failureRoutes,
    patch: { agentId: "next" },
    expected: { to: notify },
    destination: nestedWebhook.failureDestination,
  },
  {
    name: "return to the report chat after a Slack failure route takes a webhook detour",
    initial: { delivery: nestedSlack },
    patch: { delivery: { failureDestination: nestedWebhook.failureDestination } },
    followUp: {
      mode: "announce",
      patch: { delivery: { failureDestination: { mode: "announce" } } },
    },
    expected: primary,
    destination: { mode: "announce" },
  },
  {
    name: "replace a webhook with a prefixed chat despite the old Slack channel",
    initial: { delivery: nestedSlack },
    patch: { delivery: { failureDestination: nestedWebhook.failureDestination } },
    followUp: {
      mode: "announce",
      patch: {
        delivery: { failureDestination: { mode: "announce", to: "telegram:-1003333333333" } },
      },
    },
    expected: { to: "telegram:-1003333333333" },
    destination: { mode: "announce", to: "telegram:-1003333333333" },
  },
  {
    name: "keep explicitly selected Slack fields on the return from a webhook",
    initial: { delivery: nestedSlack },
    patch: { delivery: { failureDestination: nestedWebhook.failureDestination } },
    followUp: {
      mode: "announce",
      patch: { delivery: { failureDestination: { ...slack, ...account } } },
    },
    expected: { to: "channel:C123", ...account },
    destination: { ...slack, ...account },
  },
  {
    name: "clear the recipient instead of inheriting the new agent's failure chat",
    initial: inheritedWebhook,
    config: failureRoutes,
    patch: { agentId: "next", delivery: { failureDestination: { mode: "announce", to: null } } },
    expected: { to: a },
  },
  {
    name: "replace the inherited webhook with an explicit chat and topic on an agent move",
    initial: inheritedWebhook,
    config: failureRoutes,
    patch: {
      agentId: "next",
      delivery: { failureDestination: { mode: "announce", to: c, threadId: 88 } },
    },
    expected: { to: c, threadId: 88 },
  },
  {
    name: "remove a chat channel while moving between agents without changing transport",
    initial: {
      agentId: "old",
      delivery: { ...primary, failureDestination: { channel: "telegram", to: c, threadId: 88 } },
    },
    config: failureRoutes,
    patch: { agentId: "next", delivery: { failureDestination: { channel: null } } },
    expected: { to: c, threadId: 88 },
  },
  {
    name: "clear the primary account before snapshotting a simultaneous report and failure switch",
    configuredChannels: true,
    initial: {
      delivery: {
        ...slack,
        accountId: "shared-account",
        failureDestination: nestedWebhook.failureDestination,
      },
    },
    config: { failureAlert: { mode: "webhook", channel: "slack" } },
    patch: {
      delivery: {
        channel: "telegram",
        to: a,
        threadId: 33,
        failureDestination: { mode: "announce" },
      },
    },
    expected: { ...primary, accountId: "default" },
  },
  ...[true, false].map((alreadyChat): TopicCase => ({
    name: alreadyChat
      ? "keep an already-announcing job route following its report after a nested mode resend"
      : "follow the report when the same edit selects a job-level chat topic",
    initial: {
      delivery: {
        mode: "announce",
        failureDestination: alreadyChat ? { mode: "announce" } : nestedWebhook.failureDestination,
      },
      ...(alreadyChat ? { failureAlert: { mode: "announce", threadId: 77 } } : {}),
    },
    config: {
      delivery: { channel: "telegram", to: a, threadId: 33 },
      failureAlert: { mode: "webhook", to: notify },
    },
    patch: {
      delivery: { failureDestination: { mode: "announce" } },
      ...(!alreadyChat ? { failureAlert: { mode: "announce", threadId: 77 } } : {}),
    },
    followUp: {
      mode: "announce",
      threadId: 77,
      config: { delivery: { channel: "telegram", to: b, threadId: 55 } },
      patch: { description: "Changed report default" },
    },
    expected: { to: b, threadId: 77 },
    destination: { mode: "announce" },
  })),
  {
    name: "ignore a webhook topic when its last URL is removed",
    configuredChannels: true,
    initial: { delivery: nestedWebhook },
    config: { failureAlert: { mode: "webhook", threadId: 41 } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { ...primary, accountId: "default" },
  },
  {
    name: "keep the active chat topic when clearing a URL-less job webhook mode",
    initial: {
      delivery: primary,
      failureAlert: {
        mode: "webhook",
        channel: "telegram",
        threadId: 41,
        accountId: "unused-webhook-account",
      },
    },
    patch: { failureAlert: { mode: "announce" } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "keep a replacement account when clearing a URL-less job webhook mode",
    initial: {
      delivery: primary,
      failureAlert: {
        mode: "webhook",
        channel: "telegram",
        threadId: 41,
        accountId: "unused-webhook-account",
      },
    },
    patch: { failureAlert: { mode: "announce", accountId: "chat-account" } },
    expected: { to: a, threadId: 41, accountId: "chat-account" },
  },
  {
    name: "keep a URL-less webhook's existing chat fallback on an unrelated edit",
    initial: { delivery: primary },
    config: { failureAlert: { mode: "webhook", channel: "telegram", threadId: 41 } },
    patch: { description: "Unrelated edit" },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "keep a higher-priority job chat when its nested webhook switches without a report recipient",
    initial: {
      sessionKey: "agent:main:telegram:direct:123",
      delivery: {
        mode: "announce",
        channel: "last",
        failureDestination: nestedWebhook.failureDestination,
      },
      failureAlert: { channel: "telegram", to: b, threadId: 55 },
    },
    config: { failureAlert: { mode: "webhook", to: notify } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "keep a higher-priority job webhook when its nested route switches without a report recipient",
    initial: {
      sessionKey: "agent:main:telegram:direct:123",
      delivery: {
        mode: "announce",
        channel: "last",
        failureDestination: nestedWebhook.failureDestination,
      },
      failureAlert: { mode: "webhook", to: "https://example.test/job" },
    },
    config: { failureAlert: { mode: "webhook", to: notify } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: "https://example.test/job" },
  },
  ...[undefined, { mode: "webhook" } as const].map((failureAlert): TopicCase => ({
    name: failureAlert
      ? "discard stale selectors when a job-level webhook loses its nested URL"
      : "discard an unroutable webhook channel after switching the only URL to chat",
    configuredChannels: true,
    initial: { delivery: nestedWebhook, failureAlert },
    config: { failureAlert: { mode: "webhook", channel: "slack", threadId: 41 } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { ...primary, accountId: "default" },
    destination: { ...primary, accountId: "default" },
  })),
  {
    name: "discard unusable webhook selectors beneath an already-announcing job alert",
    initial: { delivery: nestedWebhook, failureAlert: { mode: "announce" } },
    config: { failureAlert: { mode: "webhook", channel: "slack", threadId: 41 } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    followUp: { mode: "announce", patch: move },
    destination: { mode: "announce", channel: undefined, threadId: undefined },
    expected: { to: b, threadId: 77 },
  },
  {
    name: "save the report after clearing both the job webhook and the nested chat recipient",
    configuredChannels: true,
    initial: {
      delivery: {
        mode: "announce",
        failureDestination: { mode: "announce", to: "telegram:-1003333333333" },
      },
      failureAlert: { mode: "webhook", to: notify },
    },
    config: {
      delivery: { channel: "telegram", to: a, threadId: 33 },
      failureAlert: { mode: "webhook", to: "https://example.test/global" },
    },
    patch: { failureAlert: null, delivery: { failureDestination: { mode: "announce", to: null } } },
    destination: { ...primary, accountId: "default" },
    expected: { ...primary, accountId: "default" },
  },
  {
    name: "keep the selected report channel without the old webhook topic",
    initial: { delivery: nestedWebhook },
    config: { failureAlert: { mode: "webhook", channel: "telegram", threadId: 41 } },
    patch: { delivery: { failureDestination: { mode: "announce", channel: "telegram" } } },
    destination: { mode: "announce", channel: "telegram", threadId: undefined },
    expected: primary,
  },
  ...[true, false].map((clearRecipient): TopicCase => ({
    name: clearRecipient
      ? "leave a cleared recipient dynamic when removing the only webhook URL with reports muted"
      : "use the saved session when removing the only webhook URL with reports muted",
    initial: {
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:123",
      delivery: { ...nestedWebhook, mode: "none" },
    },
    config: { failureAlert: { mode: "webhook", channel: "slack" } },
    patch: {
      delivery: {
        failureDestination: { mode: "announce", ...(clearRecipient ? { to: null } : {}) },
      },
    },
    followUp: { mode: "none", patch: { delivery: { ...move.delivery, mode: "announce" } } },
    destination: {
      mode: "announce",
      ...(clearRecipient ? { to: undefined } : {}),
      channel: undefined,
    },
    expected: { to: b, threadId: 77 },
  })),
  {
    name: "keep an explicit chat replacement after discarding an unroutable webhook channel",
    initial: { delivery: nestedWebhook },
    config: { failureAlert: { mode: "webhook", channel: "slack", threadId: 41 } },
    patch: {
      delivery: { failureDestination: { mode: "announce", channel: "slack", to: "channel:C456" } },
    },
    expected: { to: "channel:C456" },
  },
  {
    name: "drop the nested topic when leaving an inherited webhook URL",
    initial: { delivery: nested },
    config: { failureAlert: { mode: "webhook", to: notify } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: primary,
  },
  {
    name: "switch a nested failure chat to a replacement webhook",
    initial: { delivery: { ...primary, failureDestination: nestedChat } },
    patch: { delivery: { failureDestination: nestedWebhook.failureDestination } },
    expected: { to: notify },
  },
  {
    name: "switch a nested webhook to an explicit chat and topic",
    initial: { delivery: nestedWebhook },
    patch: { delivery: { failureDestination: nestedChat } },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "keep an inherited announcement's recipient and topic when making its mode explicit",
    initial: { delivery: { ...primary, failureDestination: { to: b, threadId: 55 } } },
    config: { failureAlert: { mode: "announce" } },
    patch: { delivery: { failureDestination: { mode: "announce" } } },
    expected: { to: b, threadId: 55 },
  },
  {
    name: "switch to a webhook and back without retargeting the failure topic",
    initial: inherited,
    patch: { delivery: { mode: "webhook", to: "https://example.invalid/notify" } },
    followUp: {
      mode: "webhook",
      threadId: 41,
      patch: { delivery: { mode: "announce", ...move.delivery } },
    },
    expected: { to: b, threadId: 41 },
  },
  {
    name: "name a topicless chat for the first time",
    initial: { delivery: { mode: "announce", channel: "last" }, failureAlert: topic },
    patch: { delivery: { channel: "telegram", to: b } },
    expected: { to: b },
  },
  {
    name: "threshold only",
    initial: { delivery: primary, failureAlert: { ...topic, after: 2 } },
    patch: { failureAlert: { after: 1 } },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "name only",
    initial: inherited,
    patch: { name: "renamed" },
    expected: { to: a, threadId: 41 },
  },
  {
    name: "move again after clearing the inherited topic",
    initial: { ...owned, ...inherited },
    patch: { delivery: { to: b } },
    followUp: { mode: "announce", patch: { delivery: { to: c, threadId: 99 } } },
    expected: { to: c, threadId: 99 },
  },
  {
    name: "independent failure recipient",
    initial: { delivery: primary, failureAlert: { ...topic, channel: "telegram", to: c } },
    patch: move,
    expected: { to: c, threadId: 41 },
  },
  {
    name: "replacement alert topic",
    initial: inherited,
    patch: { ...move, failureAlert: { threadId: 88 } },
    expected: { to: b, threadId: 88 },
  },
  {
    name: "owned alert moved to a topicless chat",
    initial: { ...owned, ...inherited },
    patch: { delivery: { to: b } },
    expected: { to: b },
    marker: true,
  },
  {
    name: "owned nested alert moved to an encoded topic",
    initial: { ...owned, delivery: nested },
    patch: { delivery: { to: `${b}:topic:77` } },
    expected: { to: `${b}:topic:77` },
    marker: true,
  },
  {
    name: "policy-only owner",
    initial: { ...owned, delivery: primary, failureAlert: { after: 1 } },
    patch: move,
    expected: "repair",
    marker: false,
  },
  {
    name: "an ordinary owner clearing a destination topic does not select direct alerts",
    initial: { ...owned, delivery: primary, failureAlert: { after: 1 } },
    patch: { delivery: { failureDestination: { threadId: null } } },
    expected: "repair",
    marker: true,
  },
];

it.each(cases)("previews and reloads the failure route for $name", async (scenario) => {
  const { storePath } = await makeStorePath();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
  const repair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(async () => undefined);
  const cronConfig: CronConfig = { failureAlert: { enabled: true, after: 1 }, ...scenario.config };
  const cfg: OpenClawConfig = scenario.configuredChannels
    ? snapshotConfig(cronConfig)
    : { cron: cronConfig };
  const service = () =>
    new CronService(
      cronTestDeps({
        storePath,
        cronConfig,
        runIsolatedAgentJob: async () => ({ status: "error", error: "timeout" }),
        sendCronFailureAlert: send,
        resolveReportDestination: (job, plan) =>
          resolveCronReportDestination({ cfg, job, plan, defaultAgentId: "main" }),
        runCronFailureRepair: repair,
      }),
    );
  const cron = service();
  const update = async (currentJob: CronStoredJob, patch: CronJobPatch) => {
    const preview = await assertValidCronUpdatePatch({
      cfg,
      defaultAgentId: cron.getDefaultAgentId(),
      currentJob,
      patch: structuredClone(patch),
    });
    const saved = await cron.update(currentJob.id, structuredClone(patch));
    const stored = expectDefined(
      (await loadCronStore(storePath)).jobs.find((job) => job.id === currentJob.id),
      "persisted job",
    );
    const revision = resolveCronRequesterExecutionRevision(preview);
    expect.soft(resolveCronRequesterExecutionRevision(saved)).toBe(revision);
    expect.soft(resolveCronRequesterExecutionRevision(stored)).toBe(revision);
    return stored;
  };
  let stored: CronStoredJob;
  try {
    await cron.start();
    const job = await cron.add(cronTestInput(structuredClone(scenario.initial)));
    stored = await update(job, scenario.patch);
    if (scenario.followUp) {
      Object.assign(cronConfig, scenario.followUp.config);
      expect.soft(stored.delivery?.mode).toBe(scenario.followUp.mode);
      expect
        .soft(stored.failureAlert ? stored.failureAlert.threadId : undefined)
        .toBe(scenario.followUp.threadId);
      stored = await update(stored, scenario.followUp.patch);
    }
  } finally {
    cron.stop();
  }

  const resumed = service();
  try {
    await resumed.start();
    const job = expectDefined(await resumed.readJob(stored.id), "reloaded job");
    if (scenario.destination) {
      for (const entry of [stored, job]) {
        expect.soft(entry.delivery?.failureDestination).toStrictEqual(scenario.destination);
      }
    }
    expect
      .soft(resolveCronRequesterExecutionRevision(job))
      .toBe(resolveCronRequesterExecutionRevision(stored));
    if (scenario.alertDestination !== undefined) {
      for (const entry of [stored, job]) {
        expect.soft(entry.failureAlert).toStrictEqual(scenario.alertDestination);
      }
    }
    if (scenario.marker !== undefined) {
      for (const entry of [stored, job]) {
        const destination = entry.delivery?.failureDestination;
        expect.soft(Object.hasOwn(destination ?? {}, "threadId")).toBe(scenario.marker);
        expect.soft(destination?.threadId).toBeUndefined();
      }
    }
    await resumed.run(job.id, "force");
    if (scenario.expected === "disabled") {
      expect(repair).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } else if (scenario.expected === "repair") {
      expect(repair).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    } else {
      expect(repair).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      const alert = expectDefined(send.mock.calls[0]?.[0], "failure hook");
      expect(alert.to).toBe(scenario.expected.to);
      expect(alert.threadId).toBe(scenario.expected.threadId);
      expect(alert.accountId).toBe(scenario.expected.accountId);
      expect(
        (job.failureAlert && job.failureAlert.accountId) ??
          job.delivery?.failureDestination?.accountId,
      ).toBe(scenario.expected.accountId);
    }
  } finally {
    resumed.stop();
  }
});

it.each([
  [undefined, "update"],
  [{ channel: "last" }, "update"],
  [{ mode: "announce" }, "update"],
  [{ mode: "announce", to: undefined }, "clear"],
  [{ mode: "webhook", to: notify }, "redeclare"],
] as const)(
  "keeps the stored webhook for %j until explicitly selecting and saving the report chat",
  async (failureDestination, edit) => {
    const { storePath } = await makeStorePath();
    const report = { channel: "telegram", to: a, threadId: 1, accountId: "report-account" };
    const cronConfig: CronConfig = {
      delivery: report,
      failureAlert: { mode: "webhook", to: notify, after: 1, cooldownMs: 0 },
    };
    const cfg = snapshotConfig(cronConfig);
    const legacy = cronTestJob({
      id: "legacy-failure-route",
      declarationKey: "saved-failure-route",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      delivery: { mode: "announce", failureDestination },
    });
    await saveCronStore(storePath, { version: 1, jobs: [legacy] });
    const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
    let failure = 0;
    const service = () =>
      new CronService(
        cronTestDeps({
          storePath,
          cronConfig,
          defaultAgentId: "main",
          listConfiguredChannels: () => ["telegram", "slack"],
          runIsolatedAgentJob: async () => ({ status: "error", error: "failure " + ++failure }),
          sendCronFailureAlert: send,
          resolveReportDestination: (job, plan) =>
            resolveCronReportDestination({ cfg, job, plan, defaultAgentId: "main" }),
        }),
      );
    let cron = service();
    const run = async (expected: {
      mode: "webhook" | "announce";
      to: string;
      threadId?: number;
      accountId?: string;
    }) => {
      send.mockClear();
      await cron.run(legacy.id, "force");
      expect(send).toHaveBeenCalledTimes(1);
      const alert = expectDefined(send.mock.calls[0]?.[0], "captured failure");
      expect(alert).toMatchObject({ threadId: undefined, accountId: undefined, ...expected });
    };
    const restart = async () => {
      cron.stop();
      cron = service();
      await cron.start();
    };
    try {
      await cron.start();
      await run({ mode: "webhook", to: notify });
      await cron.update(legacy.id, { description: "Unrelated edit" });
      await restart();
      expect((await cron.readJob(legacy.id))?.delivery?.failureDestination).toStrictEqual(
        failureDestination,
      );
      await run({ mode: "webhook", to: notify });
      const patch = {
        delivery: {
          failureDestination: {
            mode: "announce" as const,
            ...(edit === "clear" ? { to: null } : {}),
          },
        },
      };
      const preview = await assertValidCronUpdatePatch({
        cfg,
        defaultAgentId: "main",
        currentJob: expectDefined(await cron.readJob(legacy.id), "current job"),
        patch,
      });
      const declared: CronDelivery = { mode: "announce", failureDestination: { mode: "announce" } };
      const redeclare = (delivery = declared, message = "test") =>
        cron.add(
          cronTestInput({
            agentId: "main",
            declarationKey: "saved-failure-route",
            schedule: legacy.schedule,
            payload: { kind: "agentTurn", message },
            delivery,
          }),
        );
      const saved = edit === "redeclare" ? await redeclare() : await cron.update(legacy.id, patch);
      expect(saved.id).toBe(legacy.id);
      expect(preview.delivery?.failureDestination).toStrictEqual({ mode: "announce", ...report });
      expect(saved.delivery?.failureDestination).toStrictEqual(
        preview.delivery?.failureDestination,
      );
      await restart();
      await run({ mode: "announce", ...report });
      cronConfig.delivery = {
        channel: "slack",
        to: "channel:C999",
        threadId: 88,
        accountId: "new-report-account",
      };
      if (edit === "redeclare") {
        cronConfig.failureAlert = {
          mode: "webhook",
          to: "https://example.test/changed",
          after: 1,
          cooldownMs: 0,
        };
      }
      await restart();
      expect((await cron.readJob(legacy.id))?.delivery?.failureDestination).toStrictEqual({
        mode: "announce",
        ...report,
      });
      await run({ mode: "announce", ...report });
      if (edit === "redeclare") {
        const pinned = expectDefined(await cron.readJob(legacy.id), "pinned job");
        expect(await redeclare()).toMatchObject({ id: legacy.id, updated: false });
        expect(await redeclare(declared, "New prompt")).toMatchObject({
          id: legacy.id,
          updated: true,
          payload: { message: "New prompt" },
          state: { lastRunAtMs: pinned.state.lastRunAtMs },
        });
        await restart();
        await run({ mode: "announce", ...report });
        cronConfig.failureAlert = { after: 1, cooldownMs: 0 };
        await restart();
        const before = expectDefined(
          await cron.readJob(legacy.id),
          "job before explicit declaration",
        );
        expect(await redeclare(declared, "New prompt")).toMatchObject({
          id: legacy.id,
          updated: false,
        });
        expect((await cron.readJob(legacy.id))?.delivery?.failureDestination).toStrictEqual({
          mode: "announce",
          ...report,
        });
        const changed = {
          ...declared,
          channel: "slack",
          to: "channel:C999",
          threadId: 88,
          accountId: "new-report-account",
        };
        expect(await redeclare(changed, "New prompt")).toMatchObject({
          id: legacy.id,
          updated: true,
          delivery: { failureDestination: { mode: "announce" } },
        });
        expect(await redeclare(changed, "New prompt")).toMatchObject({
          id: legacy.id,
          updated: false,
        });
        await restart();
        const after = expectDefined(await cron.readJob(legacy.id), "redeclared job");
        expect(after.delivery?.failureDestination).toStrictEqual({ mode: "announce" });
        expect(after.state.lastRunAtMs).toBe(before.state.lastRunAtMs);
        await run({
          mode: "announce",
          to: "channel:C999",
          threadId: 88,
          accountId: "new-report-account",
        });
      }
    } finally {
      cron.stop();
    }
  },
);

it("does not create report delivery when clearing an owned alert account", async () => {
  const { storePath } = await makeStorePath();
  const cronConfig = { failureAlert: { enabled: true, channel: "telegram" } };
  const cron = new CronService(cronTestDeps({ storePath, cronConfig }));
  try {
    await cron.start();
    const currentJob = await cron.add(
      cronTestInput({
        ...owned,
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Daily reminder" },
        failureAlert: { channel: "slack", ...account },
      }),
    );
    expect(currentJob.delivery).toBeUndefined();
    const patch = { failureAlert: { channel: null } };
    const preview = await assertValidCronUpdatePatch({
      cfg: { cron: cronConfig },
      currentJob,
      patch: structuredClone(patch),
    });
    expect.soft(preview.delivery).toBeUndefined();
    const saved = await cron.update(currentJob.id, patch);
    const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "persisted job");
    for (const job of [saved, stored]) {
      expect.soft(job.delivery).toBeUndefined();
      expect.soft(job.failureAlert).toEqual({});
      expect
        .soft(resolveCronRequesterExecutionRevision(job))
        .toBe(resolveCronRequesterExecutionRevision(preview));
    }
  } finally {
    cron.stop();
  }
});

const moved = { mode: "announce", ...move.delivery } as const;
const prefixedChat = {
  mode: "announce",
  channel: "last",
  to: "telegram:-1001111111111",
  accountId: "previous-account",
} as const;
const prefixedTopic = { ...prefixedChat, threadId: 41 };

it.each([
  ["an inherited topic", inherited, moved, {}, 77],
  ["an owned account-only alert", alertAccount, moved, {}, 77],
  [
    "a mode-only failure destination",
    alertAccount,
    { ...moved, failureDestination: { mode: "announce" } },
    {},
    77,
  ],
  [
    "a last-channel recipient and account that do not identify a saved chat",
    {
      delivery: {
        ...primary,
        failureDestination: {
          mode: "announce",
          channel: "last",
          to: a,
          accountId: "previous-account",
        },
      },
    },
    { ...moved, failureDestination: { mode: "announce" } },
    {},
    77,
  ],
  [
    "an explicitly redeclared provider-prefixed last-channel recipient with a saved account and topic",
    { delivery: { ...primary, failureDestination: prefixedTopic } },
    { ...moved, failureDestination: prefixedTopic },
    {},
    { to: "telegram:-1001111111111", threadId: 41, accountId: "previous-account" },
  ],
  [
    "a topicless provider-prefixed destination beside matching failure defaults",
    { delivery: { ...primary, failureDestination: prefixedChat } },
    { ...moved, failureDestination: prefixedChat },
    {
      mode: "announce",
      channel: "telegram",
      to: "telegram:-1001111111111",
      accountId: "previous-account",
      threadId: 41,
    },
    { to: "telegram:-1001111111111", threadId: undefined, accountId: "previous-account" },
  ],
  [
    "a job recipient overriding a provider-prefixed nested route",
    { delivery: { ...primary, failureDestination: prefixedTopic }, failureAlert: { to: "C123" } },
    { ...moved, failureDestination: prefixedTopic },
    {},
    { channel: "last", to: "C123", threadId: undefined, accountId: "previous-account" },
  ],
  [
    "a topicless chat with a global topic",
    inherited,
    { mode: "announce", channel: "telegram", to: b },
    { channel: "telegram", threadId: 99 },
    undefined,
  ],
  [
    "a removed last-channel alert recipient while the report stays in the same chat",
    {
      delivery: {
        ...primary,
        to: b,
        failureDestination: { mode: "announce", channel: "last", to: a },
      },
      failureAlert: topic,
    },
    moved,
    {},
    77,
  ],
  [
    "a different recipient on the last channel",
    { delivery: { ...primary, channel: "last" }, failureAlert: topic },
    moved,
    {},
    77,
  ],
  [
    "the same recipient with an unresolved previous channel",
    { delivery: { ...moved, channel: "last" }, failureAlert: topic },
    moved,
    {},
    41,
  ],
] as const)(
  "re-declaring a report routes alerts for %s",
  async (_name, initial, delivery, defaults, expected) => {
    const { storePath } = await makeStorePath();
    const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
    const repair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(
      async () => undefined,
    );
    const runIsolatedAgentJob = vi.fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>(
      async () => ({ status: "error", error: "timeout" }),
    );
    const resolveOriginDeliveryContext = vi.fn(() => move.delivery);
    const service = () =>
      new CronService(
        cronTestDeps({
          storePath,
          cronConfig: { failureAlert: { enabled: true, after: 1, ...defaults } },
          resolveOriginDeliveryContext,
          runIsolatedAgentJob,
          sendCronFailureAlert: send,
          runCronFailureRepair: repair,
        }),
      );
    let cron = service();
    try {
      await cron.start();
      const input = cronTestInput({ ...initial, declarationKey: "moved-report" });
      const job = await cron.add(input);
      const replacement = cronTestInput({
        declarationKey: input.declarationKey,
        delivery,
      });
      let preview: CronStoredJob | undefined;
      const result = await cron.add(replacement, {
        validateJob: (planned) => {
          preview = structuredClone(planned);
        },
      });
      const saved = expectDefined("job" in result ? result.job : undefined, "saved declaration");
      if (typeof expected === "object") {
        const prior =
          "failureDestination" in initial.delivery
            ? initial.delivery.failureDestination
            : undefined;
        expect(saved.delivery?.failureDestination).toStrictEqual(
          expectDefined(prior, "saved route"),
        );
      }
      expect(await cron.add(replacement)).toMatchObject({ id: job.id, updated: false });
      expect.soft(resolveOriginDeliveryContext).not.toHaveBeenCalled();
      const selected =
        typeof expected === "object"
          ? expected
          : { to: b, threadId: expected, accountId: undefined };
      const expectDirectAlert = async (
        to: string = selected.to,
        threadId: number | undefined = selected.threadId,
      ) => {
        await cron.run(job.id, "force");
        expect(repair).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        const alert = expectDefined(send.mock.calls[0]?.[0], "failure alert");
        expect([alert.channel, alert.to, alert.threadId, alert.accountId]).toEqual([
          "channel" in selected ? selected.channel : "telegram",
          to,
          threadId,
          selected.accountId,
        ]);
        send.mockClear();
      };
      await expectDirectAlert();
      runIsolatedAgentJob.mockResolvedValueOnce({ status: "ok", delivered: true });
      await cron.run(job.id, "force");
      cron.stop();

      const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "stored job");
      cron = service();
      await cron.start();
      const reloaded = expectDefined(await cron.readJob(job.id), "reloaded job");
      const planned = expectDefined(preview, "declaration preview");
      if ("owner" in initial) {
        const destination = expectDefined(planned.delivery?.failureDestination, "direct marker");
        expect(Object.hasOwn(destination, "threadId")).toBe(true);
        expect(destination.threadId).toBeUndefined();
      }
      for (const entry of [saved, stored, reloaded]) {
        expect
          .soft(resolveCronRequesterExecutionRevision(entry))
          .toBe(resolveCronRequesterExecutionRevision(planned));
        expect.soft(entry.delivery).toStrictEqual(planned.delivery);
        expect.soft(entry.failureAlert).toStrictEqual(planned.failureAlert);
      }
      expect(reloaded.state.lastFailureAlertAtMs).toBeUndefined();
      await expectDirectAlert();
      if (expected === undefined) {
        runIsolatedAgentJob.mockResolvedValueOnce({ status: "ok", delivered: true });
        await cron.run(job.id, "force");
        const followUp = cronTestInput({
          declarationKey: input.declarationKey,
          delivery: { ...moved, to: c },
        });
        await cron.add(followUp);
        expect(await cron.add(followUp)).toMatchObject({ id: job.id, updated: false });
        cron.stop();
        cron = service();
        await cron.start();
        await expectDirectAlert(c, 77);
      }
    } finally {
      cron.stop();
    }
  },
);

const slackWebhook = {
  mode: "webhook",
  to: "https://example.com/report",
  failureDestination: slack,
} as const;

it.each([
  {
    name: "keeps a muted system event editable",
    initial: { ...owned, delivery: { ...slack, mode: "none" } },
    replacement: { delivery: { mode: "none", ...move.delivery } },
    defaults: {},
    expected: ["last", undefined, account.accountId],
  },
  {
    name: "drops the old account when a system event removes its webhook and Slack destination",
    initial: { delivery: slackWebhook },
    replacement: {},
    defaults: { channel: "telegram", to: b },
    expected: ["telegram", b, undefined],
  },
  {
    name: "keeps the owned alert policy unpinned when a system event removes its webhook",
    initial: { ...owned, delivery: slackWebhook },
    replacement: {},
    defaults: { channel: "telegram", to: b },
    expected: ["telegram", b, account.accountId],
  },
] as const)("re-declaration $name", async ({ initial, replacement, defaults, expected }) => {
  const { storePath } = await makeStorePath();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
  const service = () =>
    new CronService(
      cronTestDeps({
        storePath,
        cronConfig: { failureAlert: { enabled: true, after: 1, ...defaults } },
        runSessionEvent: async () => ({ status: "error", error: "timeout" }),
        sendCronFailureAlert: send,
      }),
    );
  const event = {
    declarationKey: "report",
    sessionTarget: "main",
    payload: { kind: "systemEvent", text: "Run the report." },
  } as const;
  let cron = service();
  try {
    await cron.start();
    const job = await cron.add(
      cronTestInput({ ...event, ...initial, failureAlert: { after: 1, ...account } }),
    );
    const input = cronTestInput({ ...event, ...replacement });
    await cron.add(input);
    expect(await cron.add(input)).toMatchObject({ id: job.id, updated: false });
    cron.stop();
    cron = service();
    await cron.start();
    const reloaded = expectDefined(await cron.readJob(job.id), "reloaded event");
    expect.soft(reloaded.delivery?.failureDestination).toBeUndefined();
    expect.soft(reloaded.failureAlert).not.toHaveProperty("channel");
    await cron.run(job.id, "force");
    expect(send).toHaveBeenCalledTimes(1);
    const alert = expectDefined(send.mock.calls[0]?.[0], "failure alert");
    expect.soft([alert.channel, alert.to, alert.accountId]).toEqual(expected);
    await expect(cron.update(job.id, { name: "renamed" })).resolves.toMatchObject({
      name: "renamed",
    });
  } finally {
    cron.stop();
  }
});
