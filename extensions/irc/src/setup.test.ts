import {
  expectStopPendingUntilAbort,
  startAccountAndTrackLifecycle,
  waitForStartedMocks,
} from "openclaw/plugin-sdk/channel-test-helpers";
import {
  createPluginSetupWizardAdapter,
  createPluginSetupWizardStatus,
  createQueuedWizardPrompter,
  promptSetupWizardAllowFrom,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { moveSingleAccountChannelSectionToDefaultAccount } from "openclaw/plugin-sdk/setup";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  listIrcAccountIds,
  resolveDefaultIrcAccountId,
  resolveIrcAccount,
  type ResolvedIrcAccount,
} from "./accounts.js";
import { ircPlugin } from "./channel.js";
import {
  ircSetupAdapter,
  ircSetupContract,
  setIrcAllowFrom,
  setIrcDmPolicy,
  setIrcGroupAccess,
  setIrcNickServ,
  updateIrcAccountConfig,
} from "./setup-core.js";
import { ircSetupWizard } from "./setup-surface.js";
import type { CoreConfig, IrcAccountConfig } from "./types.js";

const hoisted = vi.hoisted(() => ({ monitorIrcProvider: vi.fn() }));

// mock-isolation: setup tests must not start the real IRC transport.
vi.mock("./channel-runtime.js", () => ({ monitorIrcProvider: hoisted.monitorIrcProvider }));

afterAll(() => {
  vi.doUnmock("./channel-runtime.js");
  vi.resetModules();
});

const ircSetupPlugin = {
  id: "irc",
  meta: { label: "IRC" },
  config: {
    defaultAccountId: resolveDefaultIrcAccountId,
    listAccountIds: listIrcAccountIds,
  },
  setupWizard: ircSetupWizard,
} as never;

const ircConfigureAdapter = createPluginSetupWizardAdapter(ircSetupPlugin);
const ircStatus = createPluginSetupWizardStatus(ircSetupPlugin);

function ircConfig(irc: NonNullable<NonNullable<CoreConfig["channels"]>["irc"]>): CoreConfig {
  return { channels: { irc } };
}

function expectIrcConfig(actual: CoreConfig, irc: Parameters<typeof ircConfig>[0]) {
  expect(actual).toStrictEqual(ircConfig(irc));
}

const account: ResolvedIrcAccount = {
  accountId: "default",
  enabled: true,
  configured: true,
  host: "irc.example.com",
  port: 6697,
  tls: true,
  nick: "openclaw",
  username: "openclaw",
  realname: "OpenClaw",
  password: "",
  passwordSource: "none",
  config: {},
};

describe("irc setup", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("updates top-level dm policy and allowlist", () => {
    const cfg: CoreConfig = ircConfig({});

    expectIrcConfig(setIrcDmPolicy(cfg, "open"), { dmPolicy: "open", allowFrom: ["*"] });
    expectIrcConfig(setIrcAllowFrom(cfg, ["alice", "bob"]), { allowFrom: ["alice", "bob"] });
  });

  it("setup status honors the configured default account", async () => {
    const status = await ircStatus({
      cfg: ircConfig({
        defaultAccount: "work",
        accounts: {
          ops: { host: "irc.example.com", nick: "ops-bot" },
          work: { host: "irc.example.com", nick: "" },
        },
      }),
      accountOverrides: {},
    });

    expect(status).toMatchObject({ configured: false, statusLines: ["IRC: needs host + nick"] });
  });

  it("stores nickserv and account config patches on the scoped account", () => {
    const cfg: CoreConfig = ircConfig({});

    expectIrcConfig(setIrcNickServ(cfg, "work", { enabled: true, service: "NickServ" }), {
      accounts: { work: { nickserv: { enabled: true, service: "NickServ" } } },
    });

    expectIrcConfig(
      updateIrcAccountConfig(cfg, "work", {
        host: "irc.libera.chat",
        nick: "openclaw-work",
      }),
      { accounts: { work: { host: "irc.libera.chat", nick: "openclaw-work" } } },
    );
  });

  it("normalizes allowlist groups and handles non-allowlist policies", () => {
    const cfg: CoreConfig = ircConfig({});

    expectIrcConfig(
      setIrcGroupAccess(
        cfg,
        "default",
        "allowlist",
        ["openclaw", "#ops", "openclaw", "*"],
        (raw) => (raw === "*" || raw.startsWith("#") ? raw : `#${raw}`),
      ),
      {
        enabled: true,
        groupPolicy: "allowlist",
        groups: { "#openclaw": {}, "#ops": {}, "*": {} },
      },
    );

    expectIrcConfig(
      setIrcGroupAccess(cfg, "default", "disabled", [], () => null),
      {
        enabled: true,
        groupPolicy: "disabled",
      },
    );
  });

  it("validates required input and applies normalized account config", () => {
    const validateInput = ircSetupAdapter.validateInput;
    const applyAccountConfig = ircSetupAdapter.applyAccountConfig;
    expect(validateInput).toBeTypeOf("function");
    expect(applyAccountConfig).toBeTypeOf("function");
    if (!validateInput) {
      throw new Error("Expected IRC setup validateInput");
    }

    const validate = (host: string, nick: string, port?: string) =>
      validateInput({ input: { host, nick, port } } as never);
    const portError = "IRC port must be between 1 and 65535.";
    expect(validate("", "openclaw")).toBe("IRC requires host.");
    expect(validate("irc.libera.chat", "")).toBe("IRC requires nick.");
    expect(validate("irc.libera.chat", "openclaw")).toBeNull();
    expect(validate("irc.libera.chat", "openclaw", "+07000")).toBeNull();
    expect(validate("irc.libera.chat", "openclaw", "7000x")).toBe(portError);
    expect(validate("irc.libera.chat", "openclaw", "70000")).toBe(portError);

    expect(
      applyAccountConfig({
        cfg: ircConfig({}),
        accountId: "default",
        input: {
          name: "Default",
          host: " irc.libera.chat ",
          port: "7000",
          tls: true,
          nick: " openclaw ",
          username: " claw ",
          realname: " OpenClaw Bot ",
          password: " secret ",
          channels: ["#openclaw"],
        },
      } as never),
    ).toEqual(
      ircConfig({
        enabled: true,
        name: "Default",
        host: "irc.libera.chat",
        port: 7000,
        tls: true,
        nick: "openclaw",
        username: "claw",
        realname: "OpenClaw Bot",
        password: "secret",
        channels: ["#openclaw"],
      }),
    );
  });

  const savedConnection = {
    enabled: true,
    host: "irc.example.com",
    port: 6667,
    tls: false,
    nick: "openclaw",
    username: "claw",
    realname: "OpenClaw Bot",
    password: "secret",
    channels: ["#ops"],
  };

  function addAccountAgain(cfg: CoreConfig, accountId: string, input: object) {
    const next: CoreConfig = ircSetupContract.applyAccountConfig({
      cfg:
        accountId === "default"
          ? cfg
          : moveSingleAccountChannelSectionToDefaultAccount({
              cfg,
              channelKey: "irc",
              setupSurface: ircSetupContract,
            }),
      previousCfg: cfg,
      accountId,
      input,
    });
    return next;
  }

  it.each([
    {
      name: "keeps omitted settings on the same host",
      input: { host: "IRC.example.com", nick: "renamed" },
      expected: { ...savedConnection, nick: "renamed" },
    },
    {
      name: "keeps omitted settings when the port and TLS setting are repeated",
      saved: { host: " IRC.example.com " },
      input: { host: "irc.example.com", port: "6667", tls: false, nick: "openclaw" },
      expected: { ...savedConnection, host: " IRC.example.com " },
    },
    {
      name: "clears omitted options on another host",
      input: { host: "irc.example.org", nick: "openclaw" },
      expected: { enabled: true, host: "irc.example.org", nick: "openclaw" },
    },
    {
      name: "clears omitted options on another port",
      input: { host: "irc.example.com", port: "7000", nick: "openclaw" },
      expected: { enabled: true, host: "irc.example.com", port: 7000, nick: "openclaw" },
    },
    {
      name: "clears omitted options when the port is reset",
      input: { host: "irc.example.com", port: "", nick: "openclaw" },
      expected: { enabled: true, host: "irc.example.com", nick: "openclaw" },
    },
    {
      name: "clears omitted options when TLS is turned on",
      input: { host: "irc.example.com", nick: "openclaw", tls: true },
      expected: { enabled: true, host: "irc.example.com", nick: "openclaw", tls: true },
    },
    {
      name: "clears the password when only the environment names the host",
      saved: { host: undefined },
      input: { host: "irc.example.com", nick: "openclaw" },
      expected: { enabled: true, host: "irc.example.com", nick: "openclaw" },
    },
    {
      name: "clears the shared password when only accounts.default has the host",
      saved: { host: "irc.example.org", accounts: { default: { host: "irc.example.com" } } },
      input: { host: "irc.example.com", nick: "openclaw" },
      expected: {
        enabled: true,
        host: "irc.example.com",
        nick: "openclaw",
        accounts: { default: { host: "irc.example.com" } },
      },
    },
    {
      name: "clears saved settings for environment configuration",
      input: { useEnv: true, host: "irc.example.com" },
      expected: { enabled: true, host: "irc.example.com" },
    },
  ])("$name when an account is added again", ({ saved, input, expected }) => {
    vi.stubEnv("IRC_HOST", savedConnection.host);
    const cfg = ircConfig({ ...savedConnection, ...saved });
    expect(addAccountAgain(cfg, "default", input)).toEqual(ircConfig(expected));
  });

  it.each<[string, string, Pick<IrcAccountConfig, "enabled" | "host" | "password">]>([
    ["work", "work", { enabled: false }],
    ["work", "work", { host: "irc.example.org" }],
    ["work", "work", { password: "work-secret" }],
    ["Work", "work", {}],
    ["My Team", "my-team", { host: "irc.example.org", password: "team-secret" }],
  ])("changes only the options passed for %s when %s is added again with %j", (key, id, saved) => {
    const entry = { nick: "saved", channels: ["#saved"], ...saved };
    const input = { name: " Team ", host: entry.host ?? savedConnection.host, nick: "renamed" };
    const cfg = ircConfig({ ...savedConnection, accounts: { [key]: entry } });
    expect(addAccountAgain(cfg, id, input)).toEqual(
      ircConfig({
        ...savedConnection,
        accounts: { [key]: { ...entry, name: "Team", nick: "renamed", enabled: true } },
      }),
    );
  });

  it("saves the port and TLS setting that are repeated for a named account", () => {
    const cfg = ircConfig({ ...savedConnection, accounts: { work: { nick: "work" } } });
    const input = { host: savedConnection.host, port: "6667", tls: false, nick: "work" };
    expect(addAccountAgain(cfg, "work", input)).toEqual(
      ircConfig({
        ...savedConnection,
        accounts: { work: { nick: "work", port: 6667, tls: false, enabled: true } },
      }),
    );
  });

  it("clears a moved password when OpenClaw does not pass the config from before the move", () => {
    const input = { host: savedConnection.host, nick: "work" };
    const cfg = ircConfig({ accounts: { work: savedConnection } });
    const next: CoreConfig = ircSetupContract.applyAccountConfig({ cfg, accountId: "work", input });
    expect(next.channels?.irc?.accounts?.work).toEqual({ ...input, enabled: true });
  });

  it("does not give the shared password to a named account that moves to another server", () => {
    const cfg = ircConfig({ ...savedConnection, accounts: { work: { nick: "work" } } });
    const next = addAccountAgain(cfg, "work", { host: "irc.example.org", nick: "work" });
    expect(resolveIrcAccount({ cfg: next, accountId: "work" }).password).toBe("");
  });

  it("updates the account that the Gateway uses when two saved names share an id", () => {
    const team = { host: "irc.example.org", nick: "team" };
    const cfg = ircConfig({ enabled: false, accounts: { "My Team": team, "My-Team": team } });
    const next = addAccountAgain(cfg, "my-team", { host: team.host, nick: "renamed" });
    const used = resolveIrcAccount({ cfg: next, accountId: "my-team" });
    expect(used).toMatchObject({ nick: "renamed", enabled: true });
  });

  it("leaves the credentials of an account behind when its id moves to another server", () => {
    const work = {
      host: "irc.example.org",
      nick: "work",
      passwordFile: "/run/secrets/irc-work",
      nickserv: { password: "nickserv-secret" },
    };
    const input = { host: "irc.example.net", nick: "work" };
    const next = addAccountAgain(ircConfig({ accounts: { Work: work } }), "work", input);
    expect(next.channels?.irc?.accounts).toEqual({
      Work: work,
      work: { ...input, enabled: true },
    });
  });

  it("saves the host of a new named account that shares the default server", () => {
    const input = { host: savedConnection.host, nick: "work" };
    const next = addAccountAgain(ircConfig(savedConnection), "work", input);
    expect(next.channels?.irc?.accounts?.work).toEqual({ ...input, enabled: true });
  });

  it("configures host and nick via setup prompts", async () => {
    const { prompter } = createQueuedWizardPrompter({
      textValues: [
        "irc.libera.chat",
        "6700",
        "openclaw-bot",
        "openclaw",
        "OpenClaw Bot",
        "#openclaw, #ops",
        "#openclaw, #ops",
      ],
      selectValues: ["allowlist"],
      confirmValues: [true, false, false, false, true],
    });
    const result = await runSetupWizardConfigure({
      configure: ircConfigureAdapter.configure,
      cfg: {} as CoreConfig,
      prompter,
      options: {},
    });

    expect(result.accountId).toBe("default");
    expect(result.cfg.channels?.irc).toMatchObject({
      enabled: true,
      host: "irc.libera.chat",
      nick: "openclaw-bot",
      port: 6700,
      username: "openclaw",
      realname: "OpenClaw Bot",
      tls: true,
      channels: ["#openclaw", "#ops"],
      groupPolicy: "allowlist",
    });
    expect(Object.keys(result.cfg.channels?.irc?.groups ?? {})).toEqual(["#openclaw", "#ops"]);
  });

  it("rejects partial IRC setup wizard ports", async () => {
    const portPrompt = ircSetupWizard.textInputs?.find((step) => step.inputKey === "httpPort");
    if (!portPrompt?.validate) {
      throw new Error("expected IRC port prompt validator");
    }

    expect(portPrompt.validate({ value: "7000x" } as never)).toEqual(expect.any(String));
    expect(portPrompt.validate({ value: "+07000" } as never)).toBeUndefined();
    expect(portPrompt.validate({ value: "7000" } as never)).toBeUndefined();
  });

  it("writes DM allowFrom to top-level config for non-default account prompts", async () => {
    const { prompter } = createQueuedWizardPrompter({
      textValues: ["Alice, Bob!ident@example.org"],
    });

    const promptAllowFrom = ircConfigureAdapter.dmPolicy?.promptAllowFrom;
    if (!promptAllowFrom) {
      throw new Error("promptAllowFrom unavailable");
    }

    const cfg = ircConfig({
      accounts: { work: { host: "irc.libera.chat", nick: "openclaw-work" } },
    });

    const updated = await promptSetupWizardAllowFrom({
      promptAllowFrom,
      cfg,
      prompter,
      accountId: "work",
    });
    if (!updated) {
      throw new Error("expected IRC allowFrom setup to return updated config");
    }

    expect(updated.channels?.irc?.allowFrom).toEqual(["alice", "bob!ident@example.org"]);
    expect(updated.channels?.irc?.accounts?.work?.allowFrom).toBeUndefined();
  });

  it("keeps startAccount pending until abort, then stops the monitor", async () => {
    const stop = vi.fn();
    hoisted.monitorIrcProvider.mockResolvedValue({ stop });

    const { abort, task, isSettled } = startAccountAndTrackLifecycle({
      startAccount: ircPlugin.gateway!.startAccount!,
      account,
    });

    await expectStopPendingUntilAbort({
      waitForStarted: waitForStartedMocks(hoisted.monitorIrcProvider),
      isSettled,
      abort,
      task,
      stop,
    });
  });
});
