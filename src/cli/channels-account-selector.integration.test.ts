// Proves the shipped Commander topology reaches each state-mutating channel owner.
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTestChannelRegistry } from "../channels/message-access/host-ingress.test-support.js";
import { createTestConfigSnapshot } from "../commands/test-runtime-config-helpers.js";
import { defaultRuntime } from "../runtime.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { registerChannelsCli } from "./channels-cli.js";
import { ExpectedCliError } from "./expected-cli-error.js";

const requireValidConfigForWrite = vi.hoisted(() =>
  vi.fn<typeof import("../commands/config-validation.js").requireValidConfigForWrite>(
    async () => null,
  ),
);

vi.mock("../commands/config-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/config-validation.js")>()),
  requireValidConfigForWrite,
}));

vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: vi.fn(async () => {
    throw new Error("gateway closed");
  }),
}));

async function runChannelMutation(
  verb: string,
  options: { channel?: string; account?: string; name?: string },
) {
  const args = ["channels", verb];
  if (options.channel !== undefined) {
    args.push("--channel", options.channel);
  }
  if (options.account !== undefined) {
    args.push("--account", options.account);
  }
  if (options.name !== undefined) {
    args.push("--name", options.name);
  }
  if (verb === "remove") {
    args.push("--delete");
  }
  const program = new Command()
    .name("openclaw")
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeErr: () => undefined });
  await registerChannelsCli(program, ["node", "openclaw", ...args]);
  await program.parseAsync(args, { from: "user" });
}

beforeEach(() => {
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
  vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  requireValidConfigForWrite.mockClear();
});

describe.each(["add", "remove", "login", "logout"])("channels %s account selection", (verb) => {
  it.each(["", "   "])("rejects an explicit blank before loading config", async (account) => {
    const run = runChannelMutation(verb, { channel: "telegram", account });
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toThrow("--account must not be blank");
    expect(requireValidConfigForWrite).not.toHaveBeenCalled();
  });

  it("keeps an omitted account on the default-selection path", async () => {
    await runChannelMutation(verb, { channel: "telegram" });

    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
    expect(requireValidConfigForWrite).toHaveBeenCalledTimes(1);
  });
});

it("rejects a display name with no usable account ID before deleting the default account", async () => {
  const run = runChannelMutation("remove", { channel: "telegram", account: "客服" });

  await expect(run).rejects.toThrow("--account");
  expect(requireValidConfigForWrite).not.toHaveBeenCalled();
});

describe("channels logout account selection", () => {
  async function logout(account: string) {
    requireValidConfigForWrite.mockResolvedValueOnce({
      snapshot: createTestConfigSnapshot({}),
      writeOptions: {},
    });
    const logoutAccount = vi.fn(async () => ({ cleared: true }));
    const base = createChannelTestPluginBase({ id: "test-chat" });
    const plugin = {
      ...base,
      config: { ...base.config, listAccountIds: () => ["default", "工作"] },
      gateway: { logoutAccount },
    };
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
    const failure = await withTestChannelRegistry(plugin, () =>
      runChannelMutation("logout", { channel: plugin.id, account }),
    ).catch((error: unknown) => error);
    return { failure, logoutAccount };
  }

  it.each(["客服", "!!!", "__proto__"])(
    "rejects unlisted account %j before clearing the default account",
    async (account) => {
      const { failure, logoutAccount } = await logout(account);

      expect(failure).toBeInstanceOf(ExpectedCliError);
      expect(failure).toHaveProperty("message", expect.stringContaining("Invalid --account"));
      expect(logoutAccount).not.toHaveBeenCalled();
    },
  );

  it.each(["工作", "work"])("logs out account %j", async (account) => {
    const { failure, logoutAccount } = await logout(account);

    expect(failure).toBeUndefined();
    expect(logoutAccount).toHaveBeenCalledWith(expect.objectContaining({ accountId: account }));
  });
});

const whitespace = [" ", "\t", "\r\n", "\u00a0", "\u3000"];
const blankChannels = [
  "",
  ...whitespace,
  ...whitespace.flatMap((left) => whitespace.map((right) => `${left}${right}`)),
];

describe.each(["login", "logout"])("channels %s channel selection", (verb) => {
  it.each(blankChannels)("rejects blank channel %j before loading config", async (channel) => {
    const failure = await runChannelMutation(verb, { channel }).catch((error: unknown) => error);

    expect(requireValidConfigForWrite).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(ExpectedCliError);
    expect(failure).toHaveProperty("message", "--channel must not be blank");
  });

  it("keeps an omitted channel on the config-loading path", async () => {
    await runChannelMutation(verb, {});

    expect(defaultRuntime.error).not.toHaveBeenCalled();
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
    expect(requireValidConfigForWrite).toHaveBeenCalledTimes(1);
  });
});

it("rejects an explicit account that would fall back to default before channels add loads config", async () => {
  const run = runChannelMutation("add", { channel: "whatsapp", account: "客服", name: "New" });

  await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(run).rejects.toThrow("--account must be a valid account ID");
  expect(requireValidConfigForWrite).not.toHaveBeenCalled();
});

it.each([undefined, "default", "Support", "Team Chat"])(
  "passes the original channels add account %j to setup",
  async (account) => {
    requireValidConfigForWrite.mockResolvedValueOnce({
      snapshot: createTestConfigSnapshot({}),
      writeOptions: {},
    });
    const resolveAccountId = vi.fn(() => "default");
    const plugin = {
      ...createChannelTestPluginBase({ id: "test-chat" }),
      setup: {
        resolveAccountId,
        validateInput: () => "Stop before writing",
        applyAccountConfig: () => ({}),
      },
    };
    await withTestChannelRegistry(plugin, () =>
      runChannelMutation("add", { channel: plugin.id, account, name: "New" }),
    );
    expect(resolveAccountId).toHaveBeenCalledWith(expect.objectContaining({ accountId: account }));
  },
);
