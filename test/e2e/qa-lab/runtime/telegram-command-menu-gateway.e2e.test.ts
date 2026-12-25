import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
  writeJson,
} from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  readTelegramRequest,
  telegramGatewayOptions,
  settleTelegramCleanup as settleCleanup,
  succeedTelegram as succeed,
} from "./telegram-gateway.test-support.js";
type BotCommand = { command: string; description: string };
type Body = { commands?: BotCommand[]; scope?: { type?: string } };
const MENU = ["new", "stop", "status", "model", "skill", "commands", "help"];
const PLUGIN_ID = "telegram-menu-plugin-e2e";
const PLUGIN_COMMANDS = [{ name: "menu_plugin", description: "Menu plugin" }];
const TOKENS = ["A", "B", "C", "D"].map(
  (letter, index) => `${100001 + index}:${letter.repeat(35)}`,
) as [string, string, string, string];
const [COUNT_TOKEN, TEXT_TOKEN, RETRY_TOKEN, SKILL_TOKEN] = TOKENS;
function customCommands(prefix: string, count: number, description = "Configured command") {
  return Array.from({ length: count }, (_, index) => ({
    command: `${prefix}_${String(index).padStart(3, "0")}`,
    description,
  }));
}
const names = (commands: BotCommand[]) => commands.map(({ command }) => command);
const LIMIT = { ok: false, error_code: 400, description: "Bad Request: BOT_COMMANDS_TOO_MUCH" };
async function writeCommandPlugin(params: { repoRoot: string; workspace: string }) {
  const pluginDir = path.join(params.workspace, "plugins", PLUGIN_ID);
  await fs.mkdir(pluginDir, { recursive: true });
  const writePluginJson = (name: string, value: unknown) =>
    fs.writeFile(path.join(pluginDir, name), `${JSON.stringify(value, null, 2)}\n`);
  await writePluginJson("package.json", {
    name: `@openclaw/${PLUGIN_ID}`,
    version: "0.0.0",
    type: "module",
    openclaw: { extensions: ["./index.js"] },
  });
  await writePluginJson("openclaw.plugin.json", {
    id: PLUGIN_ID,
    name: "Telegram Menu Plugin E2E",
    description: "Provides a command-menu fixture for Gateway proof.",
    activation: { onStartup: true },
    configSchema: { type: "object", additionalProperties: false, properties: {} },
  });
  const pluginEntryUrl = pathToFileURL(
    path.join(params.repoRoot, "dist", "plugin-sdk", "plugin-entry.js"),
  ).href;
  await fs.writeFile(
    path.join(pluginDir, "index.js"),
    [
      `import { definePluginEntry } from ${JSON.stringify(pluginEntryUrl)};`,
      `const commands = ${JSON.stringify(PLUGIN_COMMANDS, null, 2)};`,
      "export default definePluginEntry({",
      `  id: ${JSON.stringify(PLUGIN_ID)},`,
      "  name: 'Telegram Menu Plugin E2E',",
      "  register(api) {",
      "    for (const command of commands) {",
      "      api.registerCommand({",
      "        ...command,",
      "        channels: ['telegram'],",
      "        handler: async () => ({ text: 'ok' }),",
      "      });",
      "    }",
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  return pluginDir;
}
test("registers short Telegram menus through a real Gateway", async () => {
  const calls: Array<{ token: string; body: Body }> = [];
  const polled = new Set<string>();
  let retryRejected = false;
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const [, token = "", method = ""] =
      new URL(req.url ?? "/", "http://127.0.0.1").pathname.match(/^\/bot([^/]+)\/([^/]+)$/) ?? [];
    if (method === "getMe") {
      succeed(res, { id: Number(token.split(":")[0]), is_bot: true, first_name: "QA" });
      return;
    }
    const raw = await readTelegramRequest(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (method === "getUpdates") {
      if (!polled.has(token)) {
        polled.add(token);
        succeed(res, []);
      }
      return;
    }
    if (method === "setMyCommands") {
      calls.push({ token, body: body as Body });
      if (token === RETRY_TOKEN && !body.scope && !retryRejected) {
        retryRejected = true;
        writeJson(res, 400, LIMIT);
        return;
      }
      succeed(res);
      return;
    }
    if (method === "deleteWebhook" || method === "deleteMyCommands") {
      succeed(res);
      return;
    }
    writeJson(res, 404, { ok: false, error_code: 404, description: "Not Found" });
  };
  await withServer(
    (req, res) => {
      void handleRequest(req, res);
    },
    async (apiRoot) =>
      await withTempDir("openclaw-telegram-menu-", async (workspace) => {
        let mock: Awaited<ReturnType<typeof startQaMockOpenAiServer>> | undefined;
        const gatewayOwner = createQaGatewayChild();
        try {
          const repoRoot = path.resolve(import.meta.dirname, "../../../..");
          const pluginDir = await writeCommandPlugin({ repoRoot, workspace });
          const skillDir = path.join(workspace, "skills", "menu-proof");
          await fs.mkdir(skillDir, { recursive: true });
          await fs.writeFile(
            path.join(skillDir, "SKILL.md"),
            "---\nname: menu-proof\ndescription: Proof\nuser-invocable: true\n---\n# Proof\n",
          );
          const countCustom = customCommands("count", 100);
          const textCustom = customCommands("text", 24, "x".repeat(256));
          const retryCustom = customCommands("retry", 2);
          const skillCustom = customCommands("skillcustom", 100);
          const baseAccount = {
            enabled: true,
            dmPolicy: "disabled" as const,
            groupPolicy: "disabled" as const,
            commands: { native: true, nativeSkills: false },
          };
          const account = (token: string, commands: BotCommand[], nativeSkills = false) => ({
            enabled: true,
            botToken: token,
            apiRoot,
            commands: { native: true, nativeSkills },
            customCommands: commands,
          });
          mock = await startQaMockOpenAiServer();
          await gatewayOwner.start(
            telegramGatewayOptions({
              workspace,
              apiRoot,
              providerBaseUrl: `${mock.baseUrl}/v1`,
              telegram: {
                ...baseAccount,
                defaultAccount: "count",
                accounts: {
                  count: account(COUNT_TOKEN, countCustom),
                  text: account(TEXT_TOKEN, textCustom),
                  retry: account(RETRY_TOKEN, retryCustom),
                  skill: account(SKILL_TOKEN, skillCustom, true),
                },
              },
              runtimeEnvPatch: {
                OPENCLAW_SKIP_CHANNELS: undefined,
                OPENCLAW_SKIP_PROVIDERS: undefined,
              },
              mutateConfig: (cfg) => {
                cfg.bindings = [
                  ...(cfg.bindings ?? []),
                  { agentId: "qa", match: { channel: "telegram", accountId: "skill" } },
                ];
                cfg.plugins = {
                  ...cfg.plugins,
                  allow: [...new Set([...(cfg.plugins?.allow ?? []), PLUGIN_ID])],
                  entries: {
                    ...cfg.plugins?.entries,
                    [PLUGIN_ID]: { enabled: true },
                  },
                  load: {
                    ...cfg.plugins?.load,
                    paths: [...new Set([...(cfg.plugins?.load?.paths ?? []), pluginDir])],
                  },
                };
                return cfg;
              },
            }),
          );
          const scoped = (token: string, group = false) =>
            calls.filter(
              (call) =>
                call.token === token && (call.body.scope?.type === "all_group_chats") === group,
            );
          const payload = (token: string, group = false, index = -1) =>
            scoped(token, group).at(index)?.body.commands ?? [];
          await expect
            .poll(() => TOKENS.every((token) => scoped(token, true).length >= 1), {
              interval: 50,
              timeout: 30_000,
            })
            .toBe(true);
          expect(names(payload(COUNT_TOKEN))).toEqual([
            "skill",
            ...names(countCustom.slice(0, 99)),
          ]);
          const textPayload = payload(TEXT_TOKEN);
          expect(names(textPayload)).toEqual([...names(textCustom), ...MENU]);
          expect(textPayload[0]?.description.length).toBeLessThan(256);
          expect(names(payload(RETRY_TOKEN, false, 0))).toEqual([...names(retryCustom), ...MENU]);
          expect(names(payload(RETRY_TOKEN, false, 1))).toEqual([
            ...names(retryCustom),
            ...MENU.slice(0, 5),
          ]);
          expect(names(payload(SKILL_TOKEN))).toEqual([
            "skill",
            ...names(skillCustom.slice(0, 99)),
          ]);
          for (const token of TOKENS) {
            expect(payload(token, true)).toEqual(payload(token));
          }
          expect(
            calls
              .flatMap((call) => call.body.commands ?? [])
              .every(
                (command) => Object.keys(command).toSorted().join(",") === "command,description",
              ),
          ).toBe(true);
        } finally {
          await settleCleanup(
            async () => await stopQaGatewayFixture(gatewayOwner),
            async () => await mock?.stop(),
          );
        }
      }),
  );
}, 120_000);
