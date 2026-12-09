import type { OpenClawPluginServiceContextV3 } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { vi } from "vitest";
import type { OpenClawPluginApi } from "./api.js";
import plugin from "./index.js";
import { createVoiceCallAcceptedWorkForTest } from "./src/accepted-call-work.test-support.js";
import { createMockSessionRuntime } from "./src/runtime.fast-context.test-support.js";

export type VoiceCallTestTool = {
  parameters: unknown;
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    content?: Array<{ text?: string }>;
    details: { error?: unknown; success?: boolean; found?: boolean; call?: { state?: string } };
  }>;
};
type ToolFactory = (context: Record<string, unknown>) => VoiceCallTestTool;

export async function createVoiceCallServiceContext(
  overrides: Partial<Omit<OpenClawPluginServiceContextV3, "sessionWork" | "scheduler">> = {},
): Promise<OpenClawPluginServiceContextV3> {
  const { context } = await createVoiceCallAcceptedWorkForTest(overrides.config);
  return { ...context, ...overrides };
}

export function createVoiceCallLogger(onError?: (message: string) => void) {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn((message: string) => onError?.(message)),
  };
}

export function registerVoiceCall(
  params: {
    config?: Record<string, unknown>;
    logger?: OpenClawPluginApi["logger"];
    registrationMode?: OpenClawPluginApi["registrationMode"];
    startOnRegistration?: OpenClawPluginServiceContextV3;
    /** Session rows the plugin reads through api.runtime.agent.session. */
    sessionStore?: Record<string, unknown>;
  } = {},
) {
  let service: Parameters<OpenClawPluginApi["registerService"]>[0] | undefined;
  let toolFactory: ToolFactory | undefined;
  let cli: Parameters<OpenClawPluginApi["registerCli"]>[0] | undefined;
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>();
  const methodScopes = new Map<string, string | undefined>();
  plugin.register(
    createTestPluginApi({
      id: "voice-call",
      name: "Voice Call",
      description: "test",
      version: "0",
      registrationMode: params.registrationMode ?? "full",
      pluginConfig: params.config ?? { provider: "mock" },
      runtime: {
        tts: { textToSpeechTelephony: vi.fn() },
        config: { current: () => ({}) },
        agent: { session: createMockSessionRuntime(params.sessionStore ?? {}) },
      } as unknown as OpenClawPluginApi["runtime"],
      logger: params.logger ?? createVoiceCallLogger(),
      registerGatewayMethod: (method, handler, options) => {
        methods.set(method, handler);
        methodScopes.set(method, options?.scope);
      },
      registerTool: (registration) => {
        toolFactory =
          typeof registration === "function"
            ? (registration as unknown as ToolFactory)
            : () => registration as unknown as VoiceCallTestTool;
      },
      registerCli: (registrar) => {
        cli = registrar;
      },
      registerService: (registered) => {
        service = registered;
        if (params.startOnRegistration) {
          if (registered.apiVersion !== 3) {
            throw new Error("Expected scheduler-owned voice-call service");
          }
          void registered.start(params.startOnRegistration);
        }
      },
    }),
  );
  if (service?.apiVersion !== 3 || !toolFactory || !cli) {
    throw new Error("Missing voice-call registration");
  }
  const factory = toolFactory;
  return { service, toolFactory: factory, cli, methods, methodScopes, tool: () => factory({}) };
}
