import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { Model } from "openclaw/plugin-sdk/llm";
import { expect, vi } from "vitest";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import { CodexAppServerClient } from "./client.js";
import { resolveCodexAppServerRuntimeOptions } from "./config.js";
import type { CodexSkillsListResponse } from "./protocol-control-plane.js";
import {
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexGetAccountResponse,
} from "./protocol.js";
import {
  getLeasedSharedCodexAppServerClient,
  releaseLeasedSharedCodexAppServerClient,
  type CodexAppServerClientFactory,
  type CodexAppServerClientOptions,
} from "./shared-client.js";

export function stubCodexInferenceTransportEnv(): void {
  for (const key of ["CODEX_CA_CERTIFICATE", "SSL_CERT_FILE", "REQUEST_METHOD"]) {
    vi.stubEnv(key, undefined);
  }
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    vi.stubEnv(key, undefined);
    vi.stubEnv(key.toLowerCase(), undefined);
  }
}

export function createCodexTestToolTerminalObserver(): NonNullable<
  EmbeddedRunAttemptParams["observeToolTerminal"]
> {
  let lastToolError: ReturnType<
    NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]>
  >["lastToolError"];

  return (observation) => {
    const record =
      typeof observation.arguments === "object" && observation.arguments !== null
        ? (observation.arguments as Record<string, unknown>)
        : {};
    const action = typeof record.action === "string" ? record.action : undefined;
    const mutation = observation.nativeMutation ?? {
      mutatingAction: observation.toolName === "message" && action === "send",
      replaySafe: !(observation.toolName === "message" && action === "send"),
    };
    const executionStarted = observation.executionStarted !== false;
    if (observation.outcome === "failure") {
      const mutatingAction = executionStarted && mutation.mutatingAction;
      lastToolError = {
        toolName: observation.toolName,
        ...(observation.meta ? { meta: observation.meta } : {}),
        ...observation.failure,
        mutatingAction,
      };
    } else if (lastToolError?.toolName === observation.toolName) {
      lastToolError = undefined;
    }
    return {
      ...(lastToolError ? { lastToolError } : {}),
      executionStarted,
      ...(Object.keys(record).length > 0 ? { executedArguments: record } : {}),
      sideEffectEvidence: executionStarted && !mutation.replaySafe,
      effectReceipt: {
        state: !executionStarted
          ? "uncertain"
          : mutation.replaySafe
            ? observation.outcome === "success"
              ? "read_completed"
              : "failed_no_effect"
            : mutation.mutatingAction && observation.outcome === "success"
              ? "mutation_committed"
              : "uncertain",
      },
    };
  };
}

export { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";

export type CodexTestAppServerClientFactory = (
  startOptions?: CodexAppServerClientOptions["startOptions"],
  authProfileId?: string,
  agentDir?: string,
  config?: CodexAppServerClientOptions["config"],
  options?: CodexAppServerClientOptions,
) => Promise<CodexAppServerClient>;

export function adaptCodexTestClientFactory(
  factory: CodexTestAppServerClientFactory,
): CodexAppServerClientFactory {
  return (options) =>
    factory(
      options?.startOptions,
      options?.authProfileId ?? undefined,
      options?.agentDir,
      options?.config,
      options,
    );
}

export function createCodexTestOAuthProfile(accountId: string, userId?: string) {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: userId },
    }),
  ).toString("base64url");
  return {
    type: "oauth" as const,
    provider: "openai",
    access: `e30.${payload}.test-signature`,
    refresh: "synthetic-refresh-token",
    expires: Date.now() + 60_000,
    accountId,
  };
}

export function createCodexTestModel(provider = "openai", input = ["text"]): Model {
  return {
    id: "gpt-5.4-codex",
    name: "gpt-5.4-codex",
    provider,
    api: "openai-chatgpt-responses",
    input,
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_000,
  } as Model;
}

export function createCodexRuntimePlanFixture(): NonNullable<
  EmbeddedRunAttemptParams["runtimePlan"]
> {
  return {
    auth: {},
    observability: {
      resolvedRef: "codex/gpt-5.4-codex",
      provider: "codex",
      modelId: "gpt-5.4-codex",
      harnessId: "codex",
    },
    transport: {
      resolveExtraParams: () => ({}),
    },
    prompt: {
      resolveSystemPromptContribution: () => undefined,
    },
    tools: {
      normalize: (tools: unknown[]) => tools,
      logDiagnostics: () => undefined,
    },
  } as unknown as NonNullable<EmbeddedRunAttemptParams["runtimePlan"]>;
}

export function assistantMessage(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-chatgpt-responses",
    provider: "openai",
    model: "gpt-5.4-codex",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp,
  };
}

export async function waitForHarnessRequest(
  harness: ReturnType<typeof createClientHarness>,
  method: string,
  startIndex = 0,
): Promise<{ id: number | string; params?: unknown }> {
  let request: { id?: number | string; method?: string; params?: unknown } | undefined;
  await vi.waitFor(
    () => {
      request = harness.writes
        .slice(startIndex)
        .map(
          (write) =>
            JSON.parse(write) as { id?: number | string; method?: string; params?: unknown },
        )
        .find((message) => message.method === method);
      expect(
        request?.id,
        `expected ${method} after write ${startIndex}; observed ${JSON.stringify(
          harness.writes
            .slice(startIndex)
            .map((write) => (JSON.parse(write) as { method: string }).method),
        )}`,
      ).toBeDefined();
    },
    { interval: 1, timeout: 5_000 },
  );
  if (request?.id === undefined) {
    throw new Error(`Codex harness did not write ${method}`);
  }
  return { id: request.id, params: request.params };
}

export function withoutCodexSkillDiscovery(methods: string[]): string[] {
  return methods.filter((method) => method !== "skills/list");
}

function readCodexInjectedDeveloperText(params: unknown): string | undefined {
  if (!isJsonObject(params) || !Array.isArray(params.items)) {
    return undefined;
  }
  const item = params.items[0];
  if (!isJsonObject(item) || item.role !== "developer" || !Array.isArray(item.content)) {
    return undefined;
  }
  const content = item.content[0];
  return isJsonObject(content) && content.type === "input_text" && typeof content.text === "string"
    ? content.text
    : undefined;
}

export function isCodexTurnContextHandoff(params: unknown): boolean {
  return (
    readCodexInjectedDeveloperText(params)?.startsWith(
      "## OpenClaw conversation instructions\n\n",
    ) === true
  );
}

export function withoutCodexTurnContextHandoffs(
  requests: ReadonlyArray<{ method: string; params?: unknown }>,
): string[] {
  return withoutCodexSkillDiscovery(
    requests
      .filter((request) => !isCodexTurnContextHandoff(request.params))
      .map(({ method }) => method),
  );
}

export function createClientHarness(
  options: {
    autoEmitExit?: boolean;
    maxFrameBytes?: number;
    onWriteCallback?: (callback: (error?: Error | null) => void) => void;
    onWrite?: (line: string, send: (message: unknown) => void) => void;
  } = {},
) {
  const stdout = new PassThrough();
  const writes: string[] = [];
  const writeEvents = new EventEmitter();
  let stdinDestroyed = false;
  let exitEmitted = false;
  let emitProcessExit: () => void = () => undefined;
  const emitExit = () => {
    if (!exitEmitted) {
      exitEmitted = true;
      emitProcessExit();
    }
  };
  type HarnessProcess = EventEmitter & {
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: (signal?: NodeJS.Signals) => unknown;
  };
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(chunk.toString());
      if (options.onWriteCallback) {
        options.onWriteCallback(callback);
      } else {
        callback();
      }
      writeEvents.emit("write");
      options.onWrite?.(chunk.toString(), (message) =>
        stdout.write(`${JSON.stringify(message)}\n`),
      );
    },
  });
  const destroyStdin = stdin.destroy.bind(stdin);
  stdin.destroy = ((error?: Error) => {
    stdinDestroyed = true;
    const result = destroyStdin(error);
    if (!exitEmitted && options.autoEmitExit !== false) {
      setImmediate(emitExit);
    }
    return result;
  }) as typeof stdin.destroy;
  const process: HarnessProcess = Object.assign(new EventEmitter(), {
    maxFrameBytes: options.maxFrameBytes,
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn((_signal?: NodeJS.Signals) => {
      process.killed = true;
    }),
  });
  emitProcessExit = () => {
    process.emit("exit", 0, null);
  };
  process.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    exitEmitted = true;
    process.exitCode = code;
    process.signalCode = signal;
    stdin.destroy();
    queueMicrotask(() => {
      for (const output of [stdout, process.stderr]) {
        output.end();
        output.resume();
      }
    });
  });
  const client = CodexAppServerClient.fromTransport(process);
  return {
    client,
    process,
    writes,
    async waitForWrite(index: number): Promise<string> {
      if (writes[index] !== undefined) {
        return writes[index];
      }
      return await new Promise<string>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          writeEvents.off("write", onWrite);
        };
        const onWrite = () => {
          if (writes[index] !== undefined) {
            cleanup();
            resolve(writes[index]);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Timed out waiting for app-server harness write ${index}`));
        }, 5_000);
        writeEvents.on("write", onWrite);
      });
    },
    get stdinDestroyed() {
      return stdinDestroyed;
    },
    emitExit,
    send(this: void, message: unknown) {
      stdout.write(`${JSON.stringify(message)}\n`);
    },
  };
}

export function createRequestClientHarness(
  onRequest: (
    method: string,
    id: unknown,
    requestParams: unknown,
    send: (message: unknown) => void,
  ) => void,
) {
  return createClientHarness({
    onWrite(line, send) {
      const message: unknown = JSON.parse(line);
      if (
        !isJsonObject(message) ||
        typeof message.method !== "string" ||
        message.id === undefined
      ) {
        return;
      }
      onRequest(message.method, message.id, message.params, send);
    },
  });
}

export function createCodexInferenceReadResponses() {
  return {
    "config/read": { config: {}, origins: {}, layers: [] },
    "account/read": { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    "skills/list": { data: [] },
  } satisfies {
    "config/read": CodexConfigReadResponse;
    "account/read": CodexGetAccountResponse;
    "skills/list": CodexSkillsListResponse;
  };
}

export function createInferenceReadyClientHarness(
  options: NonNullable<Parameters<typeof createClientHarness>[0]> = {},
) {
  const reads = createCodexInferenceReadResponses();
  return createClientHarness({
    ...options,
    onWrite: (line, send) => {
      const request: unknown = JSON.parse(line);
      if (
        isJsonObject(request) &&
        request.id !== undefined &&
        (request.method === "config/read" ||
          request.method === "account/read" ||
          request.method === "skills/list")
      ) {
        send({ id: request.id, result: reads[request.method] });
      } else {
        options.onWrite?.(line, send);
      }
    },
  });
}

export async function withLeasedCodexTestClient<T>(params: {
  agentDir: string;
  request: (method: string, params?: unknown) => Promise<unknown>;
  run: (client: CodexAppServerClient) => Promise<T>;
}): Promise<T> {
  const harness = createRequestClientHarness((method, id, requestParams, send) => {
    const result =
      method === "initialize"
        ? Promise.resolve({
            userAgent: "codex-cli/0.151.0",
            codexHome: resolveCodexAppServerHomeDir(params.agentDir),
          })
        : params.request(method, requestParams);
    void result.then(
      (value) => send({ id, result: value }),
      (error: unknown) =>
        send({
          id,
          error: {
            code: -32000,
            message: error instanceof Error ? error.message : String(error),
          },
        }),
    );
  });
  const start = vi.spyOn(CodexAppServerClient, "start").mockResolvedValueOnce(harness.client);
  try {
    const client = await getLeasedSharedCodexAppServerClient({
      startOptions: resolveCodexAppServerRuntimeOptions({
        pluginConfig: { appServer: { command: process.execPath, args: ["app-server"] } },
        codexConfigToml: null,
        requirementsToml: null,
      }).start,
      agentDir: params.agentDir,
      authProfileId: null,
    });
    try {
      return await params.run(client);
    } finally {
      releaseLeasedSharedCodexAppServerClient(client);
    }
  } finally {
    start.mockRestore();
    await harness.client.closeAndWait();
  }
}
