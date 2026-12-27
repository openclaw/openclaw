import os from "node:os";
import type { OpenClawPluginServiceContextV2 } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { vi } from "vitest";
import type { OpenClawPluginApi } from "./api.js";
import plugin from "./index.js";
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

export function createVoiceCallServiceContext(
  overrides: Partial<OpenClawPluginServiceContextV2> = {},
): OpenClawPluginServiceContextV2 {
  return {
    config: {},
    stateDir: os.tmpdir(),
    logger: createVoiceCallLogger(),
    scheduler: createTestPluginServiceScheduler(),
    ...overrides,
  };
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
    coreConfig?: OpenClawPluginApi["config"];
    logger?: OpenClawPluginApi["logger"];
    registrationMode?: OpenClawPluginApi["registrationMode"];
    startOnRegistration?: OpenClawPluginServiceContextV2;
    sessionStore?: Record<string, unknown>;
  } = {},
) {
  let service: Parameters<OpenClawPluginApi["registerService"]>[0] | undefined;
  let toolFactory: ToolFactory | undefined;
  let cli: Parameters<OpenClawPluginApi["registerCli"]>[0] | undefined;
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>();
  const methodScopes = new Map<string, string | undefined>();
  let gatewayStart: Parameters<typeof api.on<"gateway_start">>[1] | undefined;
  let transcriptReader:
    | Parameters<OpenClawPluginApi["registerMemoryTranscriptReader"]>[0]
    | undefined;
  const api = createTestPluginApi({
    id: "voice-call",
    name: "Voice Call",
    description: "test",
    version: "0",
    registrationMode: params.registrationMode ?? "full",
    pluginConfig: params.config ?? { provider: "mock" },
    config: params.coreConfig ?? {},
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
    registerMemoryTranscriptReader: (reader) => {
      transcriptReader = reader;
    },
    on: (hookName, handler) => {
      if (hookName === "gateway_start") {
        gatewayStart = handler as typeof gatewayStart;
      }
    },
    registerService: (registered) => {
      service = registered;
      if (params.startOnRegistration) {
        if (registered.apiVersion !== 2) {
          throw new Error("Expected scheduler-owned voice-call service");
        }
        void registered.start(params.startOnRegistration);
      }
    },
  });
  plugin.register(api);
  if (service?.apiVersion !== 2 || !toolFactory || !cli) {
    throw new Error("Missing voice-call registration");
  }
  const factory = toolFactory;
  return {
    service,
    toolFactory: factory,
    cli,
    methods,
    methodScopes,
    transcriptReader,
    tool: () => factory({}),
    gatewayStart: () => void gatewayStart?.({ port: 0 }, { port: 0 }),
  };
}
