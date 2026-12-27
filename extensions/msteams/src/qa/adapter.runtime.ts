import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { QaRunnerCliRegistration } from "openclaw/plugin-sdk/qa-runner-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { startMSTeamsQaBotFrameworkServer } from "./bot-framework-server.js";

type AdapterFactory = NonNullable<QaRunnerCliRegistration["adapterFactory"]>;
type FactoryContext = Parameters<AdapterFactory["create"]>[0];
type AdapterDefinition = Awaited<ReturnType<AdapterFactory["create"]>>;

const SERVICE_URL = "https://smba.trafficmanager.net/qa";
const APP_ID = "qa-msteams-app";
const TENANT_ID = "qa-msteams-tenant";
const DRIVER_ID = "qa-msteams-driver";
const DRIVER_AAD_OBJECT_ID = "00000000-0000-4000-8000-000000000002";
const TEAM_ID = "qa-msteams-team";
const TEAM_AAD_GROUP_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_ACCOUNT_ID = "default";

function nativeConversationId(logicalId: string) {
  return logicalId.startsWith("19:") ? logicalId : `19:${logicalId}@thread.tacv2`;
}

function renderMSTeamsQaText(text: string) {
  const mentionText = "<at>openclaw</at>";
  const renderedText = text.replace(/@openclaw\b/giu, mentionText);
  return {
    text: renderedText,
    ...(renderedText === text
      ? {}
      : {
          entities: [
            {
              type: "mention",
              text: mentionText,
              mentioned: { id: APP_ID, name: "OpenClaw QA" },
            },
          ],
        }),
  };
}

function activityText(activity: Record<string, unknown>) {
  return typeof activity.text === "string" ? activity.text : "";
}

function createMSTeamsQaBotToken() {
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({ appid: APP_ID, jti: randomUUID(), tid: TENANT_ID }),
    "qa",
  ].join(".");
}

async function waitForMSTeamsChannelReady(
  gateway: Parameters<AdapterDefinition["waitReady"]>[0]["gateway"],
  timeoutMs = resolveTimeoutMs("plugin.msteams.qa-ready", 60_000),
  pollIntervalMs = 500,
) {
  const deadline = Date.now() + timeoutMs;
  const statusTimeoutMs = resolveTimeoutMs("plugin.msteams.qa-status", 2_000);
  const rpcTimeoutMs = resolveTimeoutMs("plugin.msteams.qa-status-rpc", 5_000);
  let lastAccounts: unknown;
  for (let remaining = deadline - Date.now(); remaining > 0; remaining = deadline - Date.now()) {
    const payload = (await gateway.call(
      "channels.status",
      { probe: false, timeoutMs: Math.min(remaining, statusTimeoutMs, rpcTimeoutMs) },
      { timeoutMs: Math.min(remaining, rpcTimeoutMs) },
    )) as {
      channelAccounts?: Record<string, Array<Record<string, unknown>>>;
    };
    const accounts = payload.channelAccounts?.msteams ?? [];
    lastAccounts = accounts;
    const account = accounts.find((entry) => entry.accountId === DEFAULT_ACCOUNT_ID);
    if (
      account?.running === true &&
      account.lifecycle === "ready" &&
      account.connected === true &&
      account.restartPending !== true
    ) {
      return;
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`msteams did not become ready; last accounts: ${JSON.stringify(lastAccounts)}`);
}

export async function createMSTeamsQaTransportAdapter(
  context: FactoryContext,
): Promise<AdapterDefinition> {
  const accountId = context.adapterOptions?.sutAccountId?.trim() || DEFAULT_ACCOUNT_ID;
  let webhookUrl: string | undefined;
  const nonce = randomUUID();
  const botToken = createMSTeamsQaBotToken();
  const bootstrapPath = path.join(context.outputDir, ".msteams-private-qa-bootstrap.mjs");
  const busByNativeMessageId = new Map<string, string>();
  const nativeByBusMessageId = new Map<string, string>();
  const conversations = new Map<string, { id: string; kind: "channel" | "direct" | "group" }>();
  const requireGroupMention = context.adapterOptions?.transportPolicy?.requireGroupMention === true;
  const connector = await startMSTeamsQaBotFrameworkServer({
    botToken,
    nonce,
    async onOutbound(outbound) {
      const conversation = conversations.get(outbound.conversationId);
      const kind = conversation?.kind ?? "channel";
      const conversationId = conversation?.id ?? outbound.conversationId;
      const message = await context.messages.addOutboundMessage({
        accountId,
        to: `${kind === "direct" ? "dm" : kind}:${conversationId}`,
        senderId: APP_ID,
        text: activityText(outbound.activity),
        timestamp: Date.now(),
        ...(outbound.threadId
          ? { threadId: busByNativeMessageId.get(outbound.threadId) ?? outbound.threadId }
          : {}),
      });
      nativeByBusMessageId.set(message.id, outbound.activityId);
      busByNativeMessageId.set(outbound.activityId, message.id);
    },
  });
  try {
    await fs.mkdir(context.outputDir, { recursive: true });
    await fs.writeFile(
      bootstrapPath,
      [
        'const key = Symbol.for("openclaw.msteams.privateQaRuntime");',
        `globalThis[key] = ${JSON.stringify({
          connectorUrl: connector.baseUrl,
          nonce,
          botToken,
        })};`,
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    await connector.close().catch(() => undefined);
    throw error;
  }
  const bootstrapUrl = pathToFileURL(bootstrapPath).href;

  return {
    id: "msteams",
    label: "Microsoft Teams live",
    accountId,
    requiredPluginIds: ["msteams"],
    supportedActions: [],
    async sendInbound(input) {
      const { id, kind } = input.conversation;
      const conversationId = nativeConversationId(id);
      const nativeThreadId = input.threadId
        ? (nativeByBusMessageId.get(input.threadId) ?? input.threadId)
        : undefined;
      conversations.set(conversationId, { id, kind });
      const activityId = `qa-inbound-${randomUUID()}`;
      const rendered = renderMSTeamsQaText(input.text);
      const activity = {
        id: activityId,
        type: "message",
        ...rendered,
        timestamp: new Date().toISOString(),
        channelId: "msteams",
        serviceUrl: SERVICE_URL,
        from: {
          id: DRIVER_ID,
          aadObjectId: DRIVER_AAD_OBJECT_ID,
          name: input.senderName ?? "Teams QA Driver",
        },
        recipient: { id: APP_ID, name: "OpenClaw QA" },
        conversation: {
          id: nativeThreadId ? `${conversationId};messageid=${nativeThreadId}` : conversationId,
          conversationType:
            kind === "direct" ? "personal" : kind === "group" ? "groupChat" : "channel",
          tenantId: TENANT_ID,
        },
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        channelData: {
          tenant: { id: TENANT_ID },
          ...(kind === "channel"
            ? {
                team: { id: TEAM_ID, aadGroupId: TEAM_AAD_GROUP_ID },
                channel: { id: conversationId },
              }
            : {}),
        },
      };
      if (!webhookUrl) {
        throw new Error("Microsoft Teams QA Gateway URL has not been configured");
      }
      const { response, release } = await fetchWithSsrFGuard({
        url: webhookUrl,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${botToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(activity),
        },
        policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(webhookUrl),
        maxRedirects: 0,
        auditContext: "msteams-private-qa-ingress",
      });
      try {
        await response.text();
        if (!response.ok) {
          throw new Error(`Microsoft Teams QA ingress returned HTTP ${response.status}`);
        }
      } finally {
        await release();
      }
      const message = await context.messages.addInboundMessage({
        ...input,
        accountId,
        senderId: DRIVER_ID,
      });
      nativeByBusMessageId.set(message.id, activityId);
      busByNativeMessageId.set(activityId, message.id);
      return message;
    },
    resetTransport() {
      busByNativeMessageId.clear();
      nativeByBusMessageId.clear();
      conversations.clear();
    },
    createGatewayConfig: () => {
      return {
        channels: {
          msteams: {
            enabled: true,
            appId: APP_ID,
            appPassword: "private-qa-secret",
            tenantId: TENANT_ID,
            dmPolicy: "allowlist",
            allowFrom: [DRIVER_AAD_OBJECT_ID],
            groupPolicy: "open",
            requireMention: requireGroupMention,
            replyStyle: "thread",
            webhook: { path: "/api/messages" },
            legacyWebhook: false,
          },
        },
      } satisfies Pick<OpenClawConfig, "channels" | "messages">;
    },
    createRuntimeEnvPatch: () => ({
      OPENCLAW_BUILD_PRIVATE_QA: "1",
      NODE_OPTIONS: [process.env.NODE_OPTIONS?.trim(), `--import=${bootstrapUrl}`]
        .filter(Boolean)
        .join(" "),
    }),
    createRuntimePreloads: () => [bootstrapUrl],
    prepareFlow: async ({ gateway }) => {
      webhookUrl = new URL("/api/messages", gateway.baseUrl).toString();
      // Flow messages use bus IDs; send receipts and explicit thread targets use
      // Connector IDs. Keep that translation with the adapter that records it.
      return { msteamsNativeMessageId: (busId: string) => nativeByBusMessageId.get(busId) };
    },
    waitReady: ({ gateway, timeoutMs, pollIntervalMs }) =>
      waitForMSTeamsChannelReady(gateway, timeoutMs, pollIntervalMs),
    buildAgentDelivery: ({ target }) => ({
      channel: "msteams",
      to: target,
      replyChannel: "msteams",
      replyTo: target,
    }),
    async handleAction() {
      throw new Error("Microsoft Teams live QA adapter does not implement transport actions");
    },
    createReportNotes: () => [
      "Uses a loopback Bot Framework Connector with the real Microsoft Teams plugin and Gateway.",
    ],
    async cleanup() {
      try {
        await connector.close();
      } finally {
        await fs.rm(bootstrapPath, { force: true });
      }
    },
  };
}
