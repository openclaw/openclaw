import path from "node:path";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import {
  type MockOpenAiRequestSnapshot,
  createQaGatewayChild,
  startQaMockOpenAiServer,
  type QaGatewayChild,
} from "../../../../extensions/qa-lab/api.js";
import type { ChannelAccountSnapshot } from "../../../../src/channels/plugins/types.core.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  connectHotReloadClient,
  createHotReloadConfigPatcher,
  waitForHotReloadFact,
  type HotReloadConnection,
} from "./gateway-config-hot-reload-fixtures.js";
import {
  createTelegramApi,
  telegramProofChannel,
  telegramGatewayOptions,
  telegramRequestHandler,
  settleTelegramCleanup,
} from "./telegram-gateway.test-support.js";

const BOT_ID = 424242;
const BOT_TOKEN = `${BOT_ID}:${"A".repeat(35)}`;
const CHAT_ID = -1002468135790;
const ALLOWED_SENDER = 1357;
const FORBIDDEN_SENDER = 2468;
const REJECTED_MARKER = "QA-INHERITED-POLICY-FORBIDDEN";
const REPLY_MARKER = "QA-INHERITED-POLICY-ADMITTED";
const REJECTION = `Blocked telegram group message from ${FORBIDDEN_SENDER} (groupPolicy: allowlist)`;
const repoRoot = path.resolve(import.meta.dirname, "../../../..");

test.each(["allowlist", "open"] as const)(
  "enforces inherited root %s before Telegram dispatch and delivers admitted messages",
  async (groupPolicy) => {
    const bot = { id: BOT_ID, is_bot: true, first_name: "QA Policy", username: "qa_policy_bot" };
    const chat = { id: CHAT_ID, type: "supergroup", title: "QA Policy Room", is_forum: false };
    const api = createTelegramApi({
      token: BOT_TOKEN,
      bot,
      chat,
      messageId: (count) => 9000 + count,
      now: () => Math.floor(Date.now() / 1000),
    });
    const { calls: telegramCalls, updates } = api;
    let updateId = 0;
    const sendInbound = (senderId: number, marker: string) => {
      const update = {
        update_id: ++updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1000),
          chat,
          from: { id: senderId, is_bot: false, first_name: "QA Sender" },
          text: `Reply exactly: ${marker}`,
        },
      };
      updates.enqueue(update);
    };
    await withServer(
      telegramRequestHandler(api.handle.bind(api)),
      async (apiRoot) =>
        await withTempDir("openclaw-telegram-policy-", async (workspace) => {
          const mock = await startQaMockOpenAiServer();
          const gatewayOwner = createQaGatewayChild();
          let gateway: QaGatewayChild | undefined;
          const debugRequests = async <T>(endpoint: string) => {
            const response = await fetch(`${mock.baseUrl}/debug/${endpoint}`);
            expect(response.ok).toBe(true);
            return (await response.json()) as T[];
          };
          const modelRequests = () => debugRequests<MockOpenAiRequestSnapshot>("requests");
          const telegramSessions = async () => {
            const result = (await gateway?.call("sessions.list", {})) as {
              sessions: Array<{ key: string; channel?: string; lastRunId?: string }>;
            };
            return result.sessions.filter(
              (session) => session.channel === "telegram" || session.key.includes(":telegram:"),
            );
          };
          const deliveries = () => telegramCalls.filter((call) => call.method === "sendMessage");
          try {
            gateway = await gatewayOwner.start(
              telegramGatewayOptions({
                workspace,
                apiRoot,
                command: {
                  executablePath: process.execPath,
                  argsPrefix: [path.join(repoRoot, "dist", "index.js")],
                  argsSuffix: ["--verbose"],
                },
                providerMode: "mock-openai",
                providerBaseUrl: `${mock.baseUrl}/v1`,
                telegram: telegramProofChannel(
                  apiRoot,
                  BOT_TOKEN,
                  { commands: { native: false }, streaming: { mode: "off" } },
                  {
                    groupPolicy,
                    groupAllowFrom: [String(ALLOWED_SENDER)],
                    groups: { "*": { requireMention: false } },
                  },
                ),
                messages: { groupChat: { visibleReplies: "automatic" } },
                mutateConfig: (cfg) => {
                  cfg.logging = { level: "debug", file: path.join(workspace, "gateway.log") };
                  cfg.bindings = [
                    { agentId: "qa", match: { channel: "telegram", accountId: "proof" } },
                  ];
                  return cfg;
                },
              }),
            );
            expect(new URL(gateway.baseUrl).port).not.toBe("18789");
            await expect
              .poll(() => updates.pendingPolls.size, { timeout: 30_000 })
              .toBeGreaterThan(0);
            // Synchronize on the actual denial before checking that no downstream work happened.
            if (groupPolicy === "allowlist") {
              sendInbound(FORBIDDEN_SENDER, REJECTED_MARKER);
              await expect.poll(() => gateway?.logs(), { timeout: 30_000 }).toContain(REJECTION);
              expect(await modelRequests()).toEqual([]);
              expect(await debugRequests("inflight-requests")).toEqual([]);
              expect(await telegramSessions()).toEqual([]);
              expect(deliveries()).toEqual([]);
            }
            const senderId = groupPolicy === "allowlist" ? ALLOWED_SENDER : FORBIDDEN_SENDER;
            sendInbound(senderId, REPLY_MARKER);
            await expect
              .poll(
                async () => ({
                  rejection: groupPolicy === "open" && gateway?.logs().includes(REJECTION),
                  delivered: deliveries().some((call) => call.body.text === REPLY_MARKER),
                }),
                { timeout: 30_000 },
              )
              .toEqual({ rejection: false, delivered: true });
            const requests = await modelRequests();
            expect(
              requests.some(
                (request) =>
                  request.requestKind === "agent-initial" &&
                  request.allInputText.includes(REPLY_MARKER),
              ),
            ).toBe(true);
            expect(requests.some((request) => request.allInputText.includes(REJECTED_MARKER))).toBe(
              false,
            );
            expect(deliveries()).toHaveLength(1);
            expect(String(deliveries()[0]?.body.chat_id)).toBe(String(CHAT_ID));
            expect(deliveries()[0]?.body.text).toBe(REPLY_MARKER);
          } finally {
            await settleTelegramCleanup(
              () => stopQaGatewayFixture(gatewayOwner),
              () => mock.stop(),
            );
          }
        }),
    );
  },
  180_000,
);

test("hot-reloads a healthy Telegram account beside a disabled denied env reference", async () => {
  const bot = { id: BOT_ID, is_bot: true, first_name: "QA Reload", username: "qa_reload_bot" };
  const chat = { id: CHAT_ID, type: "supergroup", title: "QA Reload Room", is_forum: false };
  const api = createTelegramApi({ token: BOT_TOKEN, bot, chat });
  await withServer(
    telegramRequestHandler(api.handle.bind(api)),
    async (apiRoot) =>
      await withTempDir("openclaw-telegram-secret-reload-", async (workspace) => {
        const mock = await startQaMockOpenAiServer();
        const gatewayOwner = createQaGatewayChild();
        let primary: HotReloadConnection | undefined;
        try {
          const gateway = await gatewayOwner.start(
            telegramGatewayOptions({
              workspace,
              apiRoot,
              command: {
                executablePath: process.execPath,
                argsPrefix: [path.join(repoRoot, "dist", "index.js")],
                argsSuffix: ["--verbose"],
              },
              providerMode: "mock-openai",
              providerBaseUrl: `${mock.baseUrl}/v1`,
              runtimeEnvPatch: { TELEGRAM_DISABLED_RELOAD_TOKEN: "999:disabled-token" },
              telegram: telegramProofChannel(
                apiRoot,
                BOT_TOKEN,
                { commands: { native: false }, streaming: { mode: "off" } },
                { groupPolicy: "open", groups: { "*": { requireMention: false } } },
              ),
              messages: { groupChat: { visibleReplies: "automatic" } },
              mutateConfig: (cfg) => {
                cfg.logging = { level: "debug", file: path.join(workspace, "gateway.log") };
                cfg.gateway = {
                  ...cfg.gateway,
                  reload: { ...cfg.gateway?.reload, mode: "hybrid" },
                };
                cfg.secrets = {
                  ...cfg.secrets,
                  providers: {
                    ...cfg.secrets?.providers,
                    retired: { source: "env", allowlist: ["UNUSED_RELOAD_TOKEN"] },
                  },
                };
                cfg.channels!.telegram!.accounts!.aoff = {
                  enabled: false,
                  botToken: {
                    source: "env",
                    provider: "retired",
                    id: "TELEGRAM_DISABLED_RELOAD_TOKEN",
                  },
                };
                cfg.bindings = [
                  { agentId: "qa", match: { channel: "telegram", accountId: "proof" } },
                ];
                return cfg;
              },
            }),
          );
          primary = await connectHotReloadClient(gateway);
          const connection = primary;
          const accounts = async () =>
            (
              await connection.client.request<{
                channelAccounts: { telegram: ChannelAccountSnapshot[] };
              }>("channels.status", { probe: false })
            ).channelAccounts.telegram;
          const ready = async () =>
            (await accounts()).find(
              (account) =>
                account.accountId === "proof" &&
                account.running &&
                account.lifecycle === "ready" &&
                !account.restartPending,
            );
          let updateId = 0;
          const deliver = async (marker: string) => {
            const cursor = api.calls.length;
            api.updates.enqueue({
              update_id: ++updateId,
              message: {
                message_id: updateId,
                date: Math.floor(Date.now() / 1000),
                chat,
                from: { id: ALLOWED_SENDER, is_bot: false, first_name: "QA Sender" },
                text: `Reply exactly: ${marker}`,
              },
            });
            const matches = () =>
              api.calls
                .slice(cursor)
                .filter((call) => call.method === "sendMessage" && call.body.text === marker);
            await expect.poll(matches, { timeout: 30_000 }).toHaveLength(1);
            expect(String(matches()[0]?.body.chat_id)).toBe(String(CHAT_ID));
          };
          // The mock holds empty polls open; delivering an update completes
          // the successful poll that makes Telegram report ready.
          await expect
            .poll(() => api.updates.pendingPolls.size, { timeout: 30_000 })
            .toBeGreaterThan(0);
          await deliver("QA-INACTIVE-SECRET-RELOAD-BEFORE");
          const before = await waitForHotReloadFact("Telegram proof account ready", ready);
          expect(before.lastStartAt).toBeGreaterThan(0);
          expect((await accounts()).find((account) => account.accountId === "aoff")).toMatchObject({
            enabled: false,
            running: false,
          });
          await expect
            .poll(() => gateway.logs(), { timeout: 30_000 })
            .toMatch(
              /SECRETS_REF_IGNORED_INACTIVE_SURFACE[^\n]*channels\.telegram\.accounts\.aoff\.botToken/,
            );
          const bootId = connection.bootId;
          const { pid } = await connection.client.request<{ pid: number }>("system.info", {});
          expect(pid).toBeGreaterThan(0);
          await createHotReloadConfigPatcher(connection)({
            channels: { telegram: { accounts: { proof: { name: "Reloaded proof" } } } },
          });
          await waitForHotReloadFact("Telegram proof account restarted", async () => {
            const account = (await accounts()).find((candidate) => candidate.accountId === "proof");
            return account?.running && (account.lastStartAt ?? 0) > (before.lastStartAt ?? 0)
              ? account
              : undefined;
          });
          await expect
            .poll(() => api.updates.pendingPolls.size, { timeout: 30_000 })
            .toBeGreaterThan(0);
          await deliver("QA-INACTIVE-SECRET-RELOAD-AFTER");
          const after = await waitForHotReloadFact(
            "Telegram proof account ready after reload",
            ready,
          );
          expect(after.lastStartAt).toBeGreaterThan(before.lastStartAt ?? 0);
          expect(after.name).toBe("Reloaded proof");
          expect((await connection.client.request<{ pid: number }>("system.info", {})).pid).toBe(
            pid,
          );
          const fresh = await connectHotReloadClient(gateway);
          try {
            expect(fresh.bootId).toBe(bootId);
            expect(connection.closes).toBe(0);
            expect(connection.hellos).toBe(1);
          } finally {
            await fresh.client.stopAndWait();
          }
        } finally {
          await settleTelegramCleanup(
            () => primary?.client.stopAndWait() ?? Promise.resolve(),
            () => stopQaGatewayFixture(gatewayOwner),
            () => mock.stop(),
          );
        }
      }),
  );
}, 180_000);
