import { createServer } from "node:http";
import { streamOpenAICompletions } from "@openclaw/ai/internal/openai";
import { beforeEach, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "../../../../test/helpers/gateway-integration-fixtures.js";
import { sleepWithAbort } from "../../../infra/backoff.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../../test-utils/plugin-registration.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../../embedded-agent-helpers/assistant-message-failures.js";
import { coerceToFailoverError } from "../../failover-error.js";
import { buildEmbeddedRunnerAssistant } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { recoverAfterTransportDrop } from "./attempt-recovery.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

function recoverRateLimit(scenario: Parameters<typeof recoverAfterTransportDrop>[0]) {
  return recoverAfterTransportDrop({
    diagnostics: [],
    content: [],
    replaySafe: true,
    ...scenario,
  });
}

async function fetchRateLimit(
  pluginId: "openrouter" | "zai",
  error: { code: string | number; message?: string; type?: string; detail?: string },
  retryAfter?: string,
) {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId, artifactBasename: "index.js" });
  const provider = await registerSingleProviderPlugin(plugin);
  const server = createServer((request, response) => {
    request.resume();
    if (retryAfter) {
      response.setHeader("Retry-After", retryAfter);
    }
    respondJson(response, { error }, 429);
  });
  const url = await listenLoopback(server);
  try {
    const model = makeProviderModelFixture<"openai-completions">({
      id: pluginId === "zai" ? "glm-4.7" : "example/model",
      api: "openai-completions",
      provider: provider.id,
      baseUrl: `${url}/api/v1`,
    });
    const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
    const streamFn = () =>
      streamOpenAICompletions(model, context, { apiKey: ["test", "key"].join("-") });
    const wrapped = provider.wrapStreamFn?.({ provider: provider.id, modelId: model.id, streamFn });
    const stream = wrapped ? await wrapped(model, context) : streamFn();
    return { assistant: await stream.result(), provider };
  } finally {
    await closeHttpServer(server);
  }
}

it.each(["assistant", "prompt", "coerced"] as const)(
  "does not retry a code-only HTTP 400 rejection from %s",
  async (source) => {
    const message = "400 This prompt is longer than the free tier allows for a single request.";
    const code = "rate_limit_exceeded";
    const error = Object.assign(new Error(message), { status: 400, code });
    const recovery = recoverRateLimit({
      errorMessage: message,
      errorCode: code,
      fallbackConfigured: true,
      terminal:
        source === "assistant"
          ? undefined
          : {
              kind: "failed",
              source: "prompt",
              error: source === "coerced" ? coerceToFailoverError(error) : error,
            },
    });
    if (source === "assistant") {
      await expect(recovery).resolves.toMatchObject({ recovery: { action: "proceed" } });
    } else {
      await expect(recovery).rejects.toMatchObject({
        name: "FailoverError",
        reason: "rate_limit",
        status: 400,
      });
    }
    expect(sleepWithAbort).not.toHaveBeenCalled();
  },
);

it("routes a real HTTP per-day 429 straight to fallback with zero same-model retries", async () => {
  const { assistant } = await fetchRateLimit("openrouter", {
    code: 429,
    message: "Rate limit exceeded: free-models-per-day-high-balance.",
  });
  const realErrorMessage = buildAssistantFailoverSignal(assistant).message;
  expect(realErrorMessage).toContain("free-models-per-day-high-balance");

  const fixture = await recoverRateLimit({ errorMessage: realErrorMessage });

  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  expect(fixture.markOwnedTranscriptRetry).not.toHaveBeenCalled();
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
});

it.each<[string, "proceed" | "retry", number]>([
  // MiniMax Token Plan 2056 from #172165, without Retry-After.
  [
    '429: {"error":{"message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)","type":"rate_limit_error"},"type":"error"}',
    "proceed",
    0,
  ],
  // z.ai weekly/monthly quota from #173436.
  ["429 您已达到每周/每月使用上限，您的限额将在 2026-10-20 00:00:00 重置。", "proceed", 0],
  ["429 您已达到每周使用上限，请等待限额重置。", "proceed", 0],
  ["429 您已达到每月使用上限，请等待限额重置。", "proceed", 0],
  ["429 额度已用尽", "proceed", 0],
  ["429 配额已用尽", "proceed", 0],
  ["429 您已达到每分钟使用上限，请稍后重试。", "retry", 1],
  ["429 请求过于频繁，请稍后重试", "retry", 1],
  ["429 请求过于频繁; please retry later", "retry", 1],
])("Chinese quota recovery: %s", async (errorMessage, action, retries) => {
  const fixture = await recoverRateLimit({ errorMessage });

  expect(fixture.recovery.action).toBe(action);
  expect(sleepWithAbort).toHaveBeenCalledTimes(retries);
  expect(fixture.failoverRetryController.transientRetryCount).toBe(retries);
});

async function zaiFailure(errorCode: string, errorMessage: string) {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: "zai", artifactBasename: "index.js" });
  const provider = await registerSingleProviderPlugin(plugin);
  const model = makeProviderModelFixture<"openai-completions">({
    id: "glm-4.7",
    api: "openai-completions",
    provider: provider.id,
    baseUrl: "https://example.test/v1",
  });
  const stream = createAssistantMessageEventStream();
  const error = buildEmbeddedRunnerAssistant({
    provider: model.provider,
    model: model.id,
    stopReason: "error",
    errorMessage,
    errorCode,
  });
  stream.push({ type: "error", reason: "error", error });
  const wrapped = provider.wrapStreamFn?.({
    provider: model.provider,
    modelId: model.id,
    streamFn: () => stream,
  });
  if (!wrapped) {
    throw new Error("Expected Z.AI stream wrapper");
  }
  const response = await wrapped(model, { messages: [] });
  const terminal = await response[Symbol.asyncIterator]().next();
  if (terminal.done || terminal.value.type !== "error") {
    throw new Error("Expected Z.AI terminal error");
  }
  const streamedType = terminal.value.error.errorType;
  const assistant = await response.result();
  expect(streamedType).toBe(assistant.errorType);
  return { assistant, provider };
}

it.each([
  { code: "1308", retryAfter: undefined },
  { code: 1314, retryAfter: "1" },
])(
  "skips a Z.AI retry for HTTP 429 with an empty message ($code)",
  async ({ code, retryAfter }) => {
    const { assistant, provider } = await fetchRateLimit("zai", { code, message: "" }, retryAfter);
    expect(assistant.errorCode).toBe(String(code));
    expect(assistant.errorType).toBe("usage_limit_reached");
    const fixture = await recoverRateLimit({ assistant, providerOwner: provider });
    expect(fixture.recovery.action).toBe("proceed");
    expect(sleepWithAbort).not.toHaveBeenCalled();
  },
);

it("skips retries for a China-region Z.AI enterprise expiry over HTTP", async () => {
  const { assistant, provider } = await fetchRateLimit("zai", {
    code: "1314",
    message: "您的企业套餐已失效，请联系企业管理员。",
  });
  expect(assistant.errorType).toBe("usage_limit_reached");
  const fixture = await recoverRateLimit({ assistant, providerOwner: provider });
  expect(fixture.recovery.action).toBe("proceed");
  expect(sleepWithAbort).not.toHaveBeenCalled();
});

it.each([
  { code: "1113" },
  { code: "1113", message: "" },
  { code: 1113, message: "   " },
  { code: 1113, message: "   ", retryAfter: "1" },
  { code: "1113", message: "", type: "insufficient_quota" },
  { code: "1113", message: "", detail: "Insufficient balance" },
  { code: "1113", message: "   ", detail: "Insufficient balance" },
])("classifies Z.AI HTTP 429 code 1113 as billing (%j)", async ({ retryAfter, ...error }) => {
  const { assistant, provider } = await fetchRateLimit("zai", error, retryAfter);
  expect(classifyAssistantFailoverReason(assistant, { providerOwner: provider })).toBe("billing");
  const fixture = await recoverRateLimit({ assistant, providerOwner: provider });
  expect(fixture.recovery.action).toBe("proceed");
  expect(sleepWithAbort).not.toHaveBeenCalled();
});

it.each([
  ["1308", "proceed", 0],
  ["1314", "proceed", 0],
  ["1316", "proceed", 0],
  ["1302", "retry", 1],
  ["1313", "retry", 1],
] as const)("routes a code-only Z.AI 429 (%s)", async (errorCode, action, retries) => {
  const { assistant, provider } = await zaiFailure(errorCode, "429 status code (no body)");
  expect(assistant.errorType).toBe(retries ? undefined : "usage_limit_reached");
  const fixture = await recoverRateLimit({ assistant, providerOwner: provider });
  expect(fixture.recovery.action).toBe(action);
  expect(sleepWithAbort).toHaveBeenCalledTimes(retries);
  expect(fixture.failoverRetryController.transientRetryCount).toBe(retries);
});

it.each([
  ["1113", "Insufficient balance or no resource package. Please recharge."],
  ["1113", "您的账户已欠费，请充值后重试"],
  [
    "1113",
    "Insufficient balance or no resource package. Please recharge.; Retry-After: 30 seconds",
  ],
  ["1316", "Usage limit reached for the past 5 hours. Insufficient balance for extra usage."],
  ["1318", "Usage limit reached. Extra usage is not available due to monthly spend limit."],
])("preserves billing for a Z.AI 429 with funding evidence (%s)", async (code, message) => {
  const { assistant, provider } = await zaiFailure(code, `429 ${message}`);
  expect(classifyAssistantFailoverReason(assistant, { providerOwner: provider })).toBe("billing");
});

it.each([
  ["1308", '429 {"code":"1308"}'],
  ["1308", '429 {"code":"1308"}; Retry-After: 30 seconds'],
  ["1314", "429 status code (no body); Retry-After: 0.5 seconds"],
  ["1316", '429: {"code":1316}'],
  [
    "1314",
    "429 Your enterprise package has expired. Please contact your enterprise administrator.",
  ],
  [
    "1314",
    "429 Your enterprise package has expired. Please contact your enterprise administrator.; Retry-After: 30 seconds",
  ],
])("recognizes a Z.AI plan limit in the projected response (%s)", async (code, message) => {
  const { assistant } = await zaiFailure(code, message);
  expect(assistant.errorMessage).toBe(message);
  expect(assistant.errorType).toBe("usage_limit_reached");
});
