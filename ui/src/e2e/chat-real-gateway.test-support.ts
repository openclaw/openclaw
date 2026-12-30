import { expect } from "vitest";
import { acquireGatewayTestClient } from "../../../test/helpers/gateway-client.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";

export function createChatGatewayInstance(options: {
  name: string;
  provider: string;
  identity: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  models: Record<string, unknown>[];
  api?: string;
  agents?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  config?: Record<string, unknown>;
  entrypoint?: string[];
  env?: NodeJS.ProcessEnv;
}) {
  return createOpenClawTestInstance({
    name: options.name,
    entrypoint: options.entrypoint,
    env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined, ...options.env },
    config: {
      gateway: { controlUi: { enabled: true } },
      cron: { enabled: false },
      agents: {
        defaults: {
          model: `${options.provider}/${options.model}`,
          modelPolicy: { allow: [`${options.provider}/*`] },
          ...options.defaults,
        },
        entries: { main: { identity: { name: options.identity } } },
        ...options.agents,
      },
      models: {
        catalogRefresh: { enabled: false },
        providers: {
          [options.provider]: {
            api: options.api ?? "openai-responses",
            apiKey: options.apiKey,
            baseUrl: options.baseUrl,
            models: options.models,
          },
        },
      },
      plugins: { allow: [] },
      ...options.config,
    },
  });
}

export async function runGatewayCli(instance: OpenClawTestInstance, args: string[]) {
  const result = await instance.cli(args);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

export function connectChatGateway(instance: OpenClawTestInstance, signal: AbortSignal) {
  return acquireGatewayTestClient(
    {
      url: instance.url,
      token: instance.gatewayToken,
      env: instance.env,
      clientName: "cli",
      mode: "cli",
      scopes: ["operator.admin"],
      deviceIdentity: null,
      deviceAuthScope: instance.url,
      sharedStateMode: "read-only",
    },
    {
      signal,
      timeoutMs: 10_000,
      timeoutMessage: "Chat fixture client did not connect",
      closeMessage: "Chat fixture client closed during connect",
    },
  );
}

export function createChatGatewayFixture(instance: () => OpenClawTestInstance) {
  let client: Awaited<ReturnType<typeof connectChatGateway>> | undefined;
  return {
    resources: {
      async run(signal: AbortSignal) {
        client = await connectChatGateway(instance(), signal);
      },
      async close() {
        await client?.stopAndWait();
      },
    },
    getClient: () => {
      if (!client) {
        throw new Error("Gateway fixture client is not connected");
      }
      return client;
    },
  };
}

export function callGateway(
  instance: OpenClawTestInstance,
  method: string,
  params: Record<string, unknown>,
) {
  return runGatewayCli(instance, [
    "gateway",
    "call",
    method,
    "--json",
    "--params",
    JSON.stringify(params),
  ]);
}

export async function gatewayChatUrl(instance: OpenClawTestInstance, slug: string) {
  const { browserUrl }: { browserUrl: string } = JSON.parse(
    await runGatewayCli(instance, ["dashboard", "--json"]),
  );
  const url = new URL(browserUrl);
  url.pathname = `/chat/main/${slug}`;
  url.search = "";
  return url;
}
