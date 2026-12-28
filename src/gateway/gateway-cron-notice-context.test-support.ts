import { randomUUID } from "node:crypto";
import { text as readText } from "node:stream/consumers";
import { expect } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayClient } from "./client.js";
import type { GatewayServer } from "./server.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

export const NOTICE_LABEL = "Scheduler notice shown to the user in this conversation";
export type ProviderRequest = { input?: Array<Record<string, unknown>> };
export type Row = { role: string; text: string };
export type HistoryMessage = { role?: string; content?: unknown; openclawDeliveryMirror?: unknown };

export function rows(request: ProviderRequest | undefined): Row[] {
  return (request?.input ?? []).map((item) => {
    const content = item.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : ""))
              .join("")
          : JSON.stringify(item);
    return { role: String(item.role ?? item.type), text };
  });
}

export function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

type Gateway = { client: GatewayClient; server: Pick<GatewayServer, "close"> };

export async function withNoticeGateway(
  options: {
    prefix: string;
    token: string;
    reply: string;
    cleanupReason: string;
  } & ({ modelId: "notice-context" } | { modelId: "pause-notice"; signInPrompt: string }),
  run: (fixture: {
    workspaceDir: string;
    provider: ReturnType<typeof buildMockOpenAiResponsesProvider>;
    cronModelRef: string;
    requests: ProviderRequest[];
    start: () => Promise<GatewayClient>;
    restart: (reason: string) => Promise<GatewayClient>;
    send: (sessionKey: string, message: string) => Promise<ProviderRequest | undefined>;
  }) => Promise<void>,
) {
  const { modelId, token } = options;
  const state = await createOpenClawTestState({
    layout: "home",
    prefix: options.prefix,
    env: {
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      ...(modelId === "notice-context" ? { OPENCLAW_SKIP_CRON: "1" } : {}),
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
    },
  });
  let gateway: Gateway | undefined;
  let shutdownPending = false;
  const close = async (reason: string) => {
    const current = gateway;
    gateway = undefined;
    if (current) {
      try {
        await disconnectGatewayClient(current.client);
      } finally {
        shutdownPending = true;
        await current.server.close({ reason });
        shutdownPending = false;
      }
    }
  };
  const requests: ProviderRequest[] = [];
  const providerErrors: unknown[] = [];
  try {
    await withServer(
      (request, response) => {
        void (async () => {
          const body = await readText(request);
          requests.push(JSON.parse(body));
          if (modelId === "pause-notice" && body.includes(options.signInPrompt)) {
            response.writeHead(401, { "content-type": "application/json" }).end(
              JSON.stringify({
                error: {
                  message: "Incorrect API key provided.",
                  type: "invalid_request_error",
                  code: "invalid_api_key",
                },
              }),
            );
            return;
          }
          const id = `${modelId}-${requests.length}`;
          writeOpenAiResponsesText(response, {
            text: options.reply,
            messageId: id,
            responseId: id,
          });
        })().catch((error: unknown) => {
          providerErrors.push(error);
          response.writeHead(500).end(String(error));
        });
      },
      async (baseUrl) => {
        const provider = buildMockOpenAiResponsesProvider(`${baseUrl}/v1`, modelId);
        const cronProviderId = "mock-openai-cron";
        const cronModelRef = `${cronProviderId}/${provider.modelId}`;

        const config = {
          agents: {
            defaults: {
              workspace: state.workspaceDir,
              skipBootstrap: true,
              utilityModel: "",
              model: { primary: provider.modelRef },
              models: {
                [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
                ...(modelId === "pause-notice"
                  ? { [cronModelRef]: { params: { transport: "sse", openaiWsWarmup: false } } }
                  : {}),
              },
            },
          },
          gateway: { auth: { mode: "token", token } },
          models: {
            mode: "replace",
            providers: {
              [provider.providerId]: provider.config,
              ...(modelId === "pause-notice"
                ? { [cronProviderId]: { ...provider.config, apiKey: "cron-test" } }
                : {}),
            },
          },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        } satisfies OpenClawConfig;
        const start = async () => {
          gateway = await startGatewayWithClient({
            cfg: config,
            configPath: state.configPath,
            token,
            scopes: ["operator.admin", "operator.read", "operator.write"],
          });
          return gateway.client;
        };
        const send = async (sessionKey: string, message: string) => {
          const accepted = await gateway!.client.request<{ runId: string }>("agent", {
            sessionKey,
            message,
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          const completed = await gateway!.client.request(
            "agent.wait",
            { runId: accepted.runId, timeoutMs: 45_000 },
            { timeoutMs: 50_000 },
          );
          expect(completed, JSON.stringify(completed)).toMatchObject({ status: "ok" });
          return requests.at(-1);
        };
        await run({
          workspaceDir: state.workspaceDir,
          provider,
          cronModelRef,
          requests,
          start,
          async restart(reason) {
            await close(reason);
            return start();
          },
          send,
        });
        expect(providerErrors).toEqual([]);
      },
    );
  } finally {
    try {
      await close(options.cleanupReason);
    } finally {
      if (!shutdownPending) {
        await state.cleanup();
      }
    }
  }
}
