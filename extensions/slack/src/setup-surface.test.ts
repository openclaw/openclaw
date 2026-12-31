import { installChannelDmPolicyContractSuite } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createQueuedWizardPrompter,
  createSetupWizardAdapter,
  createTestWizardPrompter,
  runSetupWizardConfigure,
  runSetupWizardPrepare,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { WizardPrompter } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitorTestContext } from "./monitor/monitor-context.test-support.js";
import { resolveSlackMonitorPolicy } from "./monitor/runtime-policy.js";
import { createSlackSetupWizardBase, slackSetupContract } from "./setup-core.js";
import { buildSlackSetupLines } from "./setup-shared.js";
import { slackSetupWizard as channelSetupWizard } from "./setup-surface.js";

const { setupAuth } = vi.hoisted(() => ({
  setupAuth: vi.fn<(token: string) => Promise<{ team_id: string }>>(),
}));
beforeEach(() => {
  setupAuth.mockReset().mockResolvedValue({ team_id: "T11111111" });
});

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createSlackLookupClient: (token: string) => ({
    auth: { test: () => setupAuth(token) },
  }),
}));

function slackConfig(slack: NonNullable<OpenClawConfig["channels"]>["slack"]): OpenClawConfig {
  return { channels: { slack } };
}

const slackSetupWizard = createSlackSetupWizardBase({
  promptAllowFrom: async ({ cfg }) => cfg,
  resolveAllowFromEntries: async ({ entries }) =>
    entries.map((entry) => ({
      input: entry,
      resolved: false,
      id: null,
    })),
  resolveGroupAllowlist: async () => undefined,
});

const credentialOnlySlackSetupWizard = {
  ...slackSetupWizard,
  dmPolicy: undefined,
  allowFrom: undefined,
  groupAccess: undefined,
  finalize: undefined,
};

function createConfigure(
  accountId = "default",
  wizard: Parameters<typeof createSetupWizardAdapter>[0]["wizard"] = credentialOnlySlackSetupWizard,
) {
  return createSetupWizardAdapter({
    plugin: {
      id: "slack",
      meta: { label: "Slack" },
      config: {
        listAccountIds: () => [accountId],
        defaultAccountId: () => accountId,
      },
      setupContract: slackSetupContract,
    } as never,
    wizard,
  }).configure;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const baseCfg = slackConfig({
  botToken: "xoxb-test",
  appToken: "xapp-test",
});

it.each([false, true])(
  "preserves shared policy ownership with account-local rules: %s",
  async (ownsPolicy) => {
    const defaultCredentials = { botToken: "xoxb-default", appToken: "xapp-default" };
    const cfg = slackConfig({
      defaultAccount: "work",
      groupPolicy: ownsPolicy ? "disabled" : "allowlist",
      channels: {
        CMAIN0001: {
          users: ["UOWNER001"],
          requireMention: false,
          systemPrompt: "Keep the shared instructions.",
          tools: { deny: ["exec"] },
        },
        CREMOVE01: { users: ["UREMOVE01"] },
      },
      accounts: {
        default: {
          ...defaultCredentials,
          ...(ownsPolicy
            ? {
                groupPolicy: "allowlist" as const,
                channels: { CMAIN0001: { users: ["UOWNER001"] } },
              }
            : {}),
        },
        work: { botToken: "xoxb-work", appToken: "xapp-work" },
        sibling: { botToken: "xoxb-sibling", appToken: "xapp-sibling" },
      },
    });
    const before = structuredClone(cfg);
    const observe = (current: OpenClawConfig, accountId = "sibling") => {
      const context = createMonitorTestContext({
        cfg: current,
        accountId,
        ...resolveSlackMonitorPolicy(current, accountId),
      });
      return {
        policy: context.groupPolicy,
        admitted: ["CMAIN0001", "CREMOVE01", "CNEW00001", "COUTSIDE1"].filter((channelId) =>
          context.isChannelAllowed({ channelId, channelType: "channel" }),
        ),
      };
    };
    expect(observe(cfg)).toEqual({
      policy: ownsPolicy ? "disabled" : "allowlist",
      admitted: ownsPolicy ? [] : ["CMAIN0001", "CREMOVE01"],
    });
    const queued = createQueuedWizardPrompter({
      confirmValues: [true, true, true],
      selectValues: ["allowlist"],
      textValues: ["CMAIN0001, CNEW00001"],
    });
    const result = await runSetupWizardConfigure({
      configure: createConfigure("default", {
        ...credentialOnlySlackSetupWizard,
        groupAccess: channelSetupWizard.groupAccess,
      }),
      cfg,
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });
    const after = observe(result.cfg);
    expect(after.policy).toBe(ownsPolicy ? "disabled" : "allowlist");
    expect(after.admitted).toEqual(ownsPolicy ? [] : ["CMAIN0001", "CNEW00001"]);
    expect(result.cfg.channels?.slack?.groupPolicy).toBe(ownsPolicy ? "disabled" : "allowlist");
    expect(result.cfg.channels?.slack?.defaultAccount).toBe("work");
    expect(result.cfg.channels?.slack?.channels).toEqual(
      ownsPolicy
        ? before.channels?.slack?.channels
        : {
            CMAIN0001: before.channels?.slack?.channels?.CMAIN0001,
            CNEW00001: { enabled: true },
          },
    );
    expect(result.cfg.channels?.slack?.accounts?.default?.channels).toEqual(
      ownsPolicy
        ? {
            CMAIN0001: { users: ["UOWNER001"] },
            CNEW00001: { enabled: true },
          }
        : undefined,
    );
    expect(result.cfg.channels?.slack?.accounts?.default).toMatchObject(defaultCredentials);
    expect(result.cfg.channels?.slack?.accounts?.sibling).toEqual(
      before.channels?.slack?.accounts?.sibling,
    );
    expect(cfg).toEqual(before);
    const disabled = structuredClone(result.cfg);
    disabled.channels!.slack!.groupPolicy = "disabled";
    expect(observe(disabled, "default").admitted).toEqual(
      ownsPolicy ? ["CMAIN0001", "CNEW00001"] : [],
    );
    expect(observe(disabled).admitted).toEqual([]);
  },
);

it.each([true, false])(
  "saves a rotated bot credential at its existing owner: account-owned %s",
  async (ownsToken) => {
    setupAuth.mockImplementation(async (token) => {
      if (token !== "xoxb-rotated") {
        throw new Error("invalid_auth");
      }
      return { team_id: "T11111111" };
    });
    const rule = { users: ["UOWNER001"], systemPrompt: "Keep the instructions." };
    const cfg = slackConfig({
      defaultAccount: "work",
      ...(ownsToken ? {} : { botToken: "xoxb-revoked" }),
      accounts: {
        default: {
          enabled: true,
          ...(ownsToken ? { botToken: "xoxb-revoked" } : {}),
          appToken: "xapp-test",
          channels: { CMAIN0001: rule },
        },
        work: { botToken: "xoxb-work", appToken: "xapp-work" },
      },
    });
    const queued = createQueuedWizardPrompter({
      confirmValues: [false, true, true],
      selectValues: ["allowlist"],
      textValues: ["xoxb-rotated", "CMAIN0001, CNEW00001"],
    });
    const result = await runSetupWizardConfigure({
      configure: createConfigure("default", {
        ...credentialOnlySlackSetupWizard,
        groupAccess: channelSetupWizard.groupAccess,
      }),
      cfg,
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });
    expect(result.cfg.channels?.slack?.accounts?.default?.channels).toEqual({
      CMAIN0001: rule,
      CNEW00001: { enabled: true },
    });
    expect(result.cfg.channels?.slack?.accounts?.default?.botToken).toBe(
      ownsToken ? "xoxb-rotated" : undefined,
    );
    expect(result.cfg.channels?.slack?.botToken).toBe(ownsToken ? undefined : "xoxb-rotated");
    expect(result.cfg.channels?.slack?.accounts?.work).toEqual(cfg.channels?.slack?.accounts?.work);
    expect(
      ownsToken ? cfg.channels?.slack?.accounts?.default?.botToken : cfg.channels?.slack?.botToken,
    ).toBe("xoxb-revoked");
  },
);

it("refuses transferring a saved rule through a staged workspace change", async () => {
  setupAuth.mockImplementation(async (token) => ({
    team_id: token === "xoxb-new-workspace" ? "T22222222" : "T11111111",
  }));
  const cfg = slackConfig({
    accounts: {
      default: {
        botToken: "xoxb-original",
        appToken: "xapp-test",
        channels: { CMAIN0001: { users: ["UOWNER001"], systemPrompt: "Workspace A only." } },
      },
    },
  });
  const before = structuredClone(cfg);
  const queued = createQueuedWizardPrompter({
    confirmValues: [false, true, true],
    selectValues: ["allowlist"],
    textValues: ["xoxb-new-workspace", "team:T22222222:channel:CMAIN0001"],
  });
  await expect(
    runSetupWizardConfigure({
      configure: createConfigure("default", {
        ...credentialOnlySlackSetupWizard,
        groupAccess: channelSetupWizard.groupAccess,
      }),
      cfg,
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    }),
  ).rejects.toThrow(/different workspace.*Channel access changes were not saved/);
  expect(cfg).toEqual(before);

  const sameWorkspace = createQueuedWizardPrompter({
    confirmValues: [false, true, true],
    selectValues: ["allowlist"],
    textValues: ["xoxb-rotated", "team:T11111111:channel:CMAIN0001"],
  });
  const rotated = await runSetupWizardConfigure({
    configure: createConfigure("default", {
      ...credentialOnlySlackSetupWizard,
      groupAccess: channelSetupWizard.groupAccess,
    }),
    cfg,
    prompter: sameWorkspace.prompter,
    options: { secretInputMode: "plaintext" as const },
  });
  expect(rotated.cfg.channels?.slack?.accounts?.default?.channels).toEqual({
    "team:T11111111:channel:CMAIN0001":
      before.channels?.slack?.accounts?.default?.channels?.CMAIN0001,
  });
  expect(cfg).toEqual(before);
});

function requireFirstStringArg(mock: ReturnType<typeof vi.fn>, label: string): string {
  const [call] = mock.mock.calls;
  if (!call || typeof call[0] !== "string") {
    throw new Error(`expected ${label}`);
  }
  return call[0];
}

describe("slackSetupWizard.prepare", () => {
  it("keeps the manifest out of framed intro note lines", () => {
    const lines = buildSlackSetupLines();

    expect(lines.join("\n")).not.toContain("Manifest (JSON):");
    expect(lines.join("\n")).not.toContain('"display_information"');
    expect(lines).toContain("3) Socket Mode: enable it and create an app-level token (xapp-...)");
  });

  it("gives HTTP bot setup signing guidance without a Socket Mode manifest", async () => {
    const plain = vi.fn<NonNullable<WizardPrompter["plain"]>>(async () => {});
    const note = vi.fn(async () => {});

    await runSetupWizardPrepare({
      prepare: slackSetupWizard.prepare,
      cfg: slackConfig({ mode: "http" }),
      prompter: createTestWizardPrompter({ plain, note }),
    });

    const instructions = requireFirstStringArg(note, "Slack HTTP setup instructions");
    expect(instructions).toContain("Signing Secret");
    expect(instructions).toContain("public HTTPS Request URL");
    expect(note).toHaveBeenCalledWith(instructions, "Channel setup");
    expect(plain).not.toHaveBeenCalled();
  });

  it("prints the manifest as plain JSON when Slack is not configured", async () => {
    const plain = vi.fn<NonNullable<WizardPrompter["plain"]>>(async () => {});
    const note = vi.fn(async () => {});

    await runSetupWizardPrepare({
      prepare: slackSetupWizard.prepare,
      cfg: slackConfig({}),
      prompter: createTestWizardPrompter({
        plain,
        note,
      }),
    });

    expect(plain).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(buildSlackSetupLines().join("\n"), expect.any(String));
    const manifest = requireFirstStringArg(plain, "Slack manifest plain text");
    expect(JSON.parse(manifest)).toEqual({
      display_information: {
        name: "OpenClaw",
        description: "OpenClaw app for OpenClaw",
      },
      features: {
        bot_user: {
          display_name: "OpenClaw",
          always_online: true,
        },
        app_home: {
          home_tab_enabled: true,
          messages_tab_enabled: true,
          messages_tab_read_only_enabled: false,
        },
        agent_view: {
          agent_description: "OpenClaw connects Slack Agent View conversations to OpenClaw agents.",
          suggested_prompts: expect.any(Array),
        },
        slash_commands: [
          {
            command: "/openclaw",
            description: "Send a message to OpenClaw",
            should_escape: false,
          },
        ],
      },
      oauth_config: {
        scopes: {
          bot: [
            "app_mentions:read",
            "assistant:write",
            "channels:history",
            "channels:manage",
            "channels:read",
            "channels:write.invites",
            "chat:write",
            "commands",
            "emoji:read",
            "files:read",
            "files:write",
            "groups:history",
            "groups:read",
            "im:history",
            "im:read",
            "im:write",
            "mpim:history",
            "mpim:read",
            "mpim:write",
            "pins:read",
            "pins:write",
            "reactions:read",
            "reactions:write",
            "usergroups:read",
            "users:read",
          ],
        },
      },
      settings: {
        socket_mode_enabled: true,
        event_subscriptions: {
          bot_events: [
            "app_home_opened",
            "app_mention",
            "app_context_changed",
            "agent_session_stopped",
            "agent_session_title_changed",
            "channel_rename",
            "member_joined_channel",
            "member_left_channel",
            "message.channels",
            "message.groups",
            "message.im",
            "message.mpim",
            "pin_added",
            "pin_removed",
            "reaction_added",
            "reaction_removed",
          ],
        },
      },
    });
  });

  it("collects only the user token and Socket Mode transport token for user identity", async () => {
    const queued = createQueuedWizardPrompter({
      selectValues: ["user"],
      textValues: ["test-user-token", "test-app-token"],
    });
    const configure = createConfigure();

    const result = await runSetupWizardConfigure({
      configure,
      cfg: {} as OpenClawConfig,
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack).toMatchObject({
      enabled: true,
      postAs: "user",
      userToken: "test-user-token",
      appToken: "test-app-token",
    });
    expect(result.cfg.channels?.slack?.botToken).toBeUndefined();
    expect(
      queued.text.mock.calls.map(([params]) => (params as { message: string }).message),
    ).toEqual(["Enter Slack user OAuth token", "Enter Slack app token (xapp-...)"]);
    expect(queued.note).toHaveBeenCalledTimes(1);
    const instructions = requireFirstStringArg(queued.note, "Slack user identity instructions");
    expect(instructions).toContain("User Token Scopes");
    expect(instructions).toContain("Subscribe to events on behalf of users");
    expect(instructions).toContain("/channels/slack#user-identity-post-as-a-real-person");
    expect(queued.select.mock.invocationCallOrder[0]).toBeLessThan(
      queued.note.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("collects a signing secret instead of an app token for HTTP user identity", async () => {
    const queued = createQueuedWizardPrompter({
      selectValues: ["user"],
      textValues: ["test-user-token", "test-signing-secret"],
    });
    const configure = createConfigure();

    const result = await runSetupWizardConfigure({
      configure,
      cfg: slackConfig({ mode: "http" }),
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack).toMatchObject({
      enabled: true,
      postAs: "user",
      mode: "http",
      userToken: "test-user-token",
      signingSecret: "test-signing-secret",
    });
    expect(result.cfg.channels?.slack?.botToken).toBeUndefined();
    expect(result.cfg.channels?.slack?.appToken).toBeUndefined();
  });

  it("collects a signing secret instead of an app token for HTTP bot identity", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    vi.stubEnv("SLACK_APP_TOKEN", "");
    const queued = createQueuedWizardPrompter({
      selectValues: ["bot"],
      textValues: ["test-bot-token", "test-signing-secret"],
    });
    const configure = createConfigure();

    const result = await runSetupWizardConfigure({
      configure,
      cfg: slackConfig({ mode: "http" }),
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack).toMatchObject({
      enabled: true,
      mode: "http",
      botToken: "test-bot-token",
      signingSecret: "test-signing-secret",
    });
    expect(result.cfg.channels?.slack?.appToken).toBeUndefined();
    expect(
      queued.text.mock.calls.map(([params]) => (params as { message: string }).message),
    ).toEqual(["Enter Slack bot token (xoxb-...)", "Enter Slack signing secret"]);
  });

  it("does not use the Socket Mode environment shortcut for HTTP bot setup", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-env-test");
    vi.stubEnv("SLACK_APP_TOKEN", "xapp-env-test");
    const queued = createQueuedWizardPrompter({
      selectValues: ["bot"],
      confirmValues: [true],
      textValues: ["test-signing-secret"],
    });
    const configure = createConfigure();

    const result = await runSetupWizardConfigure({
      configure,
      cfg: slackConfig({ mode: "http" }),
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack).toMatchObject({
      enabled: true,
      mode: "http",
      signingSecret: "test-signing-secret",
    });
    expect(result.cfg.channels?.slack?.botToken).toBeUndefined();
    expect(result.cfg.channels?.slack?.appToken).toBeUndefined();
    expect(queued.confirm).toHaveBeenCalledTimes(1);
    expect(
      queued.text.mock.calls.map(([params]) => (params as { message: string }).message),
    ).toEqual(["Enter Slack signing secret"]);
  });

  it("adds a channel while preserving a kept user-token SecretRef and existing rules", async () => {
    vi.stubEnv("TEST_SLACK_USER_TOKEN", "xoxp-test");
    const queued = createQueuedWizardPrompter({
      selectValues: ["user", "allowlist"],
      confirmValues: [true, true],
      textValues: ["test-app-token", "CMAIN0001, CNEW00001"],
    });
    const configure = createConfigure("work", {
      ...credentialOnlySlackSetupWizard,
      groupAccess: channelSetupWizard.groupAccess,
    });
    const rule = { users: ["UOWNER001"], systemPrompt: "Keep these instructions." };
    const userTokenRef = {
      source: "env" as const,
      provider: "default",
      id: "TEST_SLACK_USER_TOKEN",
    };

    const result = await runSetupWizardConfigure({
      configure,
      cfg: slackConfig({
        accounts: {
          work: { postAs: "user", userToken: userTokenRef, channels: { CMAIN0001: rule } },
        },
      }),
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack?.accounts?.work).toMatchObject({
      postAs: "user",
      userToken: userTokenRef,
      appToken: "test-app-token",
    });
    expect(result.cfg.channels?.slack?.accounts?.work?.channels).toEqual({
      CMAIN0001: rule,
      CNEW00001: { enabled: true },
    });
  });

  it.each([
    { name: "new setup", cfg: {} as OpenClawConfig },
    {
      name: "switch from user identity",
      cfg: slackConfig({ postAs: "user" }),
    },
  ])("keeps bot identity implicit for $name", async ({ cfg }) => {
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    vi.stubEnv("SLACK_APP_TOKEN", "");
    const queued = createQueuedWizardPrompter({
      selectValues: ["bot"],
      textValues: ["test-bot-token", "test-app-token"],
    });
    const configure = createConfigure();

    const result = await runSetupWizardConfigure({
      configure,
      cfg,
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack).toEqual({
      enabled: true,
      botToken: "test-bot-token",
      appToken: "test-app-token",
    });
    expect(JSON.stringify(result.cfg.channels?.slack)).toBe(
      '{"enabled":true,"botToken":"test-bot-token","appToken":"test-app-token"}',
    );
    expect(result.cfg.channels?.slack).not.toHaveProperty("postAs");
  });

  it("keeps a named bot override when the channel default is user identity", async () => {
    const queued = createQueuedWizardPrompter({
      selectValues: ["bot"],
      textValues: ["test-bot-token", "test-app-token"],
    });
    const configure = createConfigure("work");

    const result = await runSetupWizardConfigure({
      configure,
      cfg: slackConfig({
        postAs: "user",
        userToken: "test-user-token",
        appToken: "test-user-app-token",
        accounts: {
          work: { userToken: "", appToken: "" },
        },
      }),
      prompter: queued.prompter,
      options: { secretInputMode: "plaintext" as const },
    });

    expect(result.cfg.channels?.slack?.postAs).toBe("user");
    expect(result.cfg.channels?.slack?.accounts?.work).toMatchObject({
      enabled: true,
      postAs: "bot",
      botToken: "test-bot-token",
      appToken: "test-app-token",
    });
  });

  it("lets a configured user identity switch back to implicit bot", async () => {
    const queued = createQueuedWizardPrompter({ selectValues: ["bot"] });

    const result = await runSetupWizardPrepare({
      prepare: slackSetupWizard.prepare,
      cfg: slackConfig({
        postAs: "user",
        userToken: "test-user-token",
        appToken: "test-app-token",
      }),
      prompter: queued.prompter,
    });

    expect(queued.select).toHaveBeenCalledTimes(1);
    expect(result?.cfg.channels?.slack).toMatchObject({
      enabled: true,
      userToken: "test-user-token",
      appToken: "test-app-token",
    });
    expect(result?.cfg.channels?.slack).not.toHaveProperty("postAs");
  });

  it("does not print the manifest after Slack credentials are configured", async () => {
    const queued = createQueuedWizardPrompter();

    await runSetupWizardPrepare({
      prepare: slackSetupWizard.prepare,
      cfg: baseCfg,
      prompter: queued.prompter,
    });

    expect(queued.select).not.toHaveBeenCalled();
    expect(queued.plain).not.toHaveBeenCalled();
  });
});

describe("slackSetupWizard.dmPolicy", () => {
  installChannelDmPolicyContractSuite({
    dmPolicy: slackSetupWizard.dmPolicy!,
    cases: [
      {
        name: "Slack named accounts",
        channel: "slack",
        accountId: "alerts",
        accountConfig: { botToken: "xoxb-alerts", appToken: "xapp-alerts" },
        inheritedAllowFrom: ["U123"],
      },
    ],
  });
});

describe("slackSetupWizard.status", () => {
  it.each([
    {
      name: "Socket Mode",
      slack: {
        postAs: "user" as const,
        userToken: "test-user-token",
        appToken: "test-app-token",
      },
    },
    {
      name: "HTTP mode",
      slack: {
        postAs: "user" as const,
        mode: "http" as const,
        userToken: "test-user-token",
        signingSecret: "test-signing-secret",
      },
    },
  ])("treats a complete user-identity $name account as configured", async ({ slack }) => {
    expect(
      await slackSetupWizard.status.resolveConfigured({
        cfg: { channels: { slack } } as OpenClawConfig,
      }),
    ).toBe(true);
  });

  it("uses configured defaultAccount for omitted setup configured state", async () => {
    const configured = await slackSetupWizard.status.resolveConfigured({
      cfg: slackConfig({
        defaultAccount: "work",
        botToken: "xoxb-root",
        appToken: "xapp-root",
        accounts: {
          alerts: {
            botToken: "xoxb-alerts",
            appToken: "xapp-alerts",
          },
          work: {
            botToken: "",
            appToken: "",
          },
        },
      }),
    });

    expect(configured).toBe(false);
  });
});
