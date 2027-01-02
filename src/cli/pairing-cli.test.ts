import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { createTestConfigSnapshot } from "../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../config/types.js";
import { formatCliFailureLines } from "./failure-output.js";
import type { runWithLocalStateOwner } from "./local-state-owner.js";
import { registerPairingCli } from "./pairing-cli.js";
import { expectNoCalls } from "./program/program.test-helpers.js";

const mocks = vi.hoisted(() => ({
  runWithLocalStateOwner: vi.fn<typeof runWithLocalStateOwner>(),
  listChannelPairingRequests: vi.fn(),
  approveChannelPairingCode: vi.fn(),
  notifyPairingApproved: vi.fn(),
  resolveCommandConfigWithSecrets: vi.fn(),
  readRuntimeConfig: vi.fn<() => Promise<OpenClawConfig>>(),
  readConfigFileSnapshotForWrite: vi.fn(),
  replaceConfigFile: vi.fn(),
  normalizeChannelId: vi.fn((raw: string) =>
    ["telegram", "discord", "imessage"].includes(raw) ? raw : null,
  ),
  getPairingAdapter: vi.fn((channel: string) => ({
    idLabel: pairingIdLabels[channel] ?? "userId",
  })),
  listPairingChannels: vi.fn(() => ["telegram", "discord", "imessage"]),
}));

const {
  listChannelPairingRequests,
  approveChannelPairingCode,
  notifyPairingApproved,
  readConfigFileSnapshotForWrite,
  replaceConfigFile,
  listPairingChannels,
} = mocks;

const pairingIdLabels: Record<string, string> = {
  telegram: "telegramUserId",
  discord: "discordUserId",
};
const pairingRequest = {
  id: "123",
  code: "ABCDEFGH",
  createdAt: "2026-01-08T00:00:00Z",
  lastSeenAt: "2026-01-08T00:00:00Z",
};

function configSnapshot(ownerAllowFrom?: string[]) {
  const config = ownerAllowFrom ? { commands: { ownerAllowFrom } } : {};
  return { snapshot: createTestConfigSnapshot(config), writeOptions: {} };
}

function expectApproval(channel = "telegram", account = {}) {
  expect(approveChannelPairingCode).toHaveBeenCalledWith({
    channel,
    code: "ABCDEFGH",
    ...account,
    env: process.env,
    assertCurrent: expect.any(Function),
  });
}

vi.mock("../pairing/pairing-store.js", () => ({
  listChannelPairingRequests: mocks.listChannelPairingRequests,
  approveChannelPairingCode: mocks.approveChannelPairingCode,
}));

vi.mock("./local-state-owner.js", () => ({
  runWithLocalStateOwner: mocks.runWithLocalStateOwner,
}));

vi.mock("../channels/plugins/pairing.js", () => ({
  listPairingChannels: mocks.listPairingChannels,
  notifyPairingApproved: mocks.notifyPairingApproved,
  getPairingAdapter: mocks.getPairingAdapter,
}));

vi.mock("./command-config-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./command-config-resolution.js")>()),
  resolveCommandConfigWithSecrets: mocks.resolveCommandConfigWithSecrets,
}));

vi.mock("../channels/plugins/index.js", () => ({
  normalizeChannelId: mocks.normalizeChannelId,
}));

// mock-isolation: Pairing command fixtures own empty config and intercepted config writes.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: vi.fn().mockReturnValue({}),
  loadConfig: vi.fn().mockReturnValue({}),
  captureRuntimeConfigAsyncReader: () => mocks.readRuntimeConfig,
  readConfigFileSnapshotForWrite: mocks.readConfigFileSnapshotForWrite,
  replaceConfigFile: mocks.replaceConfigFile,
}));

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.clearAllMocks();
  mocks.runWithLocalStateOwner.mockReset().mockImplementation(async ({ runLocal }) =>
    runLocal({
      env: process.env,
      config: {},
      signal: new AbortController().signal,
      assertCurrent() {},
    }),
  );
  listChannelPairingRequests.mockResolvedValue([]);
  approveChannelPairingCode.mockResolvedValue({ id: "123", entry: pairingRequest });
  mocks.readRuntimeConfig.mockResolvedValue({});
  readConfigFileSnapshotForWrite.mockResolvedValue(configSnapshot());
  replaceConfigFile.mockResolvedValue(undefined);
  notifyPairingApproved.mockResolvedValue(undefined);
  mocks.resolveCommandConfigWithSecrets.mockImplementation(async ({ config }) => ({
    effectiveConfig: config,
  }));
});

async function runPairing(command: "list" | "approve", ...args: string[]) {
  const program = new Command();
  program.name("test").exitOverride();
  registerPairingCli(program);
  await program.parseAsync(["pairing", command, ...args], { from: "user" });
}

it("lists account-scoped requests with the channel's sender label", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  listChannelPairingRequests.mockResolvedValueOnce([
    { ...pairingRequest, code: "ABC123", meta: { username: "peter" } },
  ]);

  await runPairing("list", "--channel", "telegram", "--account", "yy");
  const output = log.mock.calls.map((call) => call.join(" ")).join("\n");
  expect(output).toContain("telegramUserId");
  expect(output).toContain("123");
  expect(listChannelPairingRequests).toHaveBeenCalledWith(
    "telegram",
    process.env,
    "yy",
    expect.any(Function),
  );
});

it("rejects conflicting positional and option channels for list", async () => {
  await expect(runPairing("list", "discord", "--channel", "telegram")).rejects.toThrow(
    'Conflicting pairing channels: "telegram" and "discord". Pass the channel either positionally or with --channel.',
  );

  expect(listChannelPairingRequests).not.toHaveBeenCalled();
});

it("defaults list to the sole available channel", async () => {
  listPairingChannels.mockReturnValueOnce(["slack"]);
  await runPairing("list");

  expect(listChannelPairingRequests).toHaveBeenCalledWith(
    "slack",
    process.env,
    undefined,
    expect.any(Function),
  );
});

it("renders the no-channel devices redirect without dispatch", async () => {
  listPairingChannels.mockReturnValueOnce([]);
  const error = await runPairing("list").catch((caught: unknown) => caught);
  const title = "The CLI command failed.";
  const argv = ["node", "openclaw", "pairing", "list"];
  const output = formatCliFailureLines({ title, error, argv, env: {} }).join("\n");
  expect(output).toContain("No chat DM pairing channels are configured.");
  expect(output).toContain("openclaw devices approve");
  expect(output).not.toMatch(/The CLI command failed\.|expected one of: \)|\(\)/u);
  expect(listChannelPairingRequests).not.toHaveBeenCalled();
});

it("lists supported channels when one is required but omitted", async () => {
  await expect(runPairing("list")).rejects.toThrow("expected one of: telegram, discord, imessage");
});

it("approves DM access without configuring an owner and prints the opt-in hint", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await runPairing("approve", "telegram", "ABCDEFGH");

  expectApproval();
  expect(replaceConfigFile).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([
    [`${theme.success("Approved")} ${theme.muted("telegram")} sender ${theme.command("123")}.`],
    [
      "Sender is not a command owner. Use --owner when approving to also set the first command owner.",
    ],
  ]);
});

it.each([
  { name: "unscoped sender", args: [], meta: undefined, ownerEntry: "telegram:123" },
  {
    name: "explicit account",
    args: ["--account", "work"],
    meta: undefined,
    ownerEntry: "account:telegram:work:123",
  },
  {
    name: "approved request's account",
    args: [],
    meta: { accountId: "work" },
    ownerEntry: "account:telegram:work:123",
  },
])("bootstraps the first owner with --owner using $name", async ({ args, meta, ownerEntry }) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  approveChannelPairingCode.mockResolvedValueOnce({
    id: "123",
    entry: { ...pairingRequest, meta },
  });

  await runPairing("approve", "telegram", "ABCDEFGH", "--owner", ...args);

  expect(replaceConfigFile.mock.calls[0]?.[0]).toMatchObject({
    sourceConfig: { commands: { ownerAllowFrom: [ownerEntry] } },
  });
  expect(log.mock.calls).toEqual([
    [`${theme.success("Approved")} ${theme.muted("telegram")} sender ${theme.command("123")}.`],
    [
      `${theme.success("Command owner configured")} ${theme.command(ownerEntry)} ${theme.muted("(commands.ownerAllowFrom was empty).")}`,
    ],
  ]);
});

it.each([
  { name: "without --owner", args: [], existingOwner: "discord:999", suggestedOwners: null },
  {
    name: "with an owner on another channel",
    args: ["--owner"],
    existingOwner: "discord:999",
    suggestedOwners: '["discord:999","telegram:123"]',
  },
  {
    name: "with an owner on another account",
    args: ["--owner", "--account", "personal"],
    existingOwner: "account:telegram:work:111",
    suggestedOwners: '["account:telegram:work:111","account:telegram:personal:123"]',
  },
])(
  "preserves the configured owners and reports the approval $name",
  async ({ args, existingOwner, suggestedOwners }) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const snapshot = configSnapshot([existingOwner]);
    readConfigFileSnapshotForWrite.mockResolvedValue(snapshot);
    mocks.readRuntimeConfig.mockResolvedValue(snapshot.snapshot.sourceConfig);

    await runPairing("approve", "telegram", "ABCDEFGH", ...args);

    expect(replaceConfigFile).not.toHaveBeenCalled();
    const lines = [
      `${theme.success("Approved")} ${theme.muted("telegram")} sender ${theme.command("123")}.`,
    ];
    if (suggestedOwners) {
      lines.push(
        "No command owner added because one is already configured. Ask the operator to run `openclaw config set commands.ownerAllowFrom '" +
          suggestedOwners +
          "'` in a terminal to make this sender a command owner.",
      );
    }
    expect(log.mock.calls).toEqual(lines.map((line) => [line]));
  },
);

it.each([
  {
    name: "forwards --account",
    args: ["--channel", "telegram", "--account", "yy", "ABCDEFGH"],
    channel: "telegram",
    account: { accountId: "yy" },
  },
  { name: "defaults to the sole channel", args: ["ABCDEFGH"], channel: "slack", account: {} },
])("approve $name", async ({ args, channel, account }) => {
  if (channel === "slack") {
    listPairingChannels.mockReturnValueOnce([channel]);
  }
  await runPairing("approve", ...args);
  expectApproval(channel, account);
});

it("rejects a whitespace-only --account for approve", async () => {
  await expect(
    runPairing("approve", "--channel", "telegram", "--account", "   ", "ABCDEFGH"),
  ).rejects.toThrow("--account must not be blank");

  expectNoCalls(approveChannelPairingCode, readConfigFileSnapshotForWrite, replaceConfigFile);
});

it.each(["", "   "])(
  "rejects a blank --channel for approve before approving or bootstrapping an owner",
  async (channel) => {
    await expect(
      runPairing("approve", "--channel", channel, "telegram", "ABCDEFGH", "--owner"),
    ).rejects.toThrow("--channel must not be blank");

    expectNoCalls(approveChannelPairingCode, readConfigFileSnapshotForWrite, replaceConfigFile);
  },
);

it("keeps approve usage error when multiple channels exist and channel is omitted", async () => {
  await expect(runPairing("approve", "ABCDEFGH")).rejects.toThrow("Usage:");
});

it("does not bootstrap, notify, or approve locally after OUTCOME_UNKNOWN", async () => {
  const reason = "OUTCOME_UNKNOWN";
  mocks.runWithLocalStateOwner.mockRejectedValueOnce(new Error(reason));

  await expect(
    runPairing("approve", "telegram", "ABCDEFGH", "--owner", "--notify"),
  ).rejects.toThrow(reason);

  expectNoCalls(approveChannelPairingCode, replaceConfigFile, notifyPairingApproved);
});

it("notifies the requester with the channel's resolved secrets", async () => {
  const resolvedConfig = { channels: { telegram: { botToken: "resolved-token" } } };
  mocks.resolveCommandConfigWithSecrets.mockResolvedValueOnce({ effectiveConfig: resolvedConfig });

  await runPairing("approve", "telegram", "ABCDEFGH", "--notify");

  expect(mocks.resolveCommandConfigWithSecrets).toHaveBeenCalledWith(
    expect.objectContaining({ commandName: "pairing approve" }),
  );
  expect(
    mocks.resolveCommandConfigWithSecrets.mock.calls[0]?.[0].targetIds.has(
      "channels.telegram.botToken",
    ),
  ).toBe(true);
  expect(notifyPairingApproved).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "telegram", id: "123", cfg: resolvedConfig }),
  );
});

it.each(["", "help"])("prints help for pairing %s", async (subcommand) => {
  const previousExitCode = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = new Command().exitOverride().configureOutput({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
  });
  registerPairingCli(program);
  try {
    process.exitCode = subcommand ? undefined : 1;
    const parsed = program.parseAsync(
      subcommand ? ["node", "openclaw", "pairing", subcommand] : ["node", "openclaw", "pairing"],
    );
    if (subcommand) {
      await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
    } else {
      await parsed;
      expect(process.exitCode).toBe(0);
    }
    expect(stdout.join("")).toContain("Usage: openclaw pairing [options] [command]");
    expect(stdout.join("")).toContain("  help [command]");
    expect(stderr).toEqual([]);
    expectNoCalls(listChannelPairingRequests, approveChannelPairingCode);
  } finally {
    process.exitCode = previousExitCode;
  }
});
