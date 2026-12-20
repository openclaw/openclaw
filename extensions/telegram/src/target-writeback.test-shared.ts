import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { maybePersistResolvedTelegramTarget } from "./target-writeback.js";

type AsyncUnknownMock = Mock<(...args: unknown[]) => Promise<unknown>>;

const readConfigFileSnapshotForWrite: AsyncUnknownMock = vi.hoisted(() => vi.fn());
const writeConfigFile: AsyncUnknownMock = vi.hoisted(() => vi.fn());
const replaceConfigFile: AsyncUnknownMock = vi.hoisted(() =>
  vi.fn(async (params: unknown) => {
    const record = params as { nextConfig?: unknown; writeOptions?: unknown };
    await writeConfigFile(record.nextConfig, record.writeOptions);
  }),
);
const loadCronStore: AsyncUnknownMock = vi.hoisted(() => vi.fn());
const resolveCronStorePathAsync: AsyncUnknownMock = vi.hoisted(() => vi.fn());
const saveCronStore: AsyncUnknownMock = vi.hoisted(() => vi.fn());

type TelegramConfigWrite = {
  channels?: {
    telegram?: {
      defaultTo?: string;
      accounts?: Record<string, { defaultTo?: string }>;
    };
  };
};

type CronStoreWrite = {
  version: number;
  jobs: Array<{ id: string; delivery: { channel: string; to: string } }>;
};

const scopedTargetWritebackCases = [
  {
    name: "channel Direct Messages topic",
    rawTarget: "@mychannel:direct-topic:77",
    confirmed: { directMessagesTopicId: 77 },
    matchingTarget: "t.me/MyChannel:direct-topic:77",
    resolvedTarget: "-100123:direct-topic:77",
    unmatchedTargets: [
      "@mychannel",
      "@mychannel:direct-topic:88",
      "@mychannel:topic:77",
      "@mychannel:77",
      "@otherchannel:direct-topic:77",
    ],
  },
  {
    name: "explicit forum topic",
    rawTarget: "@mychannel:topic:77",
    confirmed: { messageThreadId: 77 },
    matchingTarget: "t.me/MyChannel:77",
    resolvedTarget: "-100123:topic:77",
    unmatchedTargets: ["@mychannel", "@mychannel:direct-topic:77", "@mychannel:topic:88"],
  },
  {
    name: "shorthand forum topic",
    rawTarget: "@mychannel:77",
    confirmed: { messageThreadId: 77 },
    matchingTarget: "t.me/MyChannel:topic:77",
    resolvedTarget: "-100123:77",
    unmatchedTargets: ["@mychannel", "@mychannel:direct-topic:77", "@mychannel:88"],
  },
] as const;

vi.mock("openclaw/plugin-sdk/config-mutation", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/config-mutation")>(
    "openclaw/plugin-sdk/config-mutation",
  );
  return {
    ...actual,
    readConfigFileSnapshotForWrite,
    replaceConfigFile,
    writeConfigFile,
  };
});

vi.mock("openclaw/plugin-sdk/cron-store-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/cron-store-runtime")>(
    "openclaw/plugin-sdk/cron-store-runtime",
  );
  return {
    ...actual,
    loadCronStore,
    resolveCronStorePathAsync,
    saveCronStore,
  };
});

export function installMaybePersistResolvedTelegramTargetTests() {
  describe("maybePersistResolvedTelegramTarget", () => {
    function requireWriteConfigCall(index = 0): [TelegramConfigWrite, Record<string, unknown>] {
      const call = writeConfigFile.mock.calls[index] as
        | [TelegramConfigWrite, Record<string, unknown>]
        | undefined;
      if (!call) {
        throw new Error(`expected writeConfigFile call #${index + 1}`);
      }
      return call;
    }

    function requireSaveCronStoreCall(index = 0): [string, CronStoreWrite] {
      const call = saveCronStore.mock.calls[index] as [string, CronStoreWrite] | undefined;
      if (!call) {
        throw new Error(`expected saveCronStore call #${index + 1}`);
      }
      return call;
    }

    beforeEach(() => {
      readConfigFileSnapshotForWrite.mockReset();
      replaceConfigFile.mockClear();
      writeConfigFile.mockReset();
      loadCronStore.mockReset();
      resolveCronStorePathAsync.mockReset();
      saveCronStore.mockReset();
      resolveCronStorePathAsync.mockResolvedValue("/tmp/cron/jobs.json");
    });

    it("skips writeback when target is already numeric", async () => {
      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "-100123",
        resolvedChatId: "-100123",
        gatewayClientScopes: ["operator.admin"],
      });

      expect(readConfigFileSnapshotForWrite).not.toHaveBeenCalled();
      expect(loadCronStore).not.toHaveBeenCalled();
    });

    it("skips config and cron writeback for gateway callers missing operator.admin", async () => {
      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: ["operator.write"],
      });

      expect(readConfigFileSnapshotForWrite).not.toHaveBeenCalled();
      expect(writeConfigFile).not.toHaveBeenCalled();
      expect(loadCronStore).not.toHaveBeenCalled();
      expect(saveCronStore).not.toHaveBeenCalled();
    });

    it("does not let internal writeback override non-admin gateway scopes", async () => {
      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: ["operator.write"],
        trustedInternalWriteback: true,
      });

      expect(readConfigFileSnapshotForWrite).not.toHaveBeenCalled();
      expect(writeConfigFile).not.toHaveBeenCalled();
      expect(loadCronStore).not.toHaveBeenCalled();
      expect(saveCronStore).not.toHaveBeenCalled();
    });

    it("skips config and cron writeback for gateway callers with an empty scope set", async () => {
      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: [],
      });

      expect(readConfigFileSnapshotForWrite).not.toHaveBeenCalled();
      expect(writeConfigFile).not.toHaveBeenCalled();
      expect(loadCronStore).not.toHaveBeenCalled();
      expect(saveCronStore).not.toHaveBeenCalled();
    });

    it("skips config and cron writeback when gateway scopes are missing", async () => {
      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: undefined,
      });

      expect(readConfigFileSnapshotForWrite).not.toHaveBeenCalled();
      expect(writeConfigFile).not.toHaveBeenCalled();
      expect(loadCronStore).not.toHaveBeenCalled();
      expect(saveCronStore).not.toHaveBeenCalled();
    });

    it("writes back for gateway callers with operator.admin", async () => {
      readConfigFileSnapshotForWrite.mockResolvedValue({
        snapshot: {
          valid: true,
          hash: "original",
          runtimeConfig: {
            channels: {
              telegram: {
                botToken: "fixture",
                defaultTo: "t.me/mychannel",
              },
            },
          },
        },
        writeOptions: {},
      });
      loadCronStore.mockResolvedValue({
        version: 1,
        jobs: [
          { id: "a", delivery: { mode: "announce", channel: "telegram", to: "t.me/mychannel" } },
        ],
      });

      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: ["operator.admin"],
      });

      expect(writeConfigFile).toHaveBeenCalledTimes(1);
      expect(saveCronStore).toHaveBeenCalledTimes(1);
      expect(saveCronStore.mock.calls[0]?.[2]).toEqual({
        previous: {
          version: 1,
          jobs: [
            { id: "a", delivery: { mode: "announce", channel: "telegram", to: "t.me/mychannel" } },
          ],
        },
      });
    });

    it("writes back matching config and cron targets", async () => {
      readConfigFileSnapshotForWrite.mockResolvedValue({
        snapshot: {
          valid: true,
          hash: "original",
          runtimeConfig: {
            channels: {
              telegram: {
                botToken: "fixture",
                defaultTo: "t.me/mychannel",
                accounts: {
                  alerts: {
                    defaultTo: "@mychannel",
                  },
                },
              },
            },
          },
        },
        writeOptions: { expectedConfigPath: "/tmp/openclaw.json" },
      });
      loadCronStore.mockResolvedValue({
        version: 1,
        jobs: [
          {
            id: "a",
            delivery: { mode: "announce", channel: "telegram", to: "https://t.me/mychannel" },
          },
          { id: "b", delivery: { channel: "slack", to: "C123" } },
        ],
      });

      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "t.me/mychannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: undefined,
        trustedInternalWriteback: true,
      });

      expect(writeConfigFile).toHaveBeenCalledTimes(1);
      const [writtenConfig, writeOptions] = requireWriteConfigCall();
      expect(writtenConfig.channels?.telegram?.defaultTo).toBe("-100123");
      expect(writtenConfig.channels?.telegram?.accounts?.alerts?.defaultTo).toBe("-100123");
      expect(writeOptions.expectedConfigPath).toBe("/tmp/openclaw.json");
      expect(saveCronStore).toHaveBeenCalledTimes(1);
      const [cronPath, cronStore] = requireSaveCronStoreCall();
      expect(cronPath).toBe("/tmp/cron/jobs.json");
      expect(cronStore.jobs).toEqual([
        { id: "a", delivery: { mode: "announce", channel: "telegram", to: "-100123" } },
        { id: "b", delivery: { channel: "slack", to: "C123" } },
      ]);
    });

    it.each([undefined, 1, 77])(
      "saves only confirmed split topic destinations for %s",
      async (confirmed) => {
        const to = "@mychannel";
        const numeric = "-100123";
        const runtimeConfig = { channels: { telegram: { accounts: { work: { defaultTo: to } } } } };
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: { runtimeConfig, valid: true, hash: "original" },
          writeOptions: {},
        });
        const delivery = { mode: "announce", channel: "telegram", accountId: "work", to };
        const jobs = [
          { id: "parent", delivery },
          { id: "general", delivery: { ...delivery, threadId: 1 } },
          { id: "topic", delivery: { ...delivery, threadId: 77 } },
          { id: "string", delivery: { ...delivery, threadId: "77" } },
          { id: "scoped", delivery: { ...delivery, threadId: "-100123:topic:77" } },
          { id: "alias", delivery: { ...delivery, to: "t.me/MyChannel", threadId: "-100123:77" } },
          {
            id: "independent",
            delivery: { ...delivery, threadId: 77 },
            failureAlert: { channel: "discord", to: "channel:ops" },
          },
          { id: "same", delivery: { ...delivery, threadId: 77 }, failureAlert: { threadId: "77" } },
          { id: "other", delivery: { ...delivery, threadId: 77 }, failureAlert: { threadId: 88 } },
          { id: "alert-only", delivery: { ...delivery }, failureAlert: { threadId: 77 } },
          ...["-100124:topic:77", "bad", 0, -1, Number.MAX_SAFE_INTEGER + 1, 88].map(
            (threadId) => ({ id: String(threadId), delivery: { ...delivery, threadId } }),
          ),
        ];
        loadCronStore.mockResolvedValue({ version: 1, jobs });
        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot: undefined,
          rawTarget: to,
          resolvedChatId: numeric,
          messageThreadId: confirmed,
          gatewayClientScopes: ["operator.admin"],
        });
        const selected =
          confirmed === undefined
            ? ["parent"]
            : confirmed === 1
              ? ["general"]
              : ["topic", "string", "scoped", "alias", "independent", "same"];
        expect(writeConfigFile).toHaveBeenCalledTimes(confirmed === undefined ? 1 : 0);
        if (confirmed === undefined) {
          expect(requireWriteConfigCall()[0].channels?.telegram?.accounts?.work?.defaultTo).toBe(
            numeric,
          );
        }
        const expected = jobs.map((job) => structuredClone(job));
        for (const job of expected) {
          if (selected.includes(job.id)) {
            job.delivery.to = numeric;
          }
        }
        expect(requireSaveCronStoreCall()[1].jobs).toEqual(expected);
      },
    );

    it.each(["topic", "direct-topic"])(
      "keeps a conflicting split ID on an embedded %s",
      async (kind) => {
        const to = "@mychannel:" + kind + ":77";
        const runtimeConfig = { channels: { telegram: { accounts: { work: {} } } } };
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: { runtimeConfig, valid: true, hash: "original" },
          writeOptions: {},
        });
        const delivery = { mode: "announce", channel: "telegram", accountId: "work", to };
        const jobs = [
          { id: "valid", delivery },
          { id: "conflict", delivery: { ...delivery, threadId: 88 } },
        ];
        loadCronStore.mockResolvedValue({ version: 1, jobs });
        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot: undefined,
          rawTarget: to,
          resolvedChatId: "-100123",
          ...(kind === "topic" ? { messageThreadId: 77 } : { directMessagesTopicId: 77 }),
          gatewayClientScopes: ["operator.admin"],
        });
        expect(requireSaveCronStoreCall()[1].jobs).toEqual([
          { id: "valid", delivery: { ...delivery, to: "-100123:" + kind + ":77" } },
          jobs[1],
        ]);
      },
    );

    it.each(scopedTargetWritebackCases)(
      "rewrites only matching $name targets",
      async (testCase) => {
        const unmatchedAccounts = Object.fromEntries(
          testCase.unmatchedTargets.map((target, index) => [
            `other${index}`,
            { defaultTo: target },
          ]),
        );
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: {
            valid: true,
            hash: "original",
            runtimeConfig: {
              channels: {
                telegram: {
                  botToken: "fixture",
                  defaultTo: testCase.matchingTarget,
                  accounts: unmatchedAccounts,
                },
              },
            },
          },
          writeOptions: {},
        });
        loadCronStore.mockResolvedValue({
          version: 1,
          jobs: [testCase.matchingTarget, ...testCase.unmatchedTargets].map((target, index) => ({
            id: String(index),
            delivery: { mode: "announce", channel: "telegram", to: target },
          })),
        });

        await maybePersistResolvedTelegramTarget({
          accountId: "default",
          apiRoot: undefined,
          rawTarget: testCase.rawTarget,
          resolvedChatId: "-100123",
          ...testCase.confirmed,
          gatewayClientScopes: undefined,
          trustedInternalWriteback: true,
        });

        const writtenTelegram = requireWriteConfigCall()[0].channels?.telegram;
        const expectedTargets = [testCase.resolvedTarget, ...testCase.unmatchedTargets];
        expect([
          writtenTelegram?.defaultTo,
          ...Object.values(writtenTelegram?.accounts ?? {}).map((account) => account.defaultTo),
        ]).toEqual(expectedTargets);
        expect(requireSaveCronStoreCall()[1].jobs.map((job) => job.delivery.to)).toEqual(
          expectedTargets,
        );
      },
    );

    it.each(["switch", "removal", "loading the schedule"] as const)(
      "leaves aliases untouched after a server change during %s",
      async (stage) => {
        const apiRoot = "https://example.org/a";
        const defaultTo = "@mychannel:topic:77";
        const work = { apiRoot, defaultTo };
        const config = (accounts: Record<string, typeof work>) => {
          const value = { channels: { telegram: { apiRoot, defaultTo, accounts } } };
          return { snapshot: { config: value, runtimeConfig: value, valid: true, hash: "ready" } };
        };
        const switched = config({ work: { ...work, apiRoot: "https://example.org/b" } });
        if (stage === "loading the schedule") {
          readConfigFileSnapshotForWrite.mockResolvedValueOnce(config({ work }));
        }
        readConfigFileSnapshotForWrite.mockResolvedValue(
          stage === "removal" ? config({}) : switched,
        );
        loadCronStore.mockResolvedValue({
          version: 1,
          jobs: [
            {
              id: "a",
              delivery: { mode: "announce", channel: "telegram", accountId: "work", to: defaultTo },
            },
          ],
        });

        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot,
          rawTarget: defaultTo,
          resolvedChatId: "-100123",
          messageThreadId: 77,
          gatewayClientScopes: ["operator.admin"],
        });

        expect(writeConfigFile).toHaveBeenCalledTimes(stage === "loading the schedule" ? 1 : 0);
        expect(saveCronStore).not.toHaveBeenCalled();
      },
    );

    it.each(["destination", "job", "config", "webhook"])(
      "saves a schedule with a separate %s alert",
      async (mode) => {
        const to = "@mychannel:topic:77";
        const failure =
          mode === "webhook"
            ? { mode: "webhook", to: "https://example.org/notify", accountId: "ops" }
            : { channel: "discord", to: "channel:ops", accountId: "ops" };
        const runtimeConfig = {
          channels: { telegram: { accounts: { work: {} } } },
          ...(mode === "config" ? { cron: { failureAlert: failure } } : {}),
        };
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: { runtimeConfig, valid: true, hash: "original" },
          writeOptions: {},
        });
        const delivery = {
          mode: "announce",
          channel: "telegram",
          accountId: "work",
          to,
          ...(mode === "destination" ? { failureDestination: failure } : {}),
        };
        const job = {
          id: "separate",
          delivery,
          ...(mode === "job" || mode === "webhook" ? { failureAlert: failure } : {}),
        };
        loadCronStore.mockResolvedValue({ version: 1, jobs: [job] });
        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot: undefined,
          rawTarget: to,
          resolvedChatId: "-100123",
          messageThreadId: 77,
          gatewayClientScopes: ["operator.admin"],
        });
        expect(requireSaveCronStoreCall()[1].jobs).toEqual([
          { ...job, delivery: { ...delivery, to: "-100123:topic:77" } },
        ]);
      },
    );

    it.each(["agent", "account", "same recipient"])(
      "preserves the effective failure destination with %s inheritance",
      async (mode) => {
        const to = "@mychannel";
        const runtimeConfig = {
          channels: { telegram: { accounts: { work: {} } } },
          ...(mode === "agent"
            ? { cron: { agents: { main: { failureAlert: { accountId: "absent" } } } } }
            : {}),
        };
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: { runtimeConfig, valid: true, hash: "original" },
          writeOptions: {},
        });
        const delivery = {
          mode: "announce",
          channel: "telegram",
          accountId: "work",
          to,
          threadId: 77,
        };
        const job = {
          id: "shared",
          agentId: "main",
          delivery,
          ...(mode === "account"
            ? { failureAlert: { accountId: "absent" } }
            : mode === "same recipient"
              ? { failureAlert: { to, channel: "telegram" } }
              : {}),
        };
        loadCronStore.mockResolvedValue({ version: 1, jobs: [job] });
        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot: undefined,
          rawTarget: to,
          resolvedChatId: "-100123",
          messageThreadId: 77,
          gatewayClientScopes: ["operator.admin"],
        });
        expect(saveCronStore).not.toHaveBeenCalled();
      },
    );

    it.each([
      "only account",
      "implicit token",
      "implicit file",
      "binding",
      "account removed",
    ] as const)("checks effective scheduled servers after lookup with %s", async (mode) => {
      await withEnvAsync({ TELEGRAM_BOT_TOKEN: undefined }, async () => {
        const apiRoot = "https://example.org/custom";
        const rawTarget = "@mychannel:topic:77";
        const account = { apiRoot, defaultTo: rawTarget };
        const initial = { channels: { telegram: { accounts: { work: account } } } };
        const latest = {
          channels: {
            telegram: {
              accounts: mode === "account removed" ? {} : { work: account },
              ...(mode === "implicit token" ? { botToken: "fixture" } : {}),
              ...(mode === "implicit file" ? { tokenFile: "fixture.txt" } : {}),
            },
          },
          ...(mode === "binding"
            ? {
                bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "other" } }],
              }
            : {}),
        };
        for (const runtimeConfig of [initial, latest]) {
          readConfigFileSnapshotForWrite.mockResolvedValueOnce({
            snapshot: { runtimeConfig, valid: true, hash: "original" },
            writeOptions: {},
          });
        }
        const delivery = { mode: "announce", channel: "telegram", to: rawTarget };
        const jobs = [
          { id: "selected", delivery: { ...delivery, accountId: "work" } },
          { id: "inherited", delivery },
          { id: "unknown", delivery: { ...delivery, accountId: "absent" } },
          { id: "alert", delivery: { ...delivery, failureDestination: { accountId: "absent" } } },
        ];
        loadCronStore.mockResolvedValue({ version: 1, jobs });
        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot,
          rawTarget,
          resolvedChatId: "-100123",
          messageThreadId: 77,
          gatewayClientScopes: ["operator.admin"],
        });
        expect(requireWriteConfigCall()[0].channels?.telegram?.accounts?.work?.defaultTo).toBe(
          "-100123:topic:77",
        );
        if (mode === "only account") {
          expect(saveCronStore).toHaveBeenCalledTimes(1);
          expect(requireSaveCronStoreCall()[1].jobs.map((job) => job.delivery.to)).toEqual([
            "-100123:topic:77",
            "-100123:topic:77",
            rawTarget,
            rawTarget,
          ]);
        } else {
          expect(saveCronStore).not.toHaveBeenCalled();
        }
      });
    });

    it.each(["inherited", "explicit"] as const)(
      "keeps %s defaults and scheduled aliases local to their server",
      async (mode) => {
        const defaultTo = "@mychannel:topic:77";
        const apiRoot = "https://example.org/a";
        const config = {
          channels: {
            telegram: {
              apiRoot,
              defaultTo,
              defaultAccount: "other",
              accounts: {
                work: { defaultTo },
                peer: { apiRoot: "https://EXAMPLE.org:443/a/", defaultTo },
                other: {
                  apiRoot: "https://example.org/b",
                  ...(mode === "explicit" ? { defaultTo } : {}),
                },
              },
            },
          },
        };
        readConfigFileSnapshotForWrite.mockResolvedValue({
          snapshot: { config, runtimeConfig: config, valid: true, hash: "original" },
          writeOptions: { expectedConfigPath: "openclaw.json" },
        });
        loadCronStore.mockResolvedValue({
          version: 1,
          jobs: [
            { id: "a", delivery: { mode: "announce", channel: "telegram", to: defaultTo } },
            {
              id: "b",
              delivery: {
                mode: "announce",
                channel: "telegram",
                accountId: "other",
                to: defaultTo,
              },
            },
          ],
        });

        await maybePersistResolvedTelegramTarget({
          accountId: "work",
          apiRoot,
          rawTarget: defaultTo,
          resolvedChatId: "-100123",
          messageThreadId: 77,
          gatewayClientScopes: ["operator.admin"],
        });

        const written = requireWriteConfigCall()[0].channels?.telegram;
        const resolved = "-100123:topic:77";
        expect(written?.accounts?.work?.defaultTo).toBe(resolved);
        expect(written?.accounts?.peer?.defaultTo).toBe(resolved);
        expect(written?.accounts?.other?.defaultTo).toBe(
          mode === "explicit" ? defaultTo : undefined,
        );
        expect(written?.defaultTo).toBe(mode === "explicit" ? resolved : defaultTo);
        expect(saveCronStore).not.toHaveBeenCalled();
        expect(replaceConfigFile).toHaveBeenCalledWith(
          expect.objectContaining({ baseHash: "original" }),
        );
        expect(replaceConfigFile.mock.calls[0]?.[0]).not.toHaveProperty("snapshot");
      },
    );

    it("matches username targets case-insensitively", async () => {
      readConfigFileSnapshotForWrite.mockResolvedValue({
        snapshot: {
          valid: true,
          hash: "original",
          runtimeConfig: {
            channels: {
              telegram: {
                botToken: "fixture",
                defaultTo: "https://t.me/mychannel",
              },
            },
          },
        },
        writeOptions: {},
      });
      loadCronStore.mockResolvedValue({
        version: 1,
        jobs: [
          {
            id: "a",
            delivery: { mode: "announce", channel: "telegram", to: "https://t.me/mychannel" },
          },
        ],
      });

      await maybePersistResolvedTelegramTarget({
        accountId: "default",
        apiRoot: undefined,
        rawTarget: "@MyChannel",
        resolvedChatId: "-100123",
        gatewayClientScopes: undefined,
        trustedInternalWriteback: true,
      });

      expect(writeConfigFile).toHaveBeenCalledTimes(1);
      const [writtenConfig, writeOptions] = requireWriteConfigCall();
      expect(writtenConfig.channels?.telegram?.defaultTo).toBe("-100123");
      expect(writeOptions).toEqual({});
      expect(saveCronStore).toHaveBeenCalledTimes(1);
      const [cronPath, cronStore] = requireSaveCronStoreCall();
      expect(cronPath).toBe("/tmp/cron/jobs.json");
      expect(cronStore.jobs).toEqual([
        { id: "a", delivery: { mode: "announce", channel: "telegram", to: "-100123" } },
      ]);
    });
  });
}
