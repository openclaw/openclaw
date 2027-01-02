import { createQueuedWizardPrompter } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listMatrixDirectoryGroupsLive } from "./directory-live.js";
import { matrixOnboardingAdapter } from "./onboarding.js";
import {
  createConfiguredMatrixTopLevelConfig,
  matrixConfig,
  installMatrixScopedEnvShortcut,
  installMatrixOnboardingEnvRestoreHooks,
  runMatrixInteractiveConfigure as configureMatrix,
} from "./onboarding.test-harness.js";
import { installMatrixTestRuntime } from "./test-runtime.js";
import type { CoreConfig, MatrixConfig } from "./types.js";

vi.mock("./matrix/deps.js", () => ({
  ensureMatrixSdkInstalled: vi.fn(async () => {}),
  isMatrixSdkAvailable: vi.fn(() => true),
}));

vi.mock("./directory-live.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./directory-live.js")>()),
  listMatrixDirectoryGroupsLive: vi.fn(),
  listMatrixDirectoryPeersLive: vi.fn(async () => []),
}));

function assertConfigured(
  result: Awaited<ReturnType<typeof configureMatrix>>,
): asserts result is Exclude<typeof result, "skip"> {
  expect(result).not.toBe("skip");
  if (result === "skip") {
    throw new Error("expected configured Matrix account");
  }
}

async function configure(
  params: Omit<Parameters<typeof configureMatrix>[0], "cfg"> & { cfg?: CoreConfig },
) {
  const result = await configureMatrix({
    cfg: createConfiguredMatrixTopLevelConfig(),
    configured: true,
    ...params,
  });
  assertConfigured(result);
  return result;
}

function createMatrixWizard({
  textValues = [],
  ...answers
}: NonNullable<Parameters<typeof createQueuedWizardPrompter>[0]>) {
  const wizard = createQueuedWizardPrompter(answers);
  wizard.text.mockRejectedValue(new Error("unexpected Matrix wizard text prompt"));
  for (const answer of textValues) {
    wizard.text.mockResolvedValueOnce(answer);
  }
  return wizard;
}

function updatePrompter(inviteAutoJoin?: "off" | "allowlist", ...inviteTargets: string[]) {
  return createMatrixWizard({
    selectValues: inviteAutoJoin ? ["update", inviteAutoJoin] : ["update"],
    textValues: ["https://matrix.example.org", "OpenClaw Gateway", ...inviteTargets],
    confirmValues: [true, false, false, inviteAutoJoin !== undefined],
  });
}

describe("matrix onboarding", () => {
  installMatrixOnboardingEnvRestoreHooks();
  beforeEach(() => {
    installMatrixTestRuntime();
    vi.mocked(listMatrixDirectoryGroupsLive)
      .mockReset()
      .mockImplementation(async ({ query }) =>
        /^((room:)?#ops:example\.org|Project Room)$/u.test(query ?? "")
          ? [{ kind: "group", id: "!ops:example.org", name: query ?? undefined }]
          : [],
      );
  });

  it("routes env-shortcut add-account flow through Matrix invite auto-join setup", async () => {
    installMatrixScopedEnvShortcut();
    const { prompter } = createMatrixWizard({
      selectValues: ["add-account", "allowlist", "allowlist"],
      textValues: ["ops", "!ops-room:example.org", "#ops-invites:example.org"],
      confirmValues: [true, true, false, true],
    });

    const result = await configure({
      cfg: matrixConfig({
        accounts: {
          default: {
            homeserver: "https://matrix.main.example.org",
            accessToken: "main-token",
          },
        },
      }),
      prompter,
      shouldPromptAccountIds: true,
    });

    expect(result.accountId).toBe("ops");
    const opsAccount = result.cfg.channels?.matrix?.accounts?.ops;
    expect(opsAccount).toMatchObject({
      enabled: true,
      groupPolicy: "allowlist",
      autoJoin: "allowlist",
      groups: { "!ops-room:example.org": { enabled: true } },
      autoJoinAllowlist: ["#ops-invites:example.org"],
    });
    expect(opsAccount?.homeserver).toBeUndefined();
    expect(opsAccount?.accessToken).toBeUndefined();
  });

  it("prompts for private-network access when onboarding an internal http homeserver", async () => {
    const { prompter } = createMatrixWizard({
      selectValues: ["token"],
      textValues: ["http://localhost.localdomain:8008", "ops-token", ""],
      confirmValues: [true],
    });
    const result = await configure({ cfg: {}, configured: false, prompter });

    expect(result.cfg.channels?.matrix).toMatchObject({
      homeserver: "http://localhost.localdomain:8008",
      accessToken: "ops-token",
      network: { dangerouslyAllowPrivateNetwork: true },
    });
  });

  it.each(["token", "password"])("marks the %s prompt as sensitive", async (authMode) => {
    const secret = "test-" + authMode;
    const identity = authMode === "password" ? ["@test:example.org"] : [];
    const { prompter, text } = createMatrixWizard({
      selectValues: [authMode],
      textValues: ["https://matrix.example.org", ...identity, secret, ""],
    });

    const result = await configure({ cfg: {}, configured: false, prompter });
    expect(result.cfg.channels?.matrix?.[authMode === "token" ? "accessToken" : "password"]).toBe(
      secret,
    );
    const options = text.mock.calls[1 + identity.length]?.[0];
    expect(options).toMatchObject({ sensitive: true });
    expect(options).not.toHaveProperty("initialValue");
  });

  it("preserves SecretRef access tokens when keeping existing credentials", async () => {
    process.env.MATRIX_ACCESS_TOKEN = "env-token";

    const accessToken = { source: "env", provider: "default", id: "MATRIX_ACCESS_TOKEN" } as const;
    const result = await configure({
      cfg: {
        ...createConfiguredMatrixTopLevelConfig({ accessToken }),
        secrets: { defaults: { env: "default" } },
      } as CoreConfig,
      prompter: updatePrompter().prompter,
    });
    expect(result.cfg.channels?.matrix?.accessToken).toEqual(accessToken);
  });

  it("promotes the raw default key and writes allowlists to the selected Matrix account", async () => {
    const legacy = {
      homeserver: "https://matrix.main.example.org",
      userId: "@main:example.org",
      accessToken: "main-token",
      avatarUrl: "mxc://matrix.main.example.org/main-avatar",
    };
    const support = {
      homeserver: "https://matrix.support.example.org",
      accessToken: "support-token",
    };
    const result = await configure({
      cfg: matrixConfig({
        ...legacy,
        accounts: { Default: { enabled: true, deviceName: "Legacy raw key" }, support },
      }),
      prompter: createMatrixWizard({
        selectValues: ["add-account", "token", "allowlist", "allowlist"],
        textValues: [
          "ops",
          "https://matrix.ops.example.org",
          "ops-token",
          "Ops Gateway",
          "@alice:example.org",
          "!ops-room:example.org",
          "#ops-invites:example.org",
        ],
        confirmValues: [false, true, false, true],
      }).prompter,
      shouldPromptAccountIds: true,
      forceAllowFrom: true,
    });

    expect(result.accountId).toBe("ops");
    const matrix = result.cfg.channels?.matrix;
    expect(matrix?.accounts?.Default).toMatchObject({
      ...legacy,
      enabled: true,
      deviceName: "Legacy raw key",
    });
    expect(matrix?.accounts?.default).toBeUndefined();
    expect(matrix?.accounts?.support).toMatchObject(support);
    expect(result.cfg.channels?.matrix?.accounts?.ops).toMatchObject({
      name: "ops",
      homeserver: "https://matrix.ops.example.org",
      accessToken: "ops-token",
      deviceName: "Ops Gateway",
      dm: { policy: "allowlist", allowFrom: ["@alice:example.org"] },
      groupPolicy: "allowlist",
      autoJoin: "allowlist",
      autoJoinAllowlist: ["#ops-invites:example.org"],
      groups: { "!ops-room:example.org": { enabled: true } },
    });
    expect(result.cfg.channels?.["matrix"]?.dm).toBeUndefined();
    expect(result.cfg.channels?.["matrix"]?.groups).toBeUndefined();
  });

  const namedAccount = (name: string) => ({
    homeserver: `https://matrix.${name}.example.org`,
    accessToken: `${name}-token`,
  });

  const room = "!ops:example.org";
  const otherRoom = "!other:example.org";
  const alias = "#ops:example.org";
  const alice = { users: ["@alice:example.org"], requireMention: false };
  const off = { enabled: false };
  const bob = { users: ["@bob:example.org"] };
  const ops = (account: MatrixConfig = {}): MatrixConfig => ({
    defaultAccount: "ops",
    accounts: { ops: { ...namedAccount("ops"), ...account } },
  });
  const configureRooms = async (
    saved: MatrixConfig,
    options: { enter?: string; yes?: boolean; people?: string; groupPolicy?: "open" } = {},
  ) => {
    const { prompter, note } = createMatrixWizard({ selectValues: ["update", "allowlist"] });
    const asked: string[] = [];
    vi.mocked(prompter.confirm).mockImplementation(async ({ message }) => {
      if (message.startsWith("The bot answers no one in ")) {
        asked.push(message);
        return options.yes ?? options.people !== undefined;
      }
      return (
        message.includes("Keep them?") ||
        (message.includes("rooms access") && options.enter !== undefined)
      );
    });
    vi.mocked(prompter.text).mockImplementation(async ({ message, initialValue, validate }) => {
      if (message.startsWith("Matrix users the bot answers in ")) {
        expect(initialValue).toBeUndefined();
        expect(validate?.(options.people ?? "")).toBeUndefined();
        return options.people ?? "";
      }
      return message.startsWith("Matrix rooms")
        ? (options.enter ?? "")
        : "https://matrix.example.org";
    });
    const { channels } = matrixConfig({ ...namedAccount("main"), ...saved });
    const defaults = { groupPolicy: options.groupPolicy };
    const result = await configure({ cfg: { channels: { ...channels, defaults } }, prompter });
    const matrix = result.cfg.channels?.matrix;
    const account = saved.accounts ? matrix?.accounts?.ops : matrix;
    const notes = note.mock.calls.filter(([, title]) => title === "Matrix rooms");
    return { matrix, account, asked, notes: notes.map(([message]) => message) };
  };
  const question = (names: string) => [
    `The bot answers no one in ${names} yet. Add people it answers there?`,
  ];

  it.each<{
    name: string;
    saved: MatrixConfig;
    enter?: string;
    names?: string;
    groups?: MatrixConfig["groups"];
    rooms?: MatrixConfig["rooms"];
  }>([
    {
      name: "an entered room",
      saved: {},
      enter: room,
      groups: { [room]: { enabled: true, ...bob } },
    },
    {
      name: "a room entered by alias",
      saved: {},
      enter: alias,
      names: `${alias} (${room})`,
      groups: { [room]: { enabled: true, ...bob } },
    },
    {
      name: "a room entered in place of its alias",
      saved: { groups: { [alias]: alice } },
      enter: room,
      groups: { [room]: { enabled: true, ...bob } },
    },
    {
      name: "a saved room",
      saved: {
        dm: { allowFrom: ["@dm:example.org"] },
        groups: { [room]: { requireMention: false } },
      },
      groups: { [room]: { requireMention: false, ...bob } },
    },
    {
      name: "a room with blank users",
      saved: { groups: { [room]: { users: [" "] } } },
      groups: { [room]: bob },
    },
    {
      name: "a room next to other rooms",
      saved: { groups: { [otherRoom]: alice, "!off:example.org": off, [room]: {} } },
      groups: { [otherRoom]: alice, "!off:example.org": off, [room]: bob },
    },
    {
      name: "a room shared with other accounts only",
      saved: { groups: { [room]: off }, ...ops({ groups: {} }) },
      enter: room,
      groups: { [room]: { enabled: true, ...bob } },
    },
    {
      name: "a room under the older rooms key",
      saved: { rooms: { [room]: {} } },
      rooms: { [room]: bob },
    },
    {
      name: "an open room limited by allowlistOnly",
      saved: { groupPolicy: "open", allowlistOnly: true, groups: { [room]: {} } },
      groups: { [room]: bob },
    },
    {
      name: "a room of a named account",
      saved: ops({ groups: { [room]: {} } }),
      groups: { [room]: bob },
    },
    {
      name: "a room shared with a named account",
      saved: { groups: { [room]: alice, [otherRoom]: {} }, ...ops() },
      names: otherRoom,
      groups: { [otherRoom]: bob },
    },
  ])("saves the people to answer in $name", async ({ saved, enter, names, groups, rooms }) => {
    const people = bob.users.join(", ");
    const { matrix, account, asked } = await configureRooms(saved, { enter, people });
    expect(asked).toEqual(question(names ?? room));
    expect(account?.groups).toEqual(groups);
    expect(account?.rooms).toEqual(rooms);
    expect(account).not.toHaveProperty("groupAllowFrom");
    if (saved.accounts) {
      expect(matrix?.groups).toEqual(saved.groups);
    }
  });

  it("asks when the list for all rooms holds only blanks", async () => {
    const result = await configureRooms({ groupAllowFrom: [""], groups: { [room]: {} } });
    expect(result.asked).toEqual(question(room));
    expect(result.matrix?.groupAllowFrom).toEqual([""]);
  });

  it.each([
    { name: "the answer is no", yes: false },
    { name: "the people are left blank", yes: true },
  ])("says who is ignored when $name", async ({ yes }) => {
    const enter = `${room}, ${otherRoom}`;
    const { matrix, asked, notes } = await configureRooms({}, { enter, yes });
    expect(asked).toEqual(question(`${room}, ${otherRoom}`));
    expect(notes.at(-1)).toBe(
      `The bot ignores everyone in ${room}, ${otherRoom}. To add people, run this setup again.`,
    );
    expect(matrix?.groups).toEqual({ [room]: { enabled: true }, [otherRoom]: { enabled: true } });
    expect(matrix).not.toHaveProperty("groupAllowFrom");
  });

  it("names saved entries without an ID and does not look them up", async () => {
    const groups = { [alias]: {}, "Project Room": {}, "*": {}, "#b:example.org": alice };
    const { matrix, asked, notes } = await configureRooms({ groups });
    expect(asked).toEqual([]);
    expect(notes).toEqual([
      expect.stringContaining(`confirm these rooms: ${alias}, Project Room, *. The bot may`),
    ]);
    expect(matrix?.groups).toEqual(groups);
    expect(listMatrixDirectoryGroupsLive).not.toHaveBeenCalled();
  });

  it.each<{ name: string; saved: MatrixConfig; groupPolicy?: "open" }>([
    { name: "a saved list", saved: { groupAllowFrom: alice.users } },
    { name: "a shared list", saved: { groupAllowFrom: alice.users, ...ops() } },
    { name: "a list of the account", saved: ops({ groupAllowFrom: alice.users }) },
    { name: "room users", saved: { groups: { [room]: alice } } },
    { name: "switched-off rooms", saved: { groups: { [room]: off } } },
    { name: "no rooms", saved: { groups: {} } },
    { name: "open rooms", saved: { groupPolicy: "open" } },
    { name: "open rooms by default", saved: {}, groupPolicy: "open" },
    { name: "disabled rooms", saved: { groupPolicy: "disabled", allowlistOnly: true } },
  ])("does not ask for people with $name", async ({ saved, groupPolicy }) => {
    const { asked, notes } = await configureRooms(
      { groups: { [room]: {} }, ...saved },
      { groupPolicy },
    );
    expect(asked).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each<{
    name: string;
    saved: MatrixConfig;
    enter: string;
    groups: MatrixConfig["groups"];
  }>([
    {
      name: "users and other settings",
      saved: { groups: { [room]: alice } },
      enter: `${room}, ${otherRoom}`,
      groups: { [room]: alice, [otherRoom]: { enabled: true } },
    },
    {
      name: "a switched-off room",
      saved: { groups: { [room]: off } },
      enter: `room:${room}, ${otherRoom}`,
      groups: { [room]: off, [otherRoom]: { enabled: true } },
    },
    {
      name: "the first of two entries for one ID",
      saved: { groups: { [`room:${room}`]: off, [room]: alice } },
      enter: room,
      groups: { [room]: off },
    },
    {
      name: "the ID that is entered by alias",
      saved: { groups: { [alias]: alice, [room]: off } },
      enter: alias,
      groups: { [room]: off },
    },
    {
      name: "rooms under the older key",
      saved: { rooms: { [room]: alice } },
      enter: room,
      groups: { [room]: alice },
    },
    {
      name: "shared rooms without copying them",
      saved: { groups: { [room]: off, "!b:example.org": alice }, ...ops() },
      enter: `${room}, !b:example.org, ${otherRoom}`,
      groups: { [room]: {}, "!b:example.org": {}, [otherRoom]: { enabled: true } },
    },
    {
      name: "the account's own part of a shared room",
      saved: { groups: { [room]: alice }, ...ops({ groups: { [room]: { skills: ["a"] } } }) },
      enter: `${room}, ${otherRoom}`,
      groups: { [room]: { skills: ["a"] }, [otherRoom]: { enabled: true } },
    },
    {
      name: "nothing of an alias, a room name or *",
      saved: {
        dangerouslyAllowNameMatching: true,
        groups: { [alias]: alice, "Project Room": alice, "*": alice },
      },
      enter: `${alias}, Project Room, *`,
      groups: { [room]: { enabled: true }, "*": { enabled: true } },
    },
    {
      name: "nothing of two aliases when only one is found",
      saved: { groups: { "#b:example.org": off, [alias]: alice } },
      enter: `#b:example.org, ${alias}`,
      groups: { [room]: { enabled: true }, "#b:example.org": { enabled: true } },
    },
    {
      name: "nothing of a key that the bot does not read as an ID",
      saved: { groups: { [`room:room:${room}`]: alice } },
      enter: room,
      groups: { [room]: { enabled: true } },
    },
  ])("keeps $name when the room list changes", async ({ saved, enter, groups }) => {
    const { matrix, account } = await configureRooms(saved, { enter });
    expect(account?.groups).toEqual(groups);
    expect(account?.rooms).toBeUndefined();
    if (saved.accounts) {
      expect(matrix?.groups).toEqual(saved.groups);
    }
  });

  it("keeps rooms listed by ID when the server does not answer", async () => {
    vi.mocked(listMatrixDirectoryGroupsLive).mockRejectedValue(new Error("offline"));
    const { matrix } = await configureRooms(
      { groups: { [alias]: alice, [room]: off } },
      { enter: `${alias}, room:${room}` },
    );
    expect(matrix?.groups).toEqual({ [alias]: { enabled: true }, [`room:${room}`]: off });
  });

  it("does not ask for people who a shared entry for the same ID would override", async () => {
    const saved = { groups: { [`room:${room}`]: alice }, ...ops() };
    const { account, asked, notes } = await configureRooms(saved, { enter: room });
    expect(asked).toEqual([]);
    expect(notes).toEqual([`Resolved: ${room}`]);
    expect(account?.groups).toEqual({ [room]: { enabled: true } });
  });

  it("looks up each listed alias once", async () => {
    await configureRooms({ groups: { [alias]: {}, [room]: {} } }, { enter: `${alias}, ${room}` });
    expect(listMatrixDirectoryGroupsLive).toHaveBeenCalledTimes(1);
  });

  it("clears Matrix invite auto-join allowlists when switching auto-join off", async () => {
    const result = await configure({
      cfg: createConfiguredMatrixTopLevelConfig({
        autoJoin: "allowlist",
        autoJoinAllowlist: ["#ops:example.org"],
      }),
      prompter: updatePrompter("off").prompter,
    });

    expect(result.cfg.channels?.matrix?.autoJoin).toBe("off");
    expect(result.cfg.channels?.matrix?.autoJoinAllowlist).toBeUndefined();
  });

  it("re-prompts Matrix invite auto-join allowlists until entries are stable invite targets", async () => {
    const rejected = "!, Project Room";
    const { prompter, note, text } = updatePrompter("allowlist", rejected, "#ops:example.org");
    const result = await configure({ prompter });
    expect(text).toHaveBeenCalledTimes(4);
    expect(result.cfg.channels?.matrix?.autoJoin).toBe("allowlist");
    expect(result.cfg.channels?.matrix?.autoJoinAllowlist).toEqual(["#ops:example.org"]);
    expect(note).toHaveBeenCalledWith(expect.stringContaining(rejected), expect.any(String));
  });

  it("accepts a room version 12 auto-join target (no :server suffix) on the first entry", async () => {
    const { prompter, text } = updatePrompter(
      "allowlist",
      "!UIZ0YzC99dC1AyEM6mGl0_XNP8u8xeCCt_Zk8Uhkp70",
    );
    const result = await configure({ prompter });
    expect(text).toHaveBeenCalledTimes(3);
    expect(result.cfg.channels?.matrix?.autoJoin).toBe("allowlist");
    expect(result.cfg.channels?.matrix?.autoJoinAllowlist).toEqual([
      "!UIZ0YzC99dC1AyEM6mGl0_XNP8u8xeCCt_Zk8Uhkp70",
    ]);
  });

  it("reports account-scoped DM config keys for named accounts", () => {
    const resolveConfigKeys = matrixOnboardingAdapter.dmPolicy?.resolveConfigKeys;
    if (resolveConfigKeys === undefined) {
      throw new Error("expected matrix DM policy config-key resolver");
    }

    expect(
      resolveConfigKeys(
        matrixConfig({
          accounts: {
            default: { homeserver: "https://matrix.main.example.org" },
            ops: { homeserver: "https://matrix.ops.example.org" },
          },
        }),
        "ops",
      ),
    ).toEqual({
      policyKey: "channels.matrix.accounts.ops.dm.policy",
      allowFromKey: "channels.matrix.accounts.ops.dm.allowFrom",
    });
  });

  it.each([true, false])(
    "reports named-account status with explicit default=%s",
    async (selected) => {
      expect(
        await matrixOnboardingAdapter.getStatus({
          cfg: matrixConfig({
            defaultAccount: selected ? "ops" : undefined,
            accounts: {
              ...(!selected ? { assistant: namedAccount("assistant") } : {}),
              ops: namedAccount("ops"),
            },
          }),
          accountOverrides: {},
        }),
      ).toMatchObject({
        configured: selected,
        ...(!selected && {
          statusLines: expect.arrayContaining([
            expect.stringContaining("channels.matrix.defaultAccount"),
          ]),
        }),
      });
    },
  );
});
