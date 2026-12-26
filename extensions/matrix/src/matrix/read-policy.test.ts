import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixTestRuntime } from "../test-runtime.js";
import type { CoreConfig, MatrixConfig } from "../types.js";
import { withAuthorizedMatrixReadTarget } from "./read-policy.js";
import type { MatrixClient } from "./sdk.js";

vi.mock("openclaw/plugin-sdk/plugin-state-store-runtime", () => ({
  createPluginStateSyncKeyedStore: () => {
    throw new Error("read policy must not read credential storage");
  },
}));

function matrixConfig(matrix: MatrixConfig): CoreConfig {
  return { channels: { matrix } };
}

function createClient(
  members: string[],
  {
    directFlag = null,
    canonicalAlias,
    altAliases,
    roomName,
    overrides,
  }: {
    directFlag?: boolean | null;
    canonicalAlias?: string;
    altAliases?: string[];
    roomName?: string;
    overrides?: Partial<MatrixClient>;
  } = {},
): MatrixClient {
  return {
    dms: {
      update: vi.fn(async () => false),
      isDm: vi.fn(() => false),
    },
    getJoinedRoomMembers: vi.fn(async () => members),
    getRoomStateEvent: vi.fn(async (_roomId: string, eventType: string) => {
      if (eventType === "m.room.canonical_alias") {
        return { alias: canonicalAlias, alt_aliases: altAliases };
      }
      if (eventType === "m.room.name") {
        return roomName ? { name: roomName } : {};
      }
      return directFlag === null ? {} : { is_direct: directFlag };
    }),
    getUserId: vi.fn(async () => "@bot:example.org"),
    stop: vi.fn(),
    ...overrides,
  } as unknown as MatrixClient;
}

type ReadTarget = Parameters<typeof withAuthorizedMatrixReadTarget<string>>[0];

function readTarget(
  client: MatrixClient,
  {
    run = async () => "ok",
    ...target
  }: Omit<ReadTarget, "opts" | "run"> & { run?: ReadTarget["run"] },
) {
  return withAuthorizedMatrixReadTarget({ ...target, opts: { client }, run });
}

function createBlockedRoomClient() {
  const getRoomStateEvent = vi.fn(async () => ({}));
  const getJoinedRoomMembers = vi.fn(async () => [
    "@bot:example.org",
    "@alice:example.org",
    "@bob:example.org",
  ]);
  const client = createClient([], { overrides: { getRoomStateEvent, getJoinedRoomMembers } });
  return { client, getRoomStateEvent, getJoinedRoomMembers };
}

describe("Matrix read policy", () => {
  beforeEach(() => {
    installMatrixTestRuntime();
  });

  it("allows configured rooms and rejects other rooms before the read", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org", "@bob:example.org"]);
    const cfg = matrixConfig({
      groupPolicy: "allowlist",
      groups: {
        "!allowed:example.org": {},
      },
    });
    const read = vi.fn(async () => "ok");

    await expect(
      readTarget(client, {
        cfg,
        roomId: "!allowed:example.org",
        run: read,
      }),
    ).resolves.toBe("ok");
    await expect(
      readTarget(client, {
        cfg,
        roomId: "!blocked:example.org",
        run: read,
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "a denied direct peer",
      userId: "@victim:example.org",
      directFlag: true,
      groupPolicy: "allowlist" as const,
      allowed: false,
    },
    {
      name: "an allowed direct peer",
      userId: "@alice:example.org",
      directFlag: true,
      groupPolicy: "allowlist" as const,
      allowed: true,
    },
    {
      name: "an ambiguous two-member room",
      userId: "@alice:example.org",
      directFlag: null,
      groupPolicy: "open" as const,
      allowed: false,
    },
  ])("resolves $name without changing m.direct", async (scenario) => {
    const roomId = "!resolved:example.org";
    let directMapping: Record<string, unknown> = {};
    const setAccountData = vi.fn(async (_eventType: string, content: Record<string, unknown>) => {
      directMapping = content;
    });
    const client = createClient(["@bot:example.org", scenario.userId], {
      directFlag: scenario.directFlag,
      overrides: {
        getAccountData: vi.fn(async () => directMapping),
        getJoinedRooms: vi.fn(async () => [roomId]),
        setAccountData,
      },
    });
    vi.mocked(client.dms.isDm).mockImplementation((candidate) =>
      Object.values(directMapping).some(
        (rooms) => Array.isArray(rooms) && rooms.includes(candidate),
      ),
    );
    const read = vi.fn(async () => "ok");
    const result = readTarget(client, {
      cfg: matrixConfig({
        groupPolicy: scenario.groupPolicy,
        groups: { "!allowed:example.org": {} },
        dm: { policy: "allowlist", allowFrom: ["@alice:example.org"] },
      }),
      accountId: "default",
      roomId: `user:${scenario.userId}`,
      context: {
        requesterAccountId: "default",
        currentChannelProvider: "matrix",
        currentChannelId: "!allowed:example.org",
        currentChatType: "group",
        conversationReadOrigin: "delegated",
      },
      run: read,
    });

    if (scenario.allowed) {
      await expect(result).resolves.toBe("ok");
      expect(read).toHaveBeenCalledWith({ client, roomId });
    } else {
      await expect(result).rejects.toThrow("Matrix read target is not allowed.");
      expect(read).not.toHaveBeenCalled();
    }
    expect(setAccountData).not.toHaveBeenCalled();
  });

  it("keeps a restrictive DM allowlist effective under open policy", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org"], { directFlag: true });
    const read = vi.fn(async () => "ok");

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          dm: {
            policy: "open",
            allowFrom: ["@bob:example.org"],
          },
        }),
        roomId: "!dm:example.org",
        run: read,
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
    expect(read).not.toHaveBeenCalled();
  });

  it("allows wildcard DM reads under any non-disabled policy", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org"], { directFlag: true });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          dm: {
            policy: "pairing",
            allowFrom: ["matrix:*"],
          },
        }),
        roomId: "!dm:example.org",
      }),
    ).resolves.toBe("ok");
  });

  it.each([
    {
      name: "member lookup fails",
      overrides: {
        getJoinedRoomMembers: vi.fn(async () => {
          throw new Error("members unavailable");
        }),
      },
    },
    {
      name: "self lookup fails",
      overrides: {
        getUserId: vi.fn(async () => {
          throw new Error("whoami unavailable");
        }),
      },
    },
  ])("fails closed when $name", async ({ overrides }) => {
    const client = createClient(["@bot:example.org", "@alice:example.org"], {
      directFlag: true,
      overrides,
    });
    const read = vi.fn(async () => "ok");

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "open",
          dm: { policy: "disabled" },
        }),
        roomId: "!unknown:example.org",
        run: read,
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
    expect(read).not.toHaveBeenCalled();
  });

  it("allows the trusted current room without broadening other targets", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org", "@bob:example.org"]);
    const read = vi.fn(async () => "ok");
    const cfg = matrixConfig({
      groupPolicy: "allowlist",
      groups: {},
    });

    await expect(
      readTarget(client, {
        cfg,
        roomId: "!current:example.org",
        context: {
          currentChannelProvider: "matrix",
          currentChannelId: "!current:example.org",
          requesterAccountId: "default",
        },
        run: read,
      }),
    ).resolves.toBe("ok");
    await expect(
      readTarget(client, {
        cfg,
        roomId: "!other:example.org",
        context: {
          currentChannelProvider: "matrix",
          currentChannelId: "!current:example.org",
          requesterAccountId: "default",
        },
        run: read,
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
  });

  it("preserves the trusted direct type for the current room", async () => {
    const getJoinedRoomMembers = vi.fn(async () => ["@bot:example.org", "@alice:example.org"]);
    const client = createClient([], { overrides: { getJoinedRoomMembers } });
    const read = vi.fn(async () => "ok");

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "disabled",
          dm: { policy: "pairing", allowFrom: [] },
        }),
        roomId: "!current-dm:example.org",
        context: {
          currentChannelProvider: "matrix",
          currentChannelId: "room:!current-dm:example.org",
          currentChatType: "direct",
          requesterAccountId: "default",
        },
        run: read,
      }),
    ).resolves.toBe("ok");
    expect(getJoinedRoomMembers).not.toHaveBeenCalled();
  });

  it("allows unmatched group rooms under an open group policy", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org", "@bob:example.org"]);

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "open",
          groups: {
            "!other:example.org": {},
          },
        }),
        roomId: "!unmatched:example.org",
      }),
    ).resolves.toBe("ok");
  });

  it("resolves aliases before applying a disabled wildcard room policy", async () => {
    const resolveRoom = vi.fn(async () => "!ops:example.org");
    const client = createClient(["@bot:example.org", "@alice:example.org", "@bob:example.org"], {
      canonicalAlias: "#ops:example.org",
      overrides: { resolveRoom },
    });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "allowlist",
          groups: {
            "!ops:example.org": {},
            "*": { enabled: false },
          },
        }),
        roomId: "#ops:example.org",
      }),
    ).resolves.toBe("ok");
    expect(resolveRoom).toHaveBeenCalledWith("#ops:example.org");
  });

  it("treats explicitly configured two-member rooms as groups like ingress", async () => {
    const getJoinedRoomMembers = vi.fn(async () => ["@bot:example.org", "@alice:example.org"]);
    const client = createClient([], {
      directFlag: true,
      canonicalAlias: "#ops:example.org",
      overrides: { getJoinedRoomMembers },
    });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "allowlist",
          groups: {
            "#ops:example.org": {},
          },
          dm: { policy: "disabled" },
        }),
        roomId: "!ops:example.org",
      }),
    ).resolves.toBe("ok");
    expect(getJoinedRoomMembers).not.toHaveBeenCalled();
  });

  it("does not let wildcard room config override direct-message policy", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org"], { directFlag: true });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "allowlist",
          groups: {
            "*": {},
          },
          dm: { policy: "disabled" },
        }),
        roomId: "!dm:example.org",
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
  });

  it("matches configured room names only when mutable matching is enabled", async () => {
    const client = createClient(["@bot:example.org", "@alice:example.org", "@bob:example.org"], {
      roomName: "General",
    });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          dangerouslyAllowNameMatching: true,
          groupPolicy: "allowlist",
          groups: {
            General: {},
          },
        }),
        roomId: "!general:example.org",
      }),
    ).resolves.toBe("ok");
  });

  it.each(["matrix:room:!blocked:example.org"])(
    "rejects explicitly disabled room target %s before provider access",
    async (roomId) => {
      const { client, getRoomStateEvent, getJoinedRoomMembers } = createBlockedRoomClient();

      await expect(
        readTarget(client, {
          cfg: matrixConfig({
            groupPolicy: "open",
            groups: {
              "!blocked:example.org": { enabled: false },
            },
          }),
          roomId,
          context: {
            currentChannelProvider: "matrix",
            currentChannelId: "!blocked:example.org",
            requesterAccountId: "default",
          },
        }),
      ).rejects.toThrow("Matrix read target is not allowed.");
      expect(getRoomStateEvent).not.toHaveBeenCalled();
      expect(getJoinedRoomMembers).not.toHaveBeenCalled();
    },
  );

  it.each(["matrix:channel:!other-account:example.org"])(
    "rejects wrong-account room target %s before provider access",
    async (roomId) => {
      const { client, getRoomStateEvent, getJoinedRoomMembers } = createBlockedRoomClient();

      await expect(
        readTarget(client, {
          cfg: matrixConfig({
            groupPolicy: "open",
            groups: {
              "!other-account:example.org": { account: "other" },
            },
          }),
          accountId: "default",
          roomId,
        }),
      ).rejects.toThrow("Matrix read target is not allowed.");
      expect(getRoomStateEvent).not.toHaveBeenCalled();
      expect(getJoinedRoomMembers).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "group",
      members: ["@bot:example.org", "@alice:example.org", "@bob:example.org"],
      directFlag: null,
    },
    {
      name: "direct room",
      members: ["@bot:example.org", "@alice:example.org"],
      directFlag: true,
    },
  ])("lets a direct operator read an unconfigured $name", async ({ members, directFlag }) => {
    const client = createClient(members, { directFlag });

    await expect(
      readTarget(client, {
        cfg: matrixConfig({
          groupPolicy: "allowlist",
          dm: { policy: "pairing", allowFrom: [] },
        }),
        roomId: "!operator:example.org",
        context: { conversationReadOrigin: "direct-operator" },
      }),
    ).resolves.toBe("ok");
  });

  it.each([
    {
      name: "disabled room",
      cfg: {
        groupPolicy: "open" as const,
        groups: { "!blocked:example.org": { enabled: false } },
      },
      members: ["@bot:example.org", "@alice:example.org", "@bob:example.org"],
    },
    {
      name: "wrong-account room",
      cfg: {
        groupPolicy: "open" as const,
        groups: { "!blocked:example.org": { account: "other" } },
      },
      members: ["@bot:example.org", "@alice:example.org", "@bob:example.org"],
    },
    {
      name: "disabled direct-message scope",
      cfg: {
        groupPolicy: "open" as const,
        dm: { policy: "disabled" as const },
      },
      members: ["@bot:example.org", "@alice:example.org"],
      directFlag: true,
    },
  ])("keeps $name blocked for direct operators", async ({ cfg, members, directFlag }) => {
    const client = createClient(members, { directFlag });

    await expect(
      readTarget(client, {
        cfg: matrixConfig(cfg),
        accountId: "default",
        roomId: "!blocked:example.org",
        context: { conversationReadOrigin: "direct-operator" },
      }),
    ).rejects.toThrow("Matrix read target is not allowed.");
  });
});
