import { expectDirectoryIds } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import {
  listTelegramDirectoryGroupsFromConfig,
  listTelegramDirectoryPeersFromConfig,
} from "../directory-contract-api.js";
import { listTelegramDirectoryGroupsLive } from "./directory-config.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
describe("Telegram directory contract", () => {
  it("lists peers/groups from config", async () => {
    const cfg = {
      channels: {
        telegram: {
          botToken: { source: "exec", provider: "default", id: "telegram-directory" },
          allowFrom: ["123", "alice", "tg:@bob"],
          dms: { "456": {} },
          groups: { "-1001": {}, "*": {} },
        },
      },
    } as unknown as OpenClawConfig;

    await expectDirectoryIds(
      listTelegramDirectoryPeersFromConfig,
      cfg,
      ["123", "456", "@alice", "@bob"],
      { sorted: true },
    );
    await expectDirectoryIds(listTelegramDirectoryGroupsFromConfig, cfg, ["-1001"]);
  });

  const http = useTelegramHttpFixture();
  it("lists exact, enabled topic addresses without wildcard probes or cross-account results", async () => {
    const cfg: OpenClawConfig = {
      channels: {
        telegram: {
          accounts: {
            work: {
              ...http.cfg.channels.telegram,
              direct: {
                "456": { topics: { "77": {}, "*": {} } },
                "*": { topics: { "88": {} } },
              },
              groups: {
                "-1001": {
                  topics: {
                    "*": { enabled: false },
                    "22": {},
                    "23": { enabled: true },
                    "01": { enabled: true },
                    "0": { enabled: true },
                    "9007199254740992": { enabled: true },
                  },
                },
                "-1002": { enabled: false, topics: { "42": {} } },
                "*": { topics: { "98": {} } },
              },
            },
            home: { ...http.cfg.channels.telegram, groups: { "-1001": { topics: { "66": {} } } } },
          },
        },
      },
    };
    const work = { cfg, accountId: "work" };
    await expect(listTelegramDirectoryPeersFromConfig(work)).resolves.toEqual([
      { kind: "user", id: "456" },
    ]);
    await expect(
      listTelegramDirectoryPeersFromConfig({ ...work, query: "456:topic:" }),
    ).resolves.toEqual([]);
    await expect(
      listTelegramDirectoryPeersFromConfig({ ...work, query: "topics:456" }),
    ).resolves.toEqual([{ kind: "user", id: "456:topic:77" }]);
    await expect(listTelegramDirectoryGroupsFromConfig(work)).resolves.toEqual([
      { kind: "group", id: "-1001" },
      { kind: "group", id: "-1002" },
    ]);
    for (const query of ["topics:-1002", "topics:-1003", "-1001:", "-1001:topic:", ":topic:"]) {
      await expect(listTelegramDirectoryGroupsLive({ ...work, query })).resolves.toEqual([]);
    }
    expect(http.requests).toHaveLength(0);
    const query = "topics:-1001";
    const threadOwnerId = sha256Hex(`${http.cfg.channels.telegram.apiRoot}/`).slice(0, 32);
    http.responseFor = () => ({ id: -1001, type: "supergroup", is_forum: true });
    await expect(listTelegramDirectoryGroupsLive({ ...work, query })).resolves.toEqual([
      { kind: "group", id: "-1001:topic:23", threadOwnerId },
    ]);
    await expect(
      listTelegramDirectoryGroupsLive({ cfg, accountId: "home", query, limit: 1 }),
    ).resolves.toEqual([{ kind: "group", id: "-1001:topic:66", threadOwnerId }]);
    http.responseFor = () => ({ id: -1001, type: "supergroup", is_direct_messages: true });
    await expect(listTelegramDirectoryGroupsLive({ ...work, query })).resolves.toEqual([
      { kind: "group", id: "-1001:direct-topic:23", threadOwnerId },
    ]);
    http.responseFor = () => ({ id: -1001, type: "supergroup" });
    await expect(listTelegramDirectoryGroupsLive({ ...work, query })).resolves.toEqual([]);
    expect(http.requests.map(({ method }) => method)).toEqual(Array(4).fill("getChat"));
  });

  it("keeps fallback semantics when accountId is omitted", async () => {
    await withEnvAsync({ TELEGRAM_BOT_TOKEN: "tok-env" }, async () => {
      const cfg = {
        channels: {
          telegram: {
            allowFrom: ["alice"],
            groups: { "-1001": {} },
            accounts: {
              work: {
                botToken: "tok-work",
                allowFrom: ["bob"],
                groups: { "-2002": {} },
              },
            },
          },
        },
      } as unknown as OpenClawConfig;

      await expectDirectoryIds(listTelegramDirectoryPeersFromConfig, cfg, ["@alice"]);
      await expectDirectoryIds(listTelegramDirectoryGroupsFromConfig, cfg, ["-1001"]);
    });
  });
});
