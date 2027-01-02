import { expect, it, vi } from "vitest";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindPluginGatewayAccessPolicy } from "../plugins/gateway-access-policy-registration.js";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { chatRef } from "../sessions/chat-ref.js";
import { owe } from "../sessions/owed.js";
import {
  authorizeCanonicalUserChannelIdentity,
  changeCanonicalUserChannelIdentity,
  publishCanonicalUserChannelPolicy,
} from "../state/user-channel-identity-operations.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import type { GatewayLifecycleRuntime } from "./server-instance-runtime.types.js";
import { registerGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

type Marker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;
type Source = NonNullable<Marker["operatorSource"]>;

const NOTE = "The Gateway restarted and I couldn't continue your last request.";
const MAIN = "agent:main:main";
const chat = { channel: "discord", to: "user:999", accountId: "default" };
const person = { channelId: "discord", accountId: "default", senderId: "999" };
const owner: Source = { kind: "channel-owner", sender: person };
const none: Source = { kind: "unavailable", reason: "no-source" };
const slackDm = { channel: "slack", to: "channel:D1", accountId: "default" };
const ORG_MAIN = "agent:main:main:account:default:team:t1";
const orgDm = {
  channel: "slack",
  to: "team:T1:channel:D1",
  accountId: "default",
  threadId: "100.1",
};
const slackDelivery = (user: string, nativeChannelId: string, workspace = "") => {
  const context = { channel: "slack", to: `${workspace}user:${user}`, accountId: "default" };
  return normalizeSessionDeliveryState({
    context,
    origin: { provider: "slack", chatType: "direct", to: context.to, nativeChannelId },
  });
};
const slackOwner: Source = {
  kind: "channel-owner",
  sender: { channelId: "slack", accountId: "default", senderId: "U1" },
};

const grant = { pluginId: "person-access", grantId: "780a6c68-5d66-4df6-b4e8-dba6d24264a2" };
const roles: NonNullable<NonNullable<OpenClawConfig["gateway"]>["roles"]> = {
  default: "member",
  definitions: {
    member: { scopes: ["operator.write"], agents: "*", sessions: { others: "write" } },
  },
};

async function withEndedAccessGrant(run: () => Promise<void>) {
  const instance = createOwnedTestInstance(grant.pluginId);
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(createPluginRecord({ id: grant.pluginId }));
  registry.gatewayAccessPolicies.push({
    pluginId: grant.pluginId,
    source: "fixture",
    policy: bindPluginGatewayAccessPolicy(
      {
        authorize: () => ({
          grantId: grant.grantId,
          signal: AbortSignal.abort(),
          assertCurrent() {},
        }),
      },
      instance,
    ),
  });
  const previous = captureActivePluginRegistrySnapshot();
  stageActivePluginRegistry(registry, null, "default");
  try {
    await run();
  } finally {
    await instance.dispose();
    rollbackStagedPluginRegistry(previous);
  }
}

async function saveLinkedRequester(link: "linked" | "unlinked" | "revoked"): Promise<Source> {
  const { id: profileId } = ensureProfileForEmail("person@example.test");
  await publishCanonicalUserChannelPolicy({ roles });
  await changeCanonicalUserChannelIdentity("link", profileId, person);
  const reference = await authorizeCanonicalUserChannelIdentity(
    {
      action: "authorize",
      identity: person,
      profileId,
      policy: { roles, identityScopes: null },
      grant: link === "revoked" ? grant : null,
    },
    { assertCurrent() {} },
  );
  if (!reference) {
    throw new Error("Expected a saved channel authorization");
  }
  if (link === "unlinked") {
    await changeCanonicalUserChannelIdentity("unlink", profileId, person);
  }
  return { kind: "channel", snapshot: { reference, profileId, scopes: ["operator.write"] } };
}

async function withRefusedResume(
  params: {
    sessionKey: string;
    source: Source | "linked" | "unlinked" | "revoked";
    route?: { channel?: string; to?: string; accountId?: string | undefined; threadId?: string };
    defaultAccount?: string;
    external?: boolean;
    entry?: Partial<InternalSessionEntry>;
    marker?: Marker;
    shell?: boolean;
    ownerRemoved?: boolean;
    crashLoop?: boolean;
    signal: AbortSignal;
  },
  run: (fixture: {
    restart: () => Promise<void>;
    interrupt: (patch?: Partial<InternalSessionEntry>) => Promise<void>;
    notices: Parameters<GatewayLifecycleRuntime["sendNotice"]>[0][];
    transcript: () => Promise<string>;
  }) => Promise<void>,
) {
  const { sessionKey, external = true, shell, signal } = params;
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const target = { agentId: "main", sessionKey };
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      ...(typeof params.source === "string" && { gateway: { roles } }),
      commands: {
        ownerAllowFrom: params.ownerRemoved
          ? ["discord:111"]
          : ["discord:111", "discord:999", "slack:U1"],
      },
      channels: { discord: { defaultAccount: params.defaultAccount } },
    };
    setRuntimeConfigSnapshot(cfg);
    const source =
      typeof params.source === "string" ? await saveLinkedRequester(params.source) : params.source;
    const route = { ...chat, ...params.route };
    await replaceSessionEntry(target, {
      sessionId: "refusal-note",
      updatedAt: 1,
      ...(external ? { delivery: normalizeSessionDeliveryState({ context: route }) } : {}),
      ...params.entry,
    });
    const interrupt = async (patch: Partial<InternalSessionEntry> = {}) => {
      await applySessionEntryOperation(target, {
        kind: "fields",
        patch: { ...patch, resumeAfterRestart: { ...params.marker, operatorSource: source } },
      });
    };
    await interrupt();
    if (shell) {
      await applySessionEntryOperation(target, {
        kind: "shell-call",
        runId: "interrupted",
        call: { callId: "call", key: "call" },
        notice: { ...route, operatorSource: source },
      });
    }
    const enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      id: "refused-input",
      accepted: Promise.resolve({ ok: false, error: "Synthetic refusal" }),
      settled: Promise.resolve({ status: "failed", executionStarted: false, delivered: false }),
      cancel: () => false,
    });
    const sentKeys = new Set<string>();
    const notices: Parameters<GatewayLifecycleRuntime["sendNotice"]>[0][] = [];
    const sendNotice = vi.fn<GatewayLifecycleRuntime["sendNotice"]>(async (notice) => {
      if (!sentKeys.has(notice.idempotencyKey)) {
        sentKeys.add(notice.idempotencyKey);
        notices.push(notice);
      }
      return { suppressed: false };
    });
    const unexpected = vi.fn(async () => {
      throw new Error("Unexpected model dispatch");
    });
    const lifecycleRuntime = {
      dispatchSessionMethod: unexpected,
      dispatchAgent: unexpected,
      waitForAgent: unexpected,
      sendNotice,
    };
    const release = registerGatewayLifecycleRuntime(lifecycleRuntime);
    const restart = async () => {
      const warn = vi.fn();
      const context = Object.assign(
        createContext([], () => cfg),
        { lifecycleRuntime, restartLoopBreakerTripped: params.crashLoop },
      );
      await resumeMarkedSessions({ context, signal, log: { warn } });
      const skipped = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("Skipped restart resume for"));
      expect(skipped).toEqual([expect.stringContaining('"admissionStage":')]);
    };
    const transcript = async () =>
      JSON.stringify(await loadSessionTranscriptEvents({ ...target, sessionId: "refusal-note" }));
    try {
      const check = () => run({ restart, interrupt, notices, transcript });
      await (params.source === "revoked" ? withEndedAccessGrant(check) : check());
    } finally {
      release();
      enqueue.mockRestore();
    }
  });
}

it.for([
  { name: "the requester's direct chat", sessionKey: MAIN, source: owner, notices: [NOTE] },
  {
    name: "a shared session whose route points to another person",
    sessionKey: MAIN,
    source: owner,
    route: { to: "user:111" },
    notices: [],
  },
  {
    name: "a shared session whose route points to a linked requester's group",
    sessionKey: MAIN,
    source: "linked" as const,
    route: { to: "channel:123" },
    notices: [],
  },
  {
    name: "a requester in a group's own session",
    sessionKey: "agent:main:discord:channel:123",
    source: owner,
    route: { to: "channel:123" },
    notices: [NOTE],
  },
  {
    name: "a linked requester's chat",
    sessionKey: MAIN,
    source: "linked" as const,
    notices: [NOTE],
  },
  {
    name: "a requester whose link was removed",
    sessionKey: MAIN,
    source: "unlinked" as const,
    notices: [],
  },
  {
    name: "a linked requester whose access has ended",
    sessionKey: MAIN,
    source: "revoked" as const,
    notices: [],
  },
  {
    name: "the requester's thread",
    sessionKey: MAIN,
    source: owner,
    route: { threadId: "77" },
    notices: [NOTE],
  },
  {
    name: "a route moved to another account",
    sessionKey: MAIN,
    source: owner,
    route: { accountId: "work" },
    notices: [],
  },
  {
    name: "a requester whose route names no account",
    sessionKey: MAIN,
    source: owner,
    route: { accountId: undefined },
    defaultAccount: "work",
    notices: [],
  },
  {
    name: "a direct chat without a saved requester whose route names no account",
    sessionKey: "agent:main:discord:default:direct:999",
    source: none,
    route: { accountId: undefined },
    defaultAccount: "work",
    notices: [],
  },
  {
    name: "a route moved to another channel",
    sessionKey: MAIN,
    source: owner,
    route: { channel: "telegram", to: "telegram:999" },
    notices: [],
  },
  {
    name: "a direct chat without a saved requester",
    sessionKey: "agent:main:discord:direct:999",
    source: none,
    route: { to: "user:999" },
    notices: [NOTE],
  },
  {
    name: "a requester in a group's session whose route points to another group",
    sessionKey: "agent:main:discord:channel:123",
    source: owner,
    route: { to: "channel:456" },
    notices: [],
  },
  {
    name: "a linked name's direct chat whose route points to the requester",
    sessionKey: "agent:main:discord:direct:alex",
    source: owner,
    notices: [NOTE],
  },
  {
    name: "a linked name's direct chat whose route points to another linked account",
    sessionKey: "agent:main:discord:direct:alex",
    source: owner,
    route: { to: "user:111" },
    notices: [],
  },
  {
    name: "a group's own session without a saved requester",
    sessionKey: "agent:main:discord:channel:123",
    source: none,
    route: { to: "channel:123" },
    notices: [NOTE],
  },
  {
    name: "a chat whose id is stored in upper case",
    sessionKey: "agent:main:slack:channel:c123",
    source: none,
    route: { channel: "slack", to: "channel:C123" },
    notices: [NOTE],
  },
  {
    name: "a group's own session whose route points to another group",
    sessionKey: "agent:main:discord:channel:123",
    source: none,
    route: { to: "channel:456" },
    notices: [],
  },
  {
    name: "a direct chat whose route points to another person",
    sessionKey: "agent:main:discord:direct:999",
    source: none,
    route: { to: "user:555" },
    notices: [],
  },
  {
    name: "a direct chat stored under a linked name",
    sessionKey: "agent:main:discord:direct:alex",
    source: none,
    route: { to: "user:999" },
    notices: [],
  },
  {
    name: "a direct chat moved to another account without a saved requester",
    sessionKey: "agent:main:discord:default:direct:999",
    source: none,
    route: { to: "user:999", accountId: "work" },
    notices: [],
  },
  {
    name: "a shared main session without a saved requester",
    sessionKey: MAIN,
    source: none,
    entry: { chatType: "direct" as const },
    notices: [],
  },
  {
    name: "a person's session shared by several channels",
    sessionKey: "agent:main:direct:999",
    source: none,
    notices: [],
  },
  {
    name: "an owner who was removed",
    sessionKey: MAIN,
    source: owner,
    ownerRemoved: true,
    notices: [],
  },
  {
    name: "a requester who lost their sign-in to repeated crashes",
    sessionKey: MAIN,
    source: none,
    saved: { admittedSource: owner, route: chat },
    entry: { lifecycleRunId: "interrupted" },
    crashLoop: true,
    notices: [NOTE],
  },
  {
    name: "a removed owner after repeated crashes",
    sessionKey: MAIN,
    source: none,
    saved: { admittedSource: owner, route: chat },
    entry: { lifecycleRunId: "interrupted" },
    crashLoop: true,
    ownerRemoved: true,
    notices: [],
  },
  {
    name: "a turn whose chat differs from the session's last one",
    sessionKey: MAIN,
    source: owner,
    route: { to: "user:111" },
    saved: { route: chat },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message, whose chat id differs from the person's id",
    sessionKey: MAIN,
    source: slackOwner,
    route: { channel: "slack", to: "user:U1" },
    saved: { route: slackDm },
    sentTo: { channel: "slack", to: "user:U1" },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message whose last thread is a newer one",
    sessionKey: MAIN,
    source: slackOwner,
    route: { channel: "slack", to: "user:U1", threadId: "200.1" },
    saved: { route: { ...slackDm, threadId: "100.1" } },
    sentTo: { channel: "slack", to: "user:U1", threadId: "100.1" },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message with a saved reply target, outside that thread",
    sessionKey: MAIN,
    source: slackOwner,
    route: { channel: "slack", to: "user:U1" },
    saved: { route: { ...slackDm, replyToId: "100.1" } },
    sentTo: { channel: "slack", to: "user:U1", threadId: undefined },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message whose channel belongs to the requester",
    sessionKey: MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U1", "D1") },
    saved: { route: { ...slackDm, threadId: "100.1" } },
    sentTo: { channel: "slack", to: "channel:D1", threadId: "100.1" },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message saved for another channel",
    sessionKey: MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U1", "D2") },
    saved: { route: { ...slackDm, threadId: "100.1" } },
    sentTo: { channel: "slack", to: "user:U1", threadId: "100.1" },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message channel that belongs to another person",
    sessionKey: MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U2", "D1") },
    saved: { route: { ...slackDm, threadId: "100.1" } },
    notices: [],
  },
  {
    name: "an org-wide Slack direct message from the requester",
    sessionKey: ORG_MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U1", "D1", "team:T1:") },
    saved: { route: orgDm },
    sentTo: { ...orgDm },
    notices: [NOTE],
  },
  {
    name: "an org-wide Slack direct message with the same user ID in another workspace",
    sessionKey: ORG_MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U1", "D1", "team:T2:") },
    saved: { route: orgDm },
    notices: [],
  },
  {
    name: "an org-wide Slack direct message from another person",
    sessionKey: ORG_MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U2", "D1", "team:T1:") },
    saved: { route: orgDm },
    notices: [],
  },
  {
    name: "an org-wide Slack direct message saved for another channel",
    sessionKey: ORG_MAIN,
    source: slackOwner,
    entry: { delivery: slackDelivery("U1", "D2", "team:T1:") },
    saved: { route: orgDm },
    notices: [],
  },
  {
    name: "a Slack direct message outside the session's last thread",
    sessionKey: MAIN,
    source: slackOwner,
    route: { channel: "slack", to: "user:U1", threadId: "200.1" },
    saved: { route: slackDm },
    sentTo: { channel: "slack", to: "user:U1", threadId: undefined },
    notices: [NOTE],
  },
  {
    name: "a Slack direct message whose session moved to another person",
    sessionKey: MAIN,
    source: slackOwner,
    route: { channel: "slack", to: "user:U2" },
    saved: { route: slackDm },
    notices: [],
  },
  {
    name: "repeated crashes of a turn with a large saved tool policy",
    sessionKey: MAIN,
    source: none,
    saved: {
      admittedSource: owner,
      route: chat,
      sourcePolicy: {
        toolsAllow: Array.from({ length: 400 }, (_, i) => `synthetic_tool_${i}_name`),
      },
    },
    entry: { lifecycleRunId: "interrupted" },
    crashLoop: true,
    notices: [NOTE],
  },
  {
    name: "a turn that came from web chat",
    sessionKey: MAIN,
    source: owner,
    saved: { route: { channel: "webchat" } },
    notices: [],
  },
  {
    name: "a turn whose saved chat has no recipient",
    sessionKey: MAIN,
    source: owner,
    saved: { route: { channel: "discord", accountId: "default" } },
    notices: [],
  },
  { name: "no outside chat", sessionKey: MAIN, source: owner, external: false, notices: [] },
  {
    name: "a chat with sending turned off",
    sessionKey: MAIN,
    source: owner,
    entry: { sendPolicy: "deny" as const },
    notices: [],
  },
  {
    name: "a chat already told about a shell command",
    sessionKey: MAIN,
    source: { kind: "channel-owner" as const, sender: { ...person, senderId: "111" } },
    shell: true,
    notices: ["shell command"],
  },
])(
  "sends the right restart notices for $name",
  ({ notices: expected, saved, sentTo, ...params }, { signal }) =>
    withRefusedResume(
      {
        ...params,
        entry: { activeWriterRunId: "interrupted", ...params.entry },
        marker: { sourceRunId: "interrupted", ...saved },
        signal,
      },
      async ({ restart, notices, transcript }) => {
        await restart();
        const history = await transcript();
        expect(history).toContain("Before retrying, check whether earlier actions");
        expect(history.includes("crashed several times in a row")).toBe(Boolean(params.crashLoop));
        expect(notices).toEqual(
          expected.map((text) =>
            expect.objectContaining({
              ...(sentTo ?? saved?.route ?? { ...chat, ...params.route }),
              text: expect.stringContaining(text),
            }),
          ),
        );
        expect(notices.filter((notice) => notice.replyToId)).toEqual([]);
      },
    ),
);

it("still reports the chat's own refused turn while another result waits", ({ signal }) =>
  withRefusedResume(
    {
      sessionKey: MAIN,
      source: none,
      entry: { activeWriterRunId: "interrupted" },
      marker: { sourceRunId: "interrupted" },
      signal,
    },
    async ({ restart, transcript }) => {
      await owe({
        id: "waiting-result",
        to: chatRef({
          agentId: "main",
          sessionKey: MAIN,
          storePath: resolveDefaultSessionStorePath("main"),
        }),
        kind: "exec",
        text: "A command finished.",
      });
      await restart();
      expect(await transcript()).toContain("did not resume this run");
    },
  ));

it("sends one note per refused turn when shutdown saved no run id", ({ signal }) =>
  withRefusedResume(
    { sessionKey: MAIN, source: owner, entry: { lastRunId: "first-turn" }, signal },
    async ({ restart, interrupt, notices }) => {
      await restart();
      await interrupt();
      await restart();
      expect(notices).toHaveLength(1);
      await interrupt({ lastRunId: "second-turn" });
      await restart();
      expect(notices).toHaveLength(2);
    },
  ));
