import { createChannelApprovalHandlerFromCapability } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withGatewayNativeApprovalRuntime } from "./approval-gateway-runtime-context.js";
import type { GatewayNativeApprovalRuntime } from "./approval-gateway-runtime.types.js";
import { createApprovalNativeRouteCoordinator } from "./approval-native-route-coordinator.js";

const { slackPlugin, createSlackWebClient } = await loadBundledPluginFacade<{
  slackPlugin: ChannelPlugin;
  createSlackWebClient: (
    token: string,
    options: {
      slackApiUrl: string;
      retryConfig: { retries: number };
    },
  ) => unknown;
}>({ pluginId: "slack", artifactBasename: "api" });
const { sendMessageSlack } = await loadBundledPluginFacade<{
  sendMessageSlack: (
    to: string,
    text: string,
    options: {
      cfg: OpenClawConfig;
      accountId: string;
    },
  ) => Promise<unknown>;
}>({ pluginId: "slack", artifactBasename: "runtime-api" });
const slackApprovalCapability = slackPlugin.approvalCapability;
if (!slackApprovalCapability) {
  throw new Error("Missing public Slack approval capability");
}

afterEach(() => vi.unstubAllEnvs());

it.each([
  "lost-confirmation",
  "incomplete-confirmation",
  "rejected",
  "request-timeout",
  "acknowledged",
  "expired",
] as const)("captures native approval and route-notice writes after %s", async (mode) => {
  for (const key of [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "OPENCLAW_PROXY_ACTIVE",
  ]) {
    vi.stubEnv(key, undefined);
  }
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-offline-fixture",
        appToken: "xapp-offline-fixture",
        execApprovals: { enabled: true, approvers: ["U123OWNER"], target: "channel" },
      },
    },
  };
  const wire: Array<{ method: string; body: Record<string, string>; accepted: boolean }> = [];
  await withServer(
    (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.once("end", () => {
        const fields = Object.fromEntries(new URLSearchParams(body));
        const native = request.url === "/api/chat.postMessage" && Boolean(fields.blocks);
        const rejected = native && (mode === "rejected" || mode === "request-timeout");
        wire.push({ method: request.url ?? "", body: fields, accepted: !rejected });
        if (native && mode === "lost-confirmation") {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        if (native && mode === "incomplete-confirmation") {
          response.end("{}");
          return;
        }
        response.end(
          JSON.stringify(
            rejected
              ? {
                  ok: false,
                  error: mode === "request-timeout" ? "request_timeout" : "invalid_arguments",
                  needed: "fixture-valid-blocks",
                }
              : { ok: true, ts: "1700000000.000100", channel: "C123ROOM" },
          ),
        );
      });
    },
    async (url) => {
      vi.stubEnv("SLACK_API_URL", url + "/api/");
      const webClientOptions = { slackApiUrl: url + "/api/", retryConfig: { retries: 0 } };
      const client = createSlackWebClient("xoxb-offline-fixture", webClientOptions);
      const routeCoordinator = createApprovalNativeRouteCoordinator();
      const gateway: GatewayNativeApprovalRuntime = {
        getRuntimeConfig: () => cfg,
        request: async <T>() => [] as T,
        requestRoute: async <T>(method: "send", params: Record<string, unknown>): Promise<T> => {
          expect(method).toBe("send");
          expect(params.channel).toBe("slack");
          expect(params.to).toBe("channel:C123ROOM");
          return (await sendMessageSlack(String(params.to), String(params.message), {
            cfg,
            accountId: "default",
          })) as T;
        },
        routeCoordinator,
        subscribe: () => () => {},
      };
      const handler = await withGatewayNativeApprovalRuntime(gateway, () =>
        createChannelApprovalHandlerFromCapability({
          label: "test/slack-approval-delivery",
          clientDisplayName: "Offline Slack approval proof",
          channel: "slack",
          channelLabel: "Slack",
          accountId: "default",
          capability: slackApprovalCapability,
          cfg,
          context: { app: { client, webClientOptions }, workspaceTeamId: "TWORKSPACE" },
        }),
      );
      if (!handler) {
        throw new Error("Missing Slack approval handler");
      }
      const request = {
        id: "approval-fixture-187690",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        request: {
          command: "echo offline-approval-proof",
          turnSourceChannel: "slack",
          turnSourceTo: "channel:C123ROOM",
          turnSourceAccountId: "default",
          allowedDecisions: ["allow-once", "deny"] as const,
        },
      };
      try {
        await handler.start();
        await handler.handleRequested(request);
        if (mode === "expired") {
          await handler.handleExpired(request.id);
        } else {
          // Missing confirmation must not create an entry that could be updated.
          await handler.handleResolved({
            id: request.id,
            decision: "allow-once",
            ts: Date.now(),
          });
        }
        const native = wire.filter(
          (entry) => entry.method === "/api/chat.postMessage" && entry.body.blocks,
        );
        const fallback = wire.filter(
          (entry) => entry.method === "/api/chat.postMessage" && !entry.body.blocks,
        );
        const updates = wire.filter((entry) => entry.method === "/api/chat.update");
        console.info("SLACK_APPROVAL_WIRE " + JSON.stringify({ mode, wire }));
        expect(native).toHaveLength(1);
        expect(fallback).toHaveLength(mode === "rejected" || mode === "request-timeout" ? 1 : 0);
        if (mode === "rejected" || mode === "request-timeout") {
          expect(fallback[0]?.body.text).toContain("could not deliver the native approval request");
          expect(fallback[0]?.body.text).toContain("allow-once|deny");
        }
        expect(updates).toHaveLength(mode === "acknowledged" || mode === "expired" ? 1 : 0);
        if (updates.length) {
          expect(updates[0]?.body.ts).toBe("1700000000.000100");
          expect(updates[0]?.body.text).toMatch(mode === "expired" ? /expired/i : /allowed once/i);
        }
        for (const [senderId, authorized] of [
          ["U123OWNER", true],
          ["U999OTHER", false],
        ] as const) {
          expect(
            await slackApprovalCapability.authorizeActorActionAsync?.({
              cfg,
              accountId: "default",
              senderId,
              action: "approve",
              approvalKind: "exec",
            }),
          ).toMatchObject({ authorized });
        }
      } finally {
        await handler.stop();
        routeCoordinator.close();
      }
    },
  );
});
