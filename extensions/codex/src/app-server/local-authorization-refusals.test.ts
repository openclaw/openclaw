import { AgentHarnessModelRequestPolicyError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import {
  CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE,
  CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
} from "./inference-dispatch.js";
import {
  hasCodexLocalAuthorizationRefusal,
  recordCodexLocalAuthorizationRefusal,
} from "./local-authorization-refusals.js";
import { buildCodexPromptErrorRuntime, resolveCodexPromptError } from "./usage-limit-error.js";

const http403 = { httpConnectionFailed: { httpStatusCode: 403 } };

describe("local Codex authorization refusal tracking", () => {
  it("scopes recorded WebSocket and HTTP refusals by client, thread, turn, and TTL", () => {
    const clientA = {} as CodexAppServerClient;
    const clientB = {} as CodexAppServerClient;
    recordCodexLocalAuthorizationRefusal(
      clientA,
      {
        reason: "owner",
        message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
        transport: "websocket",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      1_000,
    );

    expect(
      hasCodexLocalAuthorizationRefusal(
        clientA,
        {
          message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        1_500,
      ),
    ).toBe(true);
    // Different turn, thread, message, client, or expired TTL must not match.
    expect(
      hasCodexLocalAuthorizationRefusal(
        clientA,
        {
          message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
          threadId: "thread-1",
          turnId: "turn-2",
        },
        1_500,
      ),
    ).toBe(false);
    expect(
      hasCodexLocalAuthorizationRefusal(
        clientA,
        {
          message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
          threadId: "thread-2",
          turnId: "turn-1",
        },
        1_500,
      ),
    ).toBe(false);
    expect(
      hasCodexLocalAuthorizationRefusal(
        clientA,
        {
          message: CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        1_500,
      ),
    ).toBe(false);
    expect(
      hasCodexLocalAuthorizationRefusal(
        clientB,
        {
          message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        1_500,
      ),
    ).toBe(false);
    expect(
      hasCodexLocalAuthorizationRefusal(
        clientA,
        {
          message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        62_000,
      ),
    ).toBe(false);
  });

  it.each([{}, { threadId: "thread-1" }])(
    "does not reuse partial identity %j for another 403",
    (identity) => {
      const client = { getServerVersion: () => undefined } as unknown as CodexAppServerClient;
      const message = CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE;
      recordCodexLocalAuthorizationRefusal(client, {
        reason: "owner",
        transport: "http",
        message,
        ...identity,
      });
      expect(
        hasCodexLocalAuthorizationRefusal(client, {
          message,
          threadId: "thread-1",
          turnId: "different",
        }),
      ).toBe(false);
    },
  );

  it.each([
    { reason: "owner" as const, message: CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE },
    { reason: "model" as const, message: CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE },
  ])("keeps the verified recovery action: $message", ({ reason, message }) => {
    const client = { getServerVersion: () => undefined } as unknown as CodexAppServerClient;
    recordCodexLocalAuthorizationRefusal(client, {
      reason,
      message,
      transport: "websocket",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    const error = resolveCodexPromptError(
      { message: `unexpected status 403 Forbidden: ${message}`, codexErrorInfo: http403 },
      buildCodexPromptErrorRuntime(client, {
        model: "gpt-5.5",
        threadId: "thread-1",
        turnId: "turn-1",
      }),
    );
    expect(error).toMatchObject({ code: "model_request_policy_denied", message });
  });

  it.each([
    {
      name: "url-free websocket owner refusal backed by host record",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}`,
      recorded: true,
      denied: true,
    },
    {
      name: "url-free websocket model refusal backed by host record",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE}`,
      recorded: true,
      denied: true,
    },
    {
      name: "url-free websocket refusal with request id backed by host record",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}, request id: req-local-1`,
      recorded: true,
      denied: true,
    },
    {
      name: "url-free refusal without host record stays generic 403",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}`,
      recorded: false,
      denied: false,
    },
    {
      name: "proxied upstream 403 with loopback url but no host record stays generic 403",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}, url: http://127.0.0.1:43210/secret/responses`,
      recorded: false,
      denied: false,
    },
    {
      name: "upstream non-loopback url is rejected even if a host refusal was recorded",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}, url: https://chatgpt.com/backend-api/codex/responses`,
      recorded: true,
      denied: false,
    },
    {
      name: "upstream cf-ray metadata is rejected even if a host refusal was recorded",
      message: `unexpected status 403 Forbidden: ${CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE}, cf-ray: 8abc123-IAD`,
      recorded: true,
      denied: false,
    },
  ])("resolves host-verified refusals: $name", ({ message, recorded, denied }) => {
    const client = { getServerVersion: () => undefined } as unknown as CodexAppServerClient;
    if (recorded) {
      const isModel = message.includes(CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE);
      recordCodexLocalAuthorizationRefusal(client, {
        reason: isModel ? "model" : "owner",
        message: isModel
          ? CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE
          : CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
        transport: "websocket",
        threadId: "thread-1",
        turnId: "turn-1",
      });
    }
    const error = resolveCodexPromptError(
      { message, codexErrorInfo: http403 },
      buildCodexPromptErrorRuntime(client, {
        model: "gpt-5.5",
        threadId: "thread-1",
        turnId: "turn-1",
      }),
    );
    expect(error instanceof AgentHarnessModelRequestPolicyError).toBe(denied);
  });
});
