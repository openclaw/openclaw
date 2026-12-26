import { afterEach, expect, it, vi } from "vitest";
import { projectChatStatusEvent } from "../../gateway/server-chat-live-text.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun } from "./execute.js";
import { wrapPreparedCliRunWithTestAdmission } from "./execute.test-support.js";

const NOW = Date.parse("2026-12-25T00:00:00Z");
const execute = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun);

afterEach(() => {
  vi.useRealTimers();
});

it("shows a chat countdown while Claude waits to retry an unavailable provider", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
    buildAnthropicCliBackend: () => CliBackendPlugin;
  }>({ pluginId: "anthropic", artifactBasename: "api.js" });
  const runId = "claude-provider-retry";
  const sessionKey = `agent:main:${runId}`;
  const context = buildPreparedCliRunContext({
    runId,
    sessionId: runId,
    sessionKey,
    agentId: "main",
    model: "fixture-model",
    config: { plugins: { enabled: false } },
    backend: { command: process.execPath, sessionMode: "none" },
  });
  context.backendResolved.bundleMcp = false;
  context.backendResolved.parseJsonlRetryEvent = buildAnthropicCliBackend().parseJsonlRetryEvent;
  const retry = { type: "system", subtype: "api_retry", session_id: "session" };
  context.executionTarget = {
    kind: "plugin",
    async *execute() {
      yield {
        ...retry,
        attempt: 3,
        max_retries: 10,
        retry_delay_ms: 2_326,
        error_status: 500,
        error: "server_error",
      };
      yield {
        ...retry,
        attempt: 12,
        max_retries: 15,
        retry_delay_ms: 30_000,
        error_status: 429,
        error: "rate_limit",
      };
      yield { type: "result", subtype: "success", result: "recovered", session_id: "session" };
    },
  };
  const statuses: AgentEventPayload[] = [];
  const dispose = onAgentEvent((event) => {
    if (event.runId === runId && event.stream === "run_status") {
      statuses.push(event);
    }
  });

  try {
    await expect(execute(context)).resolves.toMatchObject({ text: "recovered" });
  } finally {
    dispose();
  }

  expect(statuses.map((event) => event.data)).toMatchObject([
    {
      message: "Provider temporarily unavailable. Retrying in 3s (3/10).",
      attempt: 3,
      maxAttempts: 10,
      retryAt: NOW + 2_326,
    },
    {
      message: "Waiting for rate limit. Retrying in 30s (12/15).",
      attempt: 12,
      maxAttempts: 15,
      retryAt: NOW + 30_000,
    },
  ]);
  expect(
    statuses.map((event) => projectChatStatusEvent(event, { runId, sessionKey })?.retry),
  ).toEqual([
    { attempt: 3, maxAttempts: 10, reason: "server_error", retryAt: NOW + 2_326 },
    undefined,
  ]);
});
