import { createQueuedWizardPrompter } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  beforeEach(() => installMatrixTestRuntime());

  it("routes env-shortcut add-account flow through Matrix invite auto-join setup", async () => {
    installMatrixScopedEnvShortcut();
    const { prompter } = createMatrixWizard({
      selectValues: ["add-account", "allowlist", "allowlist"],
      textValues: ["ops", "!ops-room:example.org", "#ops-invites:example.org"],
      confirmValues: [true, true, true],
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
        confirmValues: [false, true, true],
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
  const shared = `room:${room}`;
  const alice = { users: ["@alice:example.org"] };
  const ops = (account: MatrixConfig = {}): MatrixConfig => ({
    defaultAccount: "ops",
    accounts: { ops: { ...namedAccount("ops"), ...account } },
  });
  const configureRooms = async (
    saved: MatrixConfig,
    options: { enter?: string; groupPolicy?: "open" } = {},
  ) => {
    const { prompter, note } = createMatrixWizard({ selectValues: ["update", "allowlist"] });
    vi.mocked(prompter.confirm).mockImplementation(
      async ({ message }) =>
        message.includes("Keep them?") ||
        (message.includes("rooms access") && options.enter !== undefined),
    );
    vi.mocked(prompter.text).mockImplementation(async ({ message }) =>
      message.startsWith("Matrix rooms") ? (options.enter ?? "") : "https://matrix.example.org",
    );
    const { channels } = matrixConfig({ ...namedAccount("main"), ...saved });
    const defaults = { groupPolicy: options.groupPolicy };
    const result = await configure({ cfg: { channels: { ...channels, defaults } }, prompter });
    const notes = note.mock.calls.map(([message]) => String(message));
    return {
      matrix: result.cfg.channels?.matrix,
      silent: notes.filter((message) => message.startsWith("These room entries allow no one yet")),
    };
  };
  const silentNote = (names: string) => [
    `These room entries allow no one yet: ${names}\nThe bot ignores everyone in a room where no one is allowed. How to allow people:\nhttps://docs.openclaw.ai/channels/matrix/access-control#allow-room-users`,
  ];

  it.each<{ name: string; saved: MatrixConfig; names?: string }>([
    {
      name: "several rooms in their saved order",
      saved: { groups: { [otherRoom]: {}, "!b:example.org": alice, [room]: { enabled: true } } },
      names: `${otherRoom}, ${room}`,
    },
    { name: "a room with blank users", saved: { groups: { [room]: { users: [" "] } } } },
    {
      name: "a room next to a blank list",
      saved: { groupAllowFrom: [""], groups: { [room]: {} } },
    },
    { name: "a room under the older rooms key", saved: { rooms: { [room]: {} } } },
    {
      name: "an open room limited by allowlistOnly",
      saved: { groupPolicy: "open", allowlistOnly: true, groups: { [room]: {} } },
    },
    { name: "a room of a named account", saved: ops({ groups: { [room]: {} } }) },
    {
      name: "the shared entry that decides for a named account",
      saved: { groups: { [shared]: {} }, ...ops({ groups: { [room]: alice } }) },
      names: shared,
    },
  ])("names $name when no one is allowed there", async ({ saved, names }) => {
    const { matrix, silent } = await configureRooms(saved);
    expect(silent).toEqual(silentNote(names ?? room));
    expect(matrix?.groups).toEqual(saved.groups);
    expect(matrix?.accounts?.ops?.groups).toEqual(saved.accounts?.ops?.groups);
  });

  it("names entered rooms and saves no people", async () => {
    const saved = { groups: { [room]: alice } };
    const { matrix, silent } = await configureRooms(saved, { enter: `${room}, ${otherRoom}` });
    expect(silent).toEqual(silentNote(`${room}, ${otherRoom}`));
    expect(matrix?.groups).toEqual({ [room]: { enabled: true }, [otherRoom]: { enabled: true } });
    expect(matrix).not.toHaveProperty("groupAllowFrom");
  });

  it.each<{ name: string; saved: MatrixConfig; groupPolicy?: "open" }>([
    { name: "a saved list", saved: { groupAllowFrom: alice.users } },
    {
      name: "a saved list next to empty room users",
      saved: { groupAllowFrom: alice.users, groups: { [room]: { users: [] } } },
    },
    { name: "a shared list", saved: { groupAllowFrom: alice.users, ...ops() } },
    { name: "room users", saved: { groups: { [room]: alice } } },
    {
      name: "users in the shared entry that decides",
      saved: { groups: { [shared]: alice }, ...ops({ groups: { [room]: {} } }) },
    },
    {
      name: "a switched-off shared entry that decides",
      saved: { groups: { [shared]: { enabled: false } }, ...ops({ groups: { [room]: {} } }) },
    },
    { name: "switched-off rooms", saved: { groups: { [room]: { enabled: false } } } },
    { name: "no rooms", saved: { groups: {} } },
    { name: "open rooms", saved: { groupPolicy: "open" } },
    { name: "open rooms by default", saved: {}, groupPolicy: "open" },
    { name: "disabled rooms", saved: { groupPolicy: "disabled", allowlistOnly: true } },
  ])("names no room with $name", async ({ saved, groupPolicy }) => {
    const { silent } = await configureRooms({ groups: { [room]: {} }, ...saved }, { groupPolicy });
    expect(silent).toEqual([]);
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
