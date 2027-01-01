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
  const alice = ["@alice:example.org"];
  const configureRooms = async (
    matrix: MatrixConfig,
    options: { groupPolicy?: "open"; enter?: string } = {},
  ) => {
    const { prompter, note } = createMatrixWizard({ selectValues: ["update", "allowlist"] });
    vi.mocked(prompter.confirm).mockImplementation(
      async ({ message }) =>
        message.includes("Keep them?") ||
        (message.includes("rooms access") && Boolean(options.enter)),
    );
    vi.mocked(prompter.text).mockImplementation(async ({ message }) =>
      message.startsWith("Matrix rooms") ? (options.enter ?? "") : "https://matrix.example.org",
    );
    const { channels } = matrixConfig({ ...namedAccount("main"), ...matrix });
    const defaults = { groupPolicy: options.groupPolicy };
    const result = await configure({ cfg: { channels: { ...channels, defaults } }, prompter });
    return { matrix: result.cfg.channels?.matrix, note };
  };
  const silentRoomsNote = (path = "channels.matrix.groupAllowFrom", profile?: string) => [
    [
      "The bot ignores everyone in a room that has no allowed users.",
      "To allow people in all such rooms, run this after setup with their Matrix user IDs. It replaces the whole list, so include everyone:",
      `openclaw ${profile ? `--profile ${profile} ` : ""}config set ${path} "['@user:server']"`,
    ].join("\n"),
    "Matrix rooms",
  ];

  it.each<{ name: string; matrix: MatrixConfig; path?: string; profile?: string }>([
    { name: "a listed room", matrix: { groups: { [room]: {} } } },
    { name: "a switched-on room", matrix: { groups: { [room]: { enabled: true } } } },
    {
      name: "one of several rooms",
      matrix: { groups: { [otherRoom]: { users: alice }, [room]: {} } },
    },
    { name: "a room under the older rooms key", matrix: { rooms: { [room]: {} } } },
    { name: "a room with empty users", matrix: { groups: { [room]: { users: [] } } } },
    {
      name: "a room next to an empty list",
      matrix: { groupAllowFrom: [], groups: { [room]: {} } },
    },
    { name: "a room of a profile", matrix: { groups: { [room]: {} } }, profile: "work" },
    {
      name: "an open room limited by allowlistOnly",
      matrix: { groupPolicy: "open", allowlistOnly: true, groups: { [room]: {} } },
    },
    {
      name: "a room of a named account",
      matrix: {
        defaultAccount: "ops",
        accounts: { ops: { ...namedAccount("ops"), groups: { [room]: {} } } },
      },
      path: "channels.matrix.accounts.ops.groupAllowFrom",
    },
    {
      name: "a room inherited by a named account",
      matrix: {
        groups: { [room]: {} },
        defaultAccount: "ops",
        accounts: { ops: namedAccount("ops") },
      },
      path: "channels.matrix.accounts.ops.groupAllowFrom",
    },
  ])("shows how to allow someone when $name allows no one", async ({ matrix, path, profile }) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    const result = await configureRooms(matrix);
    expect(result.note).toHaveBeenCalledWith(...silentRoomsNote(path, profile));
    expect(JSON.stringify(result.matrix)).not.toContain('"groupAllowFrom":["');
  });

  it("shows how to allow someone when a room is entered", async () => {
    const result = await configureRooms({}, { enter: room });
    expect(result.note).toHaveBeenCalledWith(...silentRoomsNote());
    expect(result.matrix?.groups).toEqual({ [room]: { enabled: true } });
    expect(result.matrix?.groupAllowFrom).toBeUndefined();
  });

  it.each<{ name: string; matrix: MatrixConfig; groupPolicy?: "open" }>([
    { name: "a saved list", matrix: { groupAllowFrom: alice } },
    {
      name: "an inherited list",
      matrix: {
        groupAllowFrom: alice,
        defaultAccount: "ops",
        accounts: { ops: namedAccount("ops") },
      },
    },
    {
      name: "a list of the account",
      matrix: {
        defaultAccount: "ops",
        accounts: { ops: { ...namedAccount("ops"), groupAllowFrom: alice } },
      },
    },
    { name: "room users", matrix: { groups: { [room]: { users: alice } } } },
    { name: "switched-off rooms", matrix: { groups: { [room]: { enabled: false } } } },
    { name: "no rooms", matrix: { groups: {} } },
    { name: "open rooms", matrix: { groupPolicy: "open" } },
    { name: "open rooms by default", matrix: {}, groupPolicy: "open" },
    { name: "disabled rooms", matrix: { groupPolicy: "disabled", allowlistOnly: true } },
  ])("does not show how to allow someone with $name", async ({ matrix, groupPolicy }) => {
    const { note } = await configureRooms({ groups: { [room]: {} }, ...matrix }, { groupPolicy });
    expect(note).not.toHaveBeenCalledWith(expect.anything(), "Matrix rooms");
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
