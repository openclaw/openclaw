import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "acorn";
import { APIError } from "openai";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAiTransportHost, runWithAiTransportHost } from "../../packages/ai/src/host.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "../../packages/ai/src/transports/openai-responses-client.js";
import { projectProviderError } from "../../packages/ai/src/utils/provider-error.js";
import {
  captureApiRejection,
  linkProviderFailure,
} from "../../packages/ai/src/utils/provider-failure.js";
import { verifyBuiltGatewayHead } from "../../test/helpers/gateway-built-fixture.js";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import { withModelTransportContext } from "../llm/model-transport-context.js";
import { admitProviderRateLimitStream } from "../llm/provider-rate-limit-stream.js";
import {
  createProviderRateLimitRequest,
  withTargetedRateLimitProbe,
} from "../llm/provider-rate-limit.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { redactSensitiveText } from "../logging/redact.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { spawnNodeEvalSync } from "../test-utils/node-process.js";
import { expectCollected } from "../test-utils/retention.js";
import { snapshotAssistantMessage } from "./embedded-agent-subscribe.assistant-snapshot.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

function providerFailureUsesSelectedCredential(failure: unknown) {
  const receipt = Symbol.for("openclaw.ai.selectedProviderRequestCredential");
  return typeof failure === "object" && failure !== null && Reflect.get(failure, receipt) === true;
}

it.runIf(process.env.OPENCLAW_E2E_USE_PREBUILT_DIST === "1")(
  "shares provider failure evidence between the packaged transport and Gateway",
  async ({ signal }) => {
    const repoRoot = process.cwd();
    await verifyBuiltGatewayHead(repoRoot, signal);
    const dist = join(repoRoot, "dist");
    const chunks = await fs.readdir(dist);
    const candidates = [];
    for (const chunk of chunks) {
      if (chunk.startsWith("embedded-agent-") && chunk.endsWith(".mjs")) {
        const entry = join(dist, chunk);
        const source = await fs.readFile(entry, "utf8");
        if (source.includes("prompt profile failure mark failed:")) {
          candidates.push({ entry, source });
        }
      }
    }
    expect(candidates).toHaveLength(1);
    const [candidate] = candidates;
    assert(candidate);
    const { entry: promptPath, source: promptSource } = candidate;
    const promptProgram = parse(promptSource, { ecmaVersion: "latest", sourceType: "module" });
    const bindings = ["projectProviderError", "captureApiRejection"].map((local) => {
      for (const statement of promptProgram.body) {
        if (statement.type !== "ImportDeclaration" || typeof statement.source.value !== "string") {
          continue;
        }
        const imported = statement.specifiers.find(
          (specifier) => specifier.type === "ImportSpecifier" && specifier.local.name === local,
        );
        if (imported?.type === "ImportSpecifier") {
          return {
            specifier: statement.source.value,
            name:
              imported.imported.type === "Identifier"
                ? imported.imported.name
                : imported.imported.value,
          };
        }
      }
      throw new Error("Missing Gateway import: " + local);
    });
    const managedBindings = await Promise.all(
      (
        [
          ["ai-transport-host-", "configureAiTransportBaseHost"],
          ["provider-request-config-", "attachModelProviderRequestTransport"],
          ["sentinel-", "mintSecretSentinel"],
        ] as const
      ).map(async ([prefix, name]) => {
        const chunk = chunks.find((file) => file.startsWith(prefix) && file.endsWith(".mjs"));
        assert(chunk);
        const url = pathToFileURL(join(dist, chunk)).href;
        const source = await fs.readFile(join(dist, chunk), "utf8");
        const program = parse(source, { ecmaVersion: "latest", sourceType: "module" });
        for (const statement of program.body) {
          if (statement.type !== "ExportNamedDeclaration") {
            continue;
          }
          const binding = statement.specifiers.find(
            (entry) => entry.local.type === "Identifier" && entry.local.name === name,
          );
          if (binding) {
            const exported = binding.exported;
            return {
              url,
              name: exported.type === "Identifier" ? exported.name : exported.value,
            };
          }
        }
        throw new Error("Missing managed Gateway export: " + name);
      }),
    );
    const subprocess = spawnNodeEvalSync(
      `
        import assert from "node:assert/strict";
        import { createServer } from "node:http";
        import { createRequire } from "node:module";
        import { pathToFileURL } from "node:url";
        import { getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
        import { createOpenClawTransportStreamFnForModel } from "@openclaw/ai/transports";
        import { APIError } from "openai";
        import { rejectedModelRequestError } from "@openclaw/ai/internal/model-request-body";

        const [projectionBinding, captureBinding] = ${JSON.stringify(bindings)};
        const { resolve } = createRequire(${JSON.stringify(promptPath)});
        const readGateway = async ({ specifier, name }) =>
          (await import(pathToFileURL(resolve(specifier)).href))[name];
        const project = await readGateway(projectionBinding);
        const capture = await readGateway(captureBinding);
        const selected = Symbol.for("openclaw.ai.selectedProviderFailure");
        const receipt = Symbol.for("openclaw.ai.selectedProviderRequestCredential");

        for (const status of [400, undefined]) {
          const message = "Fixture reasoning effort rejected.";
          const body = status ? { message, param: "reasoning_effort" } : message;
          const headers = new Headers();
          Reflect.set(headers, receipt, true);
          const raw = new APIError(status, body, undefined, headers);
          const projected = project(raw);
          assert.equal(projected[selected]?.[receipt], true, "package projection");
          const result = capture(raw.message, raw, projected);
          const shape = status ? "HTTP 400" : "text-only SSE";
          assert.equal(result[receipt], true, shape + " Gateway capture");
          assert.equal(result[selected], projected[selected], shape + " selected failure");
          assert.equal(result.status, status, shape + " status");
          const unrelated = new APIError(status, body, undefined, new Headers());
          assert.equal(capture(unrelated.message, unrelated, projected)[receipt], undefined);
          const replay = rejectedModelRequestError(projected.errorMessage, result);
          assert.equal(capture(replay.message, replay, project(replay))[receipt], true, shape + " replay");
        }

        const read = async ({ url, name }) => (await import(url))[name];
        const [configureHost, allowPrivateNetwork, mintSentinel] =
          await Promise.all(${JSON.stringify(managedBindings)}.map(read));
        configureHost();
        const managed = getAiTransportHost();
        const key = "fixture-built-selected";
        const override = "fixture-built-override";
        const requests = [];
        let eventStream = false;
        const server = createServer((request, response) => {
          request.resume();
          const auth = request.headers.authorization;
          requests.push([request.method, auth === "Bearer " + key ? "A" : auth === "Bearer " + override ? "B" : "other"]);
          if (eventStream) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end('event: error\\ndata: "Fixture reasoning effort rejected."\\n\\n');
          } else {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "Fixture reasoning effort rejected.", param: "reasoning_effort" } }));
          }
        });
        await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
        const model = allowPrivateNetwork({
          id: "fixture", name: "fixture", provider: "loopback", api: "openai-responses",
          baseUrl: "http://127.0.0.1:" + server.address().port,
          reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_000, maxTokens: 4_096,
        }, { allowPrivateNetwork: true });
        const sendWithOverride = (fetch) => (input, init) => {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          headers.set("authorization", "Bearer " + override);
          return fetch(input, { ...init, headers });
        };
        const sentinel = mintSentinel(key, { label: "fixture:selected" });
        try {
          for (const { label, host, apiKey, sse, matched } of [
            { label: "managed 400", host: managed, apiKey: sentinel, matched: true },
            { label: "managed SSE", host: managed, apiKey: sentinel, sse: true, matched: true },
            { label: "custom override", host: { ...managed, buildModelFetch: () => sendWithOverride(globalThis.fetch) }, apiKey: key, matched: false },
            { label: "global fallback", host: { ...managed, buildModelFetch: () => undefined }, apiKey: key, matched: false },
            { label: "managed override", host: { ...managed, buildModelFetch: (...args) => sendWithOverride(managed.buildModelFetch(...args)) }, apiKey: key, matched: false },
          ]) {
            eventStream = sse === true;
            const output = await runWithAiTransportHost(host, async () => {
              const stream = createOpenClawTransportStreamFnForModel(model);
              return (await stream(model, {
                messages: [{ role: "user", content: "Fixture.", timestamp: 1 }],
              }, { apiKey })).result();
            });
            assert.equal(output.stopReason, "error", label);
            assert.equal(capture(output.errorMessage, output)[receipt] === true, matched, label);
          }
          assert.deepEqual(requests, [["POST", "A"], ["POST", "A"], ["POST", "B"], ["POST", "A"], ["POST", "B"]]);
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }
      `,
      { cwd: repoRoot, timeout: 20_000 },
    );
    expect(subprocess.error).toBeUndefined();
    expect(subprocess.status, subprocess.stderr).toBe(0);
  },
);

it("preserves only the managed sender's credential evidence through Responses failures", async () => {
  const cases = [
    { id: "direct", matched: true, wire: [["A", "/responses", "POST", "A", 400]] },
    { id: "override", matched: false, wire: [["A", "/responses", "POST", "B", 400]] },
    {
      id: "same-origin",
      matched: true,
      wire: [
        ["A", "/responses", "POST", "A", 307],
        ["A", "/local", "POST", "A", 400],
      ],
    },
    {
      id: "cross-origin-return",
      matched: false,
      wire: [
        ["A", "/responses", "POST", "A", 303],
        ["other", "/relay", "GET", "none", 302],
        ["A", "/returned", "GET", "none", 400],
      ],
    },
  ] as const;
  const sender = "fixture-selected-sender";
  const override = "fixture-override-sender";
  const wire: [string, string | undefined, string | undefined, string, number][] = [];
  let active: (typeof cases)[number]["id"] = "direct";
  const reply = (
    origin: string,
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    location?: string,
  ) => {
    request.resume();
    const bearer = request.headers.authorization;
    const profile =
      bearer === undefined
        ? "none"
        : bearer === `Bearer ${sender}`
          ? "A"
          : bearer === `Bearer ${override}`
            ? "B"
            : "unexpected";
    wire.push([origin, request.url, request.method, profile, status]);
    if (location) {
      response.writeHead(status, { location }).end();
      return;
    }
    response.writeHead(status, { "content-type": "application/json" }).end(
      JSON.stringify({
        error: {
          message: "Unsupported reasoning effort.",
          type: "invalid_request_error",
          param: "reasoning_effort",
        },
      }),
    );
  };
  const primary = createServer((request, response) => {
    if (request.url === "/responses" && active === "same-origin") {
      reply("A", request, response, 307, "/local");
    } else if (request.url === "/responses" && active === "cross-origin-return") {
      reply("A", request, response, 303, `${otherOrigin}/relay`);
    } else {
      reply("A", request, response, 400);
    }
  });
  const other = createServer((request, response) => {
    reply("other", request, response, 302, `${origin}/returned`);
  });
  const origin = await httpFixtures.listenLoopback(primary);
  const otherOrigin = await httpFixtures.listenLoopback(other);
  try {
    const model = attachModelProviderRequestTransport(
      makeProviderModelFixture({
        provider: "loopback",
        api: "openai-responses",
        id: "receipt",
        baseUrl: origin,
      }),
      { allowPrivateNetwork: true },
    );
    const stream = createOpenAIResponsesTransportStreamFn();
    let direct:
      | { error: APIError; projection: ReturnType<typeof projectProviderError> }
      | undefined;
    for (const scenario of cases) {
      active = scenario.id;
      const start = wire.length;
      let sdkError: APIError | undefined;
      const output = await runWithAiTransportHost(
        {
          ...getAiTransportHost(),
          buildModelFetch: (requestModel, timeoutMs, options) => {
            expect(options?.matchesSelectedBearer).toEqual(expect.any(Function));
            const fetch = buildGuardedModelFetch(requestModel, timeoutMs, options);
            return async (input, init) => {
              const response = await fetch(input, init);
              if (!response.ok) {
                sdkError = APIError.generate(
                  response.status,
                  await response.clone().json(),
                  undefined,
                  response.headers,
                );
              }
              return response;
            };
          },
        },
        async () =>
          (
            await stream(
              model,
              { messages: [{ role: "user", content: "Reply briefly.", timestamp: 1 }] },
              {
                apiKey: sender,
                ...(scenario.id === "override"
                  ? { headers: { aUtHoRiZaTiOn: `Bearer ${override}` } }
                  : {}),
              },
            )
          ).result(),
      );
      expect(wire.slice(start), scenario.id).toEqual(scenario.wire);
      assert(sdkError);
      expect(sdkError.status).toBe(400);
      expect(output.stopReason).toBe("error");
      assert(output.errorMessage);
      const { snapshot } = snapshotAssistantMessage(output);
      assert(snapshot.errorMessage);
      expect(JSON.stringify(snapshot)).toBe(JSON.stringify(output));
      const replay = linkProviderFailure(new Error(snapshot.errorMessage), snapshot);
      const projection = projectProviderError(sdkError);
      const failures = [
        captureApiRejection(sdkError.message, sdkError),
        captureApiRejection(sdkError.message, sdkError, projection),
        captureApiRejection(output.errorMessage, output),
        captureApiRejection(snapshot.errorMessage, snapshot),
        captureApiRejection(replay.message, replay, projectProviderError(replay)),
      ];
      expect(failures.map(providerFailureUsesSelectedCredential), scenario.id).toEqual(
        Array.from({ length: failures.length }, () => scenario.matched),
      );
      for (const forged of [
        new Proxy(sdkError, {}),
        Object.create(sdkError, Object.getOwnPropertyDescriptors(sdkError)),
      ]) {
        const failure = captureApiRejection(sdkError.message, forged);
        expect(providerFailureUsesSelectedCredential(failure)).toBe(false);
      }
      for (const failure of failures) {
        const json = JSON.stringify(failure);
        const decoded: unknown = JSON.parse(json);
        expect(providerFailureUsesSelectedCredential(decoded)).toBe(false);
      }
      expect
        .soft(
          providerFailureUsesSelectedCredential(
            captureApiRejection("400 Different diagnostic", snapshot),
          ),
          scenario.id,
        )
        .toBe(false);
      expect
        .soft(
          providerFailureUsesSelectedCredential(
            captureApiRejection("400 Different diagnostic", sdkError, projection),
          ),
          scenario.id,
        )
        .toBe(false);
      if (scenario.id === "direct") {
        direct = { error: sdkError, projection };
      } else if (scenario.id === "override") {
        assert(direct);
        expect(sdkError.message).toBe(direct.error.message);
        expect(projection.errorMessage).toBe(direct.projection.errorMessage);
        expect
          .soft(
            providerFailureUsesSelectedCredential(
              captureApiRejection(sdkError.message, sdkError, direct.projection),
            ),
          )
          .toBe(false);
        expect
          .soft(
            providerFailureUsesSelectedCredential(
              captureApiRejection(direct.error.message, direct.error, projection),
            ),
          )
          .toBe(false);
      }
    }
  } finally {
    await Promise.all([httpFixtures.closeHttpServer(primary), httpFixtures.closeHttpServer(other)]);
  }
});

it("keeps sender evidence on a Responses text-only SSE error", async () => {
  const sender = "fixture-selected-sender";
  const override = "fixture-override-sender";
  const wire: { method?: string; profile: string }[] = [];
  const server = createServer((request, response) => {
    request.resume();
    const bearer = request.headers.authorization;
    wire.push({
      method: request.method,
      profile:
        bearer === `Bearer ${sender}` ? "A" : bearer === `Bearer ${override}` ? "B" : "other",
    });
    response
      .writeHead(200, { "content-type": "text/event-stream" })
      .end('event: error\ndata: "Unsupported reasoning effort."\n\n');
  });
  const origin = await httpFixtures.listenLoopback(server);
  try {
    const model = attachModelProviderRequestTransport(
      makeProviderModelFixture({
        provider: "loopback",
        api: "openai-responses",
        id: "receipt",
        baseUrl: origin,
      }),
      { allowPrivateNetwork: true },
    );
    const stream = createOpenAIResponsesTransportStreamFn();
    for (const matches of [true, false]) {
      const output = await runWithAiTransportHost(
        { ...getAiTransportHost(), buildModelFetch: buildGuardedModelFetch },
        async () =>
          (
            await stream(
              model,
              { messages: [{ role: "user", content: "Reply briefly.", timestamp: 1 }] },
              {
                apiKey: sender,
                ...(matches ? {} : { headers: { authorization: `Bearer ${override}` } }),
              },
            )
          ).result(),
      );
      expect(output.stopReason).toBe("error");
      assert(output.errorMessage);
      expect(output.errorMessage).toContain("Unsupported reasoning effort.");
      expect(output.errorBody).toBeUndefined();
      const { snapshot } = snapshotAssistantMessage(output);
      assert(snapshot.errorMessage);
      const replay = linkProviderFailure(new Error(snapshot.errorMessage), snapshot);
      const failures = [
        captureApiRejection(output.errorMessage, output),
        captureApiRejection(snapshot.errorMessage, snapshot),
        captureApiRejection(replay.message, replay, projectProviderError(replay)),
      ];
      for (const failure of failures) {
        expect(failure.status).toBeUndefined();
        expect(failure.message).toBe(output.errorMessage);
        expect.soft(providerFailureUsesSelectedCredential(failure)).toBe(matches);
      }
    }
    expect(wire).toEqual([
      { method: "POST", profile: "A" },
      { method: "POST", profile: "B" },
    ]);
  } finally {
    await httpFixtures.closeHttpServer(server);
  }
});

it("leaves credential continuity inactive for Azure Responses", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: { message: "Fixture request rejected." } }, { status: 400 }),
  );
  const stream = createAzureOpenAIResponsesTransportStreamFn();
  const model = makeProviderModelFixture({
    provider: "azure-openai-responses",
    api: "azure-openai-responses",
    id: "fixture-deployment",
    baseUrl: "http://127.0.0.1:1",
  });
  const output = await runWithAiTransportHost(
    {
      ...getAiTransportHost(),
      buildModelFetch: (_model, _timeout, options) => {
        expect(options?.matchesSelectedBearer).toBeUndefined();
        return fetch;
      },
    },
    async () =>
      (
        await stream(
          model,
          { messages: [{ role: "user", content: "Reply briefly.", timestamp: 1 }] },
          { apiKey: "fixture-azure-key" },
        )
      ).result(),
  );
  expect(fetch).toHaveBeenCalledOnce();
  expect(output.stopReason).toBe("error");
  assert(output.errorMessage);
  expect(output.errorMessage).toContain("Fixture request rejected.");
  expect(
    providerFailureUsesSelectedCredential(captureApiRejection(output.errorMessage, output)),
  ).toBe(false);
});

it("settles Responses lifecycle failures without invoking credential accessors", async () => {
  const getHeaders = vi.fn(() => {
    throw new Error("fixture headers accessor");
  });
  const error = Object.defineProperty(
    Object.assign(new Error("Fixture lifecycle failed."), { status: 400 }),
    "headers",
    { get: getHeaders },
  );
  const unreadable = new Proxy(error, {
    getOwnPropertyDescriptor(target, key) {
      if (key === "headers") {
        throw new Error("fixture headers descriptor");
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error("fixture must not dispatch");
  });
  const model = makeProviderModelFixture({
    provider: "loopback",
    api: "openai-responses",
    id: "lifecycle",
    baseUrl: "http://127.0.0.1:1",
  });
  const stream = createOpenAIResponsesTransportStreamFn();
  for (const [thrown, expectedMessage] of [
    [error, "Fixture lifecycle failed."],
    [unreadable, "[Unserializable]"],
  ] as const) {
    const failed = await runWithAiTransportHost(
      { ...getAiTransportHost(), buildModelFetch: () => fetch },
      async () =>
        (
          await stream(
            model,
            { messages: [{ role: "user", content: "Reply briefly.", timestamp: 1 }] },
            {
              apiKey: "fixture-selected-sender",
              onPayload: async () => {
                throw thrown;
              },
            },
          )
        ).result(),
    );
    expect(failed.stopReason).toBe("error");
    expect(failed.errorMessage).toContain(expectedMessage);
    const failure = captureApiRejection(failed.errorMessage, failed);
    expect(providerFailureUsesSelectedCredential(failure)).toBe(false);
    if (thrown === error) {
      expect(failure.status).toBe(400);
    }
  }
  expect(getHeaders).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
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
