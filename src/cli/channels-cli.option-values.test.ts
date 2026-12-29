import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerChannelsCli } from "./channels-cli.js";

const addCommand = vi.hoisted(() => vi.fn(async () => undefined));
const channelsResolveCommandMock = vi.hoisted(() => vi.fn(async () => undefined));
const channelsCapabilitiesCommandMock = vi.hoisted(() => vi.fn(async () => undefined));
const channelsLogsCommandMock = vi.hoisted(() => vi.fn(async () => undefined));

// mock-isolation: Exercise registration without reading installed plugins or user state.
vi.mock("../plugins/channel-catalog-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/channel-catalog-registry.js")>()),
  listChannelCatalogEntries: () => [
    {
      channel: {
        id: "matrix",
        setup: {
          fields: [
            {
              key: "homeserver",
              kind: "string",
              cli: { flags: "--homeserver <url>", description: "Matrix homeserver URL" },
            },
          ],
        },
      },
    },
  ],
}));

// mock-isolation: Keep catalog discovery outside this command parsing fixture.
vi.mock("../channels/plugins/catalog.js", () => ({
  listRawChannelPluginCatalogEntries: () => [],
}));

// mock-isolation: Observe parsed options without writing account configuration.
vi.mock("../commands/channels/add.js", () => ({ channelsAddCommand: addCommand }));

// mock-isolation: Observe resolve option parsing without reading channel plugins or contacting resolvers.
vi.mock("../commands/channels/resolve.js", () => ({
  channelsResolveCommand: channelsResolveCommandMock,
}));
// mock-isolation: Observe capabilities option parsing without loading channel plugins or config.
vi.mock("../commands/channels/capabilities.js", () => ({
  channelsCapabilitiesCommand: channelsCapabilitiesCommandMock,
}));
// mock-isolation: Observe logs option parsing without reading the gateway log file.
vi.mock("../commands/channels/logs.js", () => ({
  channelsLogsCommand: channelsLogsCommandMock,
}));

// mock-isolation: Login and logout are unrelated to add-command argument parsing.
vi.mock("./channel-auth.js", () => ({ runChannelLogin: vi.fn(), runChannelLogout: vi.fn() }));

afterEach(() => vi.clearAllMocks());

it.each([
  { label: "empty name", selection: ["--name", "", "--channel", "matrix"], expected: { name: "" } },
  {
    label: "terminator-like name",
    selection: ["--name", "--", "--channel", "matrix"],
    expected: { name: "--" },
  },
  ...["name", "account", "agent"].flatMap((field) =>
    ["--channel", "--channel=signal"].map((value) => ({
      label: `${field}=${value}`,
      selection: ["matrix", `--${field}`, value],
      expected: { [field]: value },
    })),
  ),
  {
    label: "explicit override",
    selection: ["telegram", "--channel", "matrix", "--name=work"],
    expected: { name: "work" },
  },
])("registers the selected channel's options with $label", async ({ selection, expected }) => {
  const args = ["channels", "add", ...selection, "--homeserver", "https://matrix.example.org"];
  const program = new Command().name("openclaw").exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  await registerChannelsCli(program, ["node", "openclaw", ...args]);
  await program.parseAsync(args, { from: "user" });

  expect(addCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      channel: "matrix",
      homeserver: "https://matrix.example.org",
      ...expected,
    }),
    expect.anything(),
    { hasFlags: true },
  );
});

it.each(["", "   "])(
  "rejects blank resolve --channel %j during option parsing before action runs",
  async (channel) => {
    const args = ["channels", "resolve", "--channel", channel, "@alice", "--json"];
    const program = new Command().name("openclaw").exitOverride();
    program.configureOutput({ writeErr: () => undefined });
    await registerChannelsCli(program, ["node", "openclaw", ...args]);
    await expect(program.parseAsync(args, { from: "user" })).rejects.toMatchObject({
      message: "--channel must not be blank",
    });
    expect(channelsResolveCommandMock).not.toHaveBeenCalled();
  },
);

it.each(["", "   "])(
  "rejects blank capabilities --channel %j during option parsing before action runs",
  async (channel) => {
    const args = ["channels", "capabilities", "--channel", channel, "--json"];
    const program = new Command().name("openclaw").exitOverride();
    program.configureOutput({ writeErr: () => undefined });
    await registerChannelsCli(program, ["node", "openclaw", ...args]);
    await expect(program.parseAsync(args, { from: "user" })).rejects.toMatchObject({
      message: "--channel must not be blank",
    });
    expect(channelsCapabilitiesCommandMock).not.toHaveBeenCalled();
  },
);

it.each(["", "   "])(
  "rejects blank logs --channel %j during option parsing before action runs",
  async (channel) => {
    const args = ["channels", "logs", "--channel", channel, "--json"];
    const program = new Command().name("openclaw").exitOverride();
    program.configureOutput({ writeErr: () => undefined });
    await registerChannelsCli(program, ["node", "openclaw", ...args]);
    await expect(program.parseAsync(args, { from: "user" })).rejects.toMatchObject({
      message: "--channel must not be blank",
    });
    expect(channelsLogsCommandMock).not.toHaveBeenCalled();
  },
);
