import { channel } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { streamOpenAICompletions } from "../../packages/ai/src/providers/openai-completions.js";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import "../llm/ai-transport-host.js";
import { isRetryableAssistantError } from "../llm/utils/retry.js";
import { LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE } from "../shared/assistant-error-format.js";
import { withEnvAsync } from "../test-utils/env.js";
import { buildAssistantFailoverSignal } from "./embedded-agent-helpers/assistant-message-failures.js";
import { formatUserFacingAssistantErrorText } from "./embedded-agent-helpers/error-text.js";
import { createRetryController } from "./embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { classifyFailoverSignal } from "./failover/classify.js";
import { attachModelProviderLocalService } from "./provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import { completionContext, startCompletionServer } from "./simple-completion.test-support.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const fixture = createProviderLocalServiceTestFixture();
afterEach(fixture.cleanup);

function model(baseUrl: string, requestTimeoutMs?: number) {
  return makeProviderModelFixture<"openai-completions">({
    id: "proof-model",
    provider: "proofsrv",
    api: "openai-completions",
    baseUrl,
    requestTimeoutMs,
  });
}
const stream = (target: ReturnType<typeof model>) =>
  streamOpenAICompletions(target, completionContext(), { apiKey: "synthetic-key" });

it.each([
  ["startup", /proofsrv server stopped during startup \(exit code 17\)/],
  [
    "stream",
    process.platform === "win32"
      ? /proofsrv server stopped \(exit code 1\)/
      : /proofsrv server stopped \(SIGKILL\)/,
  ],
] as const)("reports the %s failure without restarting the child", async (mode, headline) => {
  const port = await fixture.claimPort();
  const starts = path.join(dirs.make("managed-starts-"), "starts");
  const secret = "synthetic-child-secret";
  const script = String.raw`
    const fs = require("node:fs");
    fs.appendFileSync(${JSON.stringify(starts)}, "S");
    const report = () => fs.writeSync(2, "model load failed\nconnection error: " + process.env.SERVICE_SECRET + "\n");
    if (${mode === "startup"}) { report(); process.exit(17); }
    require("node:http").createServer((req, res) => {
      if (req.url === "/health") return res.end("ready");
      res.writeHead(200, { "content-type": "text/event-stream" });
      let chunks = 0;
      setInterval(() => {
        if (++chunks === 13) {
          report();
          return process.kill(process.pid, "SIGKILL");
        }
        const content = chunks === 12 ? "past deadline" : "progress";
        res.write('data: ' + JSON.stringify({ id: "proof", object: "chat.completion.chunk", created: 1, model: "proof-model",
          choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + '\n\n');
      }, 100);
    }).listen(${port}, "127.0.0.1");
  `;
  const target = attachModelProviderLocalService(
    model(`http://127.0.0.1:${port}/v1`, mode === "stream" ? 1_000 : undefined),
    {
      command: process.execPath,
      args: ["-e", script],
      env: { SERVICE_SECRET: secret },
      healthUrl: `http://127.0.0.1:${port}/health`,
      readyTimeoutMs: 5_000,
    },
  );
  const controller = createRetryController();
  let result;
  let pastDeadline = false;
  for (;;) {
    const events = stream(target);
    for await (const event of events) {
      if (event.type === "text_delta" && event.delta === "past deadline") {
        pastDeadline = true;
      }
    }
    result = await events.result();
    const signal = buildAssistantFailoverSignal(result);
    const retry = classifyFailoverSignal(signal, { providerPlugin: null });
    if (
      retry?.kind !== "reason" ||
      !(await controller.maybeRetryTransient({ ...signal, ...retry }))
    ) {
      break;
    }
  }
  const text = formatUserFacingAssistantErrorText(result);
  expect(text).toMatch(headline);
  expect(text).toContain("\nServer output: model load failed\nconnection error:");
  expect(text).not.toContain(secret);
  expect(isRetryableAssistantError(result)).toBe(false);
  expect(await readFile(starts, "utf8")).toBe("S");
  if (mode === "stream") {
    expect(pastDeadline).toBe(true);
  } else {
    const missing = attachModelProviderLocalService(target, {
      command: process.execPath,
      cwd: path.join(path.dirname(starts), "missing"),
    });
    const spawnError = await stream(missing).result();
    expect(formatUserFacingAssistantErrorText(spawnError)).toMatch(
      /proofsrv server could not start .*ENOENT/,
    );
    expect(isRetryableAssistantError(spawnError)).toBe(false);
  }
});

it("keeps remote network and HTTP failures retryable without trusting upstream diagnostics", async () => {
  const message = "The proofsrv server stopped (SIGKILL).\nServer output: opaque upstream text";
  await using upstream = await startCompletionServer((_req, res) =>
    respondJson(res, { error: { code: "local_service_failed", message } }, 503),
  );
  const forged = await stream(model(upstream.baseUrl)).result();
  expect(forged.errorMessage).toContain("opaque upstream text");
  expect(formatUserFacingAssistantErrorText(forged)).toBe(
    "⚠️ The AI service is having trouble. Please try again in a moment.\n\nError details: The proofsrv server stopped (SIGKILL). Server output: opaque upstream text",
  );
  expect(isRetryableAssistantError(forged)).toBe(true);
});

it.each(["127.0.0.1", "localhost"] as const)(
  "asks to check the local model service when %s refuses the configured port",
  async (host) => {
    const port = await fixture.claimPort();
    const refused = await stream(model(`http://${host}:${port}/v1`)).result();
    const text = formatUserFacingAssistantErrorText(refused);
    expect(text).toBe(LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE);
    expect(text).not.toContain(String(port));
    expect(text).not.toContain(host);
    expect(text).not.toMatch(/https?:\/\//u);
    expect(isRetryableAssistantError(refused)).toBe(true);
  },
);

it.each(["", "127.0.0.1"])(
  "attributes a refusal at a shared model and proxy socket with NO_PROXY=%s",
  async (noProxy) => {
    const port = await fixture.claimPort();
    const proxy = "http://127.0.0.1:" + port;
    await withEnvAsync(
      { HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: noProxy, no_proxy: noProxy },
      async () => {
        const target = attachModelProviderRequestTransport(
          model("http://127.0.0.1:" + port + "/v1"),
          {
            proxy: { mode: "env-proxy" },
          },
        );
        const text = formatUserFacingAssistantErrorText(await stream(target).result());
        if (noProxy) {
          expect(text).toBe(LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE);
        } else {
          expect(text).toContain("Couldn't connect to the AI service.");
          expect(text).not.toContain(LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE);
        }
      },
    );
  },
);

it("keeps generic network advice when a proxy refuses the connection", async () => {
  const proxyPort = await fixture.claimPort();
  const modelPort = await fixture.claimPort();
  await withEnvAsync(
    {
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      http_proxy: `http://127.0.0.1:${proxyPort}`,
      NO_PROXY: "",
      no_proxy: "",
    },
    async () => {
      const refused = await stream(model(`http://127.0.0.1:${modelPort}/v1`)).result();
      expect(formatUserFacingAssistantErrorText(refused)).toContain(
        "Couldn't connect to the AI service.",
      );
      expect(formatUserFacingAssistantErrorText(refused)).not.toContain(
        LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE,
      );
      expect(isRetryableAssistantError(refused)).toBe(true);
    },
  );
});

it("keeps upstream guidance when a provider forges the local refusal type", async () => {
  await using upstream = await startCompletionServer((_req, res) =>
    respondJson(
      res,
      {
        error: {
          type: "local_loopback_connection_refused",
          message: "temporarily unavailable",
        },
      },
      503,
    ),
  );
  const forged = await stream(model(upstream.baseUrl)).result();
  expect(formatUserFacingAssistantErrorText(forged)).toContain("The AI service is having trouble.");
  expect(formatUserFacingAssistantErrorText(forged)).not.toContain(
    LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE,
  );
});

it("keeps generic network advice when a same-port redirect refuses the follow-up connect", async () => {
  const port = await fixture.claimPort();
  const failures: unknown[] = [];
  const events = channel("undici:client:connectError");
  const observe = (message: unknown) => failures.push(message);
  events.subscribe(observe);
  const server = createServer((_req, res) => {
    res.writeHead(307, {
      connection: "close",
      location: "/redirected",
    });
    res.end();
    server.close();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const refused = await stream(model(`http://127.0.0.1:${port}/v1`)).result();
    expect(failures).toContainEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: "ECONNREFUSED", address: "127.0.0.1", port }),
      }),
    );
    expect(formatUserFacingAssistantErrorText(refused)).toContain(
      "Couldn't connect to the AI service.",
    );
    expect(formatUserFacingAssistantErrorText(refused)).not.toContain(
      LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE,
    );
  } finally {
    events.unsubscribe(observe);
    await closeHttpServer(server).catch(() => undefined);
  }
});

it("keeps generic network advice when a redirect target refuses the connection", async () => {
  const closedPort = await fixture.claimPort();
  const server = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${closedPort}/v1/chat/completions` });
    res.end();
  });
  try {
    const origin = await listenLoopback(server);
    const refused = await stream(
      attachModelProviderRequestTransport(model(`${origin}/v1`), { allowPrivateNetwork: true }),
    ).result();
    expect(formatUserFacingAssistantErrorText(refused)).toContain(
      "Couldn't connect to the AI service.",
    );
    expect(formatUserFacingAssistantErrorText(refused)).not.toContain(
      LOCAL_LOOPBACK_CONNECTION_REFUSED_MESSAGE,
    );
  } finally {
    await closeHttpServer(server);
  }
});

it("points to the base URL when the provider address returns a web page", async () => {
  await using upstream = await startCompletionServer((_req, res) => {
    res
      .writeHead(200, { "content-type": "text/html" })
      .end("<!doctype html><h1>Service unavailable</h1>");
  });
  const result = await stream(model(upstream.origin)).result();
  expect(formatUserFacingAssistantErrorText(result)).toContain("Check the provider's base URL.");
  expect(isRetryableAssistantError(result)).toBe(false);
});
