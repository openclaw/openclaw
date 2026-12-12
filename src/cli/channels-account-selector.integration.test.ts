// Proves the shipped Commander topology reaches each state-mutating channel owner.
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRuntime } from "../runtime.js";
import { registerChannelsCli } from "./channels-cli.js";
import { ExpectedCliError } from "./expected-cli-error.js";

const requireValidConfigForWrite = vi.hoisted(() => vi.fn(async () => null));

vi.mock("../commands/config-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/config-validation.js")>()),
  requireValidConfigForWrite,
}));

async function runChannelMutation(verb: string, options: { channel?: string; account?: string }) {
  const args = ["channels", verb];
  if (options.channel !== undefined) {
    args.push("--channel", options.channel);
  }
  if (options.account !== undefined) {
    args.push("--account", options.account);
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
  const run = runChannelMutation("add", { channel: "whatsapp", account: "客服" });

  await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(run).rejects.toThrow("--account must be a valid account ID");
  expect(requireValidConfigForWrite).not.toHaveBeenCalled();
});

it.each(["default", "Support", "Team Chat"])(
  "keeps a usable channels add account ID %s",
  async (account) => {
    await runChannelMutation("add", { channel: "whatsapp", account });

    expect(requireValidConfigForWrite).toHaveBeenCalledTimes(1);
  },
);
