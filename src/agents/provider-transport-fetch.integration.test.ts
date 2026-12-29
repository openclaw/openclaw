import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import { withModelTransportContext } from "../llm/model-transport-context.js";
import { admitProviderRateLimitStream } from "../llm/provider-rate-limit-stream.js";
import {
  createProviderRateLimitRequest,
  withTargetedRateLimitProbe,
} from "../llm/provider-rate-limit.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { setLoggerOverride } from "../logging/logger.js";
import { redactSensitiveText } from "../logging/redact.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { expectCollected } from "../test-utils/retention.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

it.each([
  { expected: "name=SsrFBlockedError", allowLoopback: false, closedPort: false },
  { expected: "causeCode=blocked_port", allowLoopback: true, closedPort: false },
  { expected: "causeCode=ECONNREFUSED", allowLoopback: true, closedPort: true },
])("records the redirect target for $expected", async ({ expected, allowLoopback, closedPort }) => {
  let destination = "http://127.0.0.1:9";
  const server = createServer((_request, response) => {
    response.writeHead(303, { location: `${destination}/private-path?q=private-query` }).end();
  });
  const baseUrl = await httpFixtures.listenLoopback(server);
  const capture = createDiagnosticLogRecordCapture();
  setLoggerOverride({ level: "warn", consoleLevel: "silent" });
  try {
    // Fetch blocks port 9 before opening a socket. Refusal needs a permitted port.
    if (closedPort) {
      const listener = createServer();
      destination = await httpFixtures.listenLoopback(listener);
      await httpFixtures.closeHttpServer(listener);
    }
    const model = makeProviderModelFixture({
      id: "redirect",
      provider: "loopback",
      api: "openai-responses",
      baseUrl,
    });
    const send = buildGuardedModelFetch(
      allowLoopback
        ? attachModelProviderRequestTransport(model, { allowPrivateNetwork: true })
        : model,
    );
    await expect(send(baseUrl, { method: "POST" })).rejects.toThrow();
    await capture.flush();
    const warning = capture.records.find((record) =>
      record.message.includes("[model-fetch] error"),
    )?.message;
    expect(warning).toContain(expected);
    expect(warning).toContain(`origin=${destination} `);
    expect(warning).not.toContain(baseUrl);
    expect(warning).not.toContain("private");
  } finally {
    capture.cleanup();
    setLoggerOverride(null);
    await httpFixtures.closeHttpServer(server);
  }
});

it("releases the request context while the provider deadline signal is still live", async () => {
  const server = createServer((_request, response) => response.end("ok"));
  const baseUrl = await httpFixtures.listenLoopback(server);
  const timeoutMs = 900_001;
  const send = buildGuardedModelFetch(
    makeProviderModelFixture({
      id: "deadline",
      provider: "loopback",
      api: "openai-responses",
      baseUrl,
    }),
    timeoutMs,
  );
  const contexts = new AsyncLocalStorage<object>();
  using timeout = vi.spyOn(AbortSignal, "timeout");

  async function sendInContext() {
    const context = {};
    try {
      await contexts.run(context, async () => {
        expect(await (await send(baseUrl)).text()).toBe("ok");
      });
      return new WeakRef(context);
    } finally {
      await httpFixtures.closeHttpServer(server);
    }
  }

  const reference = await sendInContext();
  const result = timeout.mock.results[timeout.mock.calls.findIndex(([ms]) => ms === timeoutMs)];
  expect(result?.value).toBeInstanceOf(AbortSignal);
  await expectCollected(reference);
  expect(result?.value).toHaveProperty("aborted", false);
});

it("holds an ordinary resend behind a peer's newly observed deadline", async () => {
  const apiKey = "fixture-resend";
  const hits: string[] = [];
  let resetAt = Infinity;
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    hits.push(path);
    const limited = path === "/peer" || (path === "/resend" && performance.now() < resetAt);
    response.writeHead(limited ? 429 : path === "/first" ? 400 : 200, { "retry-after": "1" });
    response.end(
      limited ? "Rate limit reached in organization org-fixture on tokens per min (TPM)." : "{}",
    );
  });
  const baseUrl = await httpFixtures.listenLoopback(server);
  const model = makeProviderModelFixture({
    provider: "loopback",
    api: "openai-responses",
    id: "resend",
    baseUrl,
  });
  const send = buildGuardedModelFetch(model);
  async function post(path: string, key = apiKey) {
    const response = await send(baseUrl + path, {
      method: "POST",
      headers: { authorization: "Bearer " + key },
    });
    return {
      status: response.status,
      message: await response.text(),
      delay: Number(response.headers.get("retry-after")) * 1000,
    };
  }
  try {
    await createProviderRateLimitRequest(model, { apiKey }).wait();
    const peerEvents = createAssistantMessageEventStream();
    const peer = await admitProviderRateLimitStream(model, { apiKey }, () => peerEvents);
    expect((await post("/first")).status).toBe(400);
    const limited = await post("/peer");
    expect(limited.status).toBe(429);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    resetAt = performance.now() + limited.delay;
    peerEvents.end(
      makeAgentAssistantMessage({
        content: [],
        stopReason: "error",
        errorMessage: limited.message,
        retryAfterMs: limited.delay,
      }),
    );
    await peer.result();
    const waiting = Promise.withResolvers<void>();
    const stopped = vi.fn();
    const resend = withModelTransportContext(
      {
        requestId: "resend",
        onRateLimitWait: () => {
          waiting.resolve();
          return stopped;
        },
      },
      () => post("/resend"),
    );
    expect(
      await Promise.race([waiting.promise.then(() => "waiting"), resend.then((r) => r.status)]),
    ).toBe("waiting");
    expect((await post("/other", "unrelated-key")).status).toBe(200);
    await vi.advanceTimersByTimeAsync(limited.delay - 1);
    expect(hits).toEqual(["/first", "/peer", "/other"]);
    await vi.advanceTimersByTimeAsync(1);
    expect((await resend).status).toBe(200);
    expect(hits).toEqual(["/first", "/peer", "/other", "/resend"]);
    expect(stopped).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
  } finally {
    vi.useRealTimers();
    await httpFixtures.closeHttpServer(server);
  }
});

it("spends a targeted probe admission once without waiting again at HTTP dispatch", async () => {
  const apiKey = "fixture-probe";
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.end("verified");
  });
  const baseUrl = await httpFixtures.listenLoopback(server);
  const model = makeProviderModelFixture({
    provider: "loopback",
    id: "probe",
    api: "openai-responses",
    baseUrl,
  });
  const send = buildGuardedModelFetch(model);
  try {
    const options = { apiKey, maxRetryDelayMs: 120_000 };
    createProviderRateLimitRequest(model, options).observe?.(
      makeAgentAssistantMessage({
        content: [],
        stopReason: "error",
        errorMessage: "429 Too many requests",
        retryAfterMs: 90_000,
      }),
    );
    const fetchOnce = () =>
      send(baseUrl + "/probe", { headers: { authorization: "Bearer " + apiKey } });
    const onWait = vi.fn(() => () => {});
    await withModelTransportContext(
      { requestId: "probe", maxRetryDelayMs: options.maxRetryDelayMs, onRateLimitWait: onWait },
      () =>
        withTargetedRateLimitProbe({ matchesBearer: (bearer) => bearer === apiKey }, async () => {
          await createProviderRateLimitRequest(model, options).wait();
          expect(await (await fetchOnce()).text()).toBe("verified");
          await expect(fetchOnce()).rejects.toThrow("unadmitted provider request");
        }),
    );
    expect(hits).toEqual(["/probe"]);
    expect(onWait).not.toHaveBeenCalled();
  } finally {
    await httpFixtures.closeHttpServer(server);
  }
});

describe("guarded model fetch secret sentinel integration", () => {
  afterEach(() => {
    resetSecretRedactionRegistryForTest();
  });

  it("injects URL and header credentials only at local HTTP egress and redacts the resolved value", async () => {
    let receivedAuthorization: string | undefined;
    let receivedUrl: string | undefined;
    const server = createServer((request, response) => {
      receivedAuthorization = request.headers.authorization;
      receivedUrl = request.url;
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
    const origin = await httpFixtures.listenLoopback(server);

    try {
      const baseUrl = `${origin}/v1`;
      const model = {
        id: "integration-model",
        provider: "sentinel-integration",
        api: "openai-responses",
        baseUrl,
      } as unknown as Model<"openai-responses">;
      const secret = "integration-provider-secret";
      const sentinel = mintSecretSentinel(secret, { label: "model-auth:integration" });
      const querySentinel = mintSecretSentinel("query&scope=two+#%", {
        label: "model-auth:integration-query",
      });

      const response = await buildGuardedModelFetch(model)(
        `${baseUrl}/responses?key=${querySentinel}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${sentinel}` },
          body: "{}",
        },
      );
      await response.text();

      expect(receivedAuthorization).toBe(`Bearer ${secret}`);
      expect(receivedUrl).toBe("/v1/responses?key=query%26scope%3Dtwo%2B%23%25");
      expect(redactSensitiveText(`upstream used ${secret}`, { mode: "off" })).toBe(
        "upstream used integr…cret",
      );
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
