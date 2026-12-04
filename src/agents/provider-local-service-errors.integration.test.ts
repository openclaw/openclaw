import fs from "node:fs/promises";
import path from "node:path";
import { APIError } from "openai/core/error";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { streamOpenAICompletions } from "../../packages/ai/src/providers/openai-completions.js";
import { assignTransportErrorDetails } from "../../packages/ai/src/transports/transport-stream-shared.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as backoff from "../infra/backoff.js";
import "../llm/ai-transport-host.js";
import { isRetryableAssistantError } from "../llm/utils/retry.js";
import { buildAssistantFailoverSignal } from "./embedded-agent-helpers/assistant-message-failures.js";
import { formatUserFacingAssistantErrorText } from "./embedded-agent-helpers/error-text.js";
import { createRetryController } from "./embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { classifyFailoverSignal } from "./failover/classify.js";
import { attachModelProviderLocalService } from "./provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

// Only backoff is accelerated: spawn, health, SDK wrapping, stream failure,
// assistant projection, retry decisions, and user-facing formatting are real.
beforeEach(() => {
  vi.spyOn(backoff, "sleepWithAbort").mockResolvedValue(undefined);
});

const fixture = createProviderLocalServiceTestFixture();
const dirs = createTempDirTracker();
afterEach(async () => {
  await fixture.cleanup();
  dirs.cleanup();
  vi.restoreAllMocks();
});

it.each([
  ["exit", "exited before readiness with code 1", "EXIT-PROOF", undefined],
  ["idle", "did not become ready", "IDLE-PROOF", undefined],
  ["kill", "exited with signal SIGKILL", "", undefined],
  ["progress-then-kill", "exited with signal SIGKILL", "", 500],
] as const)(
  "surfaces %s local-service failure without restarting it",
  async (mode, detail, marker, timeoutMs) => {
    const port = await fixture.claimPort();
    const dir = dirs.make("local-service-error-");
    const starts = path.join(dir, "starts");
    const script = path.join(dir, "server.cjs");
    await fs.writeFile(
      script,
      `
    const fs = require("node:fs");
    const http = require("node:http");
    fs.appendFileSync(${JSON.stringify(starts)}, "start\\n");
    const mode = ${JSON.stringify(mode)};
    if (mode === "exit" || mode === "idle") {
      console.error(mode === "exit" ? "EXIT-PROOF: connection error loading model" : "IDLE-PROOF: timeout loading model");
      console.error(process.env.SERVICE_SECRET);
      if (mode === "exit") process.exit(1);
      setInterval(() => {}, 1000);
    } else {
      http.createServer((req, res) => {
        if (req.url === "/health") return res.end("ok");
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = 'data: ' + JSON.stringify({
          id: "proof", object: "chat.completion.chunk", created: 1, model: "proof-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }]
        }) + '\\n\\n';
        res.write(chunk);
        if (mode === "progress-then-kill") {
          // Keep the real request active past the fixed 500ms acquisition deadline.
          let chunks = 1;
          setInterval(() => {
            res.write(chunk);
            if (++chunks === 7) process.kill(process.pid, "SIGKILL");
          }, 100);
        } else {
          setTimeout(() => process.kill(process.pid, "SIGKILL"), 25);
        }
      }).listen(${port}, "127.0.0.1");
    }
  `,
    );
    const model = attachModelProviderLocalService(
      makeProviderModelFixture<"openai-completions">({
        id: "proof-model",
        provider: "proofsrv",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requestTimeoutMs: timeoutMs,
      }),
      {
        command: process.execPath,
        args: [script],
        env: { SERVICE_SECRET: "synthetic-local-service-secret" },
        healthUrl: `http://127.0.0.1:${port}/health`,
        readyTimeoutMs: mode === "idle" ? 500 : 5_000,
      },
    );
    const controller = createRetryController();
    let result;
    let retry;
    let progressChunks: number;
    do {
      progressChunks = 0;
      const stream = streamOpenAICompletions(
        model,
        {
          messages: [{ role: "user", content: "say hi", timestamp: 1 }],
        },
        { apiKey: "synthetic-key" },
      );
      for await (const event of stream) {
        if (event.type === "text_delta") {
          progressChunks += 1;
        }
      }
      result = await stream.result();
      const signal = buildAssistantFailoverSignal(result);
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      retry =
        classification?.kind === "reason" &&
        (await controller.maybeRetryTransient({
          ...signal,
          reason: classification.reason,
          sameModelRetry: classification.sameModelRetry,
        }));
    } while (retry);
    const text = formatUserFacingAssistantErrorText(result);
    const count = (await fs.readFile(starts, "utf8")).trim().split("\n").length;
    expect.soft(text).toContain(`proofsrv local service ${detail}`);
    if (marker) {
      expect.soft(text).toContain(marker);
    }
    expect.soft(text).not.toContain("synthetic-local-service-secret");
    expect.soft(isRetryableAssistantError(result)).toBe(false);
    if (timeoutMs !== undefined) {
      expect.soft(progressChunks).toBeGreaterThanOrEqual(6);
    }
    expect(count).toBe(1);
  },
);

it("keeps ordinary remote connection failures retryable with the existing network copy", async () => {
  const port = await fixture.claimPort();
  const model = makeProviderModelFixture<"openai-completions">({
    id: "proof-model",
    provider: "remote-proof",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });
  const result = await streamOpenAICompletions(
    model,
    {
      messages: [{ role: "user", content: "say hi", timestamp: 1 }],
    },
    { apiKey: "synthetic-key" },
  ).result();
  expect(formatUserFacingAssistantErrorText(result)).toContain(
    "Couldn't connect to the AI service.",
  );
  expect(isRetryableAssistantError(result)).toBe(true);
});

it("keeps an upstream service failure retryable without displaying its imitation local diagnostic", () => {
  const message = "proofsrv local service exited with signal SIGKILL; stderr: opaque upstream text";
  const result = makeAssistantMessageFixture({ content: [] });
  assignTransportErrorDetails(
    result,
    new APIError(503, { code: "local_service_failed", message }, message, new Headers()),
  );
  expect(result.errorMessage).toContain(message);
  expect(formatUserFacingAssistantErrorText(result)).not.toContain("opaque upstream text");
  expect(isRetryableAssistantError(result)).toBe(true);
});

it("preserves a failed spawn through the SDK cause wrapper", async () => {
  const port = await fixture.claimPort();
  const model = attachModelProviderLocalService(
    makeProviderModelFixture<"openai-completions">({
      id: "proof-model",
      provider: "proofsrv",
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    }),
    {
      command: process.execPath,
      cwd: path.join(dirs.make("local-service-missing-"), "missing-cwd"),
    },
  );
  const result = await streamOpenAICompletions(
    model,
    {
      messages: [{ role: "user", content: "say hi", timestamp: 1 }],
    },
    { apiKey: "synthetic-key" },
  ).result();
  expect(formatUserFacingAssistantErrorText(result)).toContain(
    "proofsrv local service failed to start",
  );
  expect(isRetryableAssistantError(result)).toBe(false);
});
