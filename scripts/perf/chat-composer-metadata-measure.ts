import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type {
  ChatComposerMetadataResult,
  ModelsListResult,
} from "../../packages/gateway-protocol/src/index.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  createGatewayBenchEnv,
  summarizeNumbers,
} from "../lib/gateway-bench-runtime.ts";

using directory = mkdtempDisposableSync(join(tmpdir(), "chat-composer-"));
const configPath = join(directory.path, "openclaw.json");
const workspace = join(directory.path, "workspace");
mkdirSync(workspace);
const port = await getFreePort();
const origin = "http://localhost:" + port;
const token = randomUUID();
const models = Array.from({ length: 128 }, (_, i) => ({
  id: "model-" + i,
  name: "Example model " + i,
  contextWindow: 65536,
  maxTokens: 4096,
  reasoning: true,
}));
const config = {
  ...BASE_GATEWAY_BENCH_CONFIG,
  plugins: { enabled: false },
  cron: { enabled: false },
  gateway: {
    ...BASE_GATEWAY_BENCH_CONFIG.gateway,
    auth: { mode: "token", token },
    controlUi: { enabled: false, allowedOrigins: [origin] },
  },
  agents: {
    defaults: {
      model: { primary: "example/model-0" },
      models: Object.fromEntries(models.map(({ id }) => ["example/" + id, {}])),
    },
    entries: { main: { workspace } },
  },
  models: {
    mode: "replace",
    catalogRefresh: { enabled: false },
    providers: {
      example: { baseUrl: "https://example.test/v1", api: "openai-completions", models },
    },
  },
};
writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
process.env = createGatewayBenchEnv(directory.path, configPath, {
  startupTrace: false,
  caseEnv: {
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  },
});
const { startGatewayServer } = await import("../../src/gateway/server.js");
const { GatewayClient } = await import("../../src/gateway/client.js");
const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
const ready = Promise.withResolvers<void>();
const client = new GatewayClient({
  url: "ws://localhost:" + port,
  token,
  origin,
  clientName: "openclaw-control-ui",
  mode: "webchat",
  platform: "web",
  caps: [GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY],
  scopes: ["operator.admin"],
  requestTimeoutMs: 30000,
  onHelloOk: () => ready.resolve(),
  onConnectError: ready.reject,
});
const scope = { agentId: "main", sessionKey: "agent:main:composer" };
function measure<T>(method: string, params: Record<string, unknown>) {
  const bytes: number[] = [];
  const ms: number[] = [];
  return {
    async sample(warm: boolean) {
      const start = performance.now();
      const result = await client.request<T>(method, { ...scope, ...params });
      if (warm) {
        ms.push(performance.now() - start);
        bytes.push(Buffer.byteLength(JSON.stringify(result)));
      }
      return result;
    },
    stats: () => ({ bytes: summarizeNumbers(bytes), ms: summarizeNumbers(ms) }),
  };
}
try {
  client.start();
  await ready.promise;
  await server.startupSettled;
  const full = measure<ModelsListResult>("models.list", { view: "configured", preparedOnly: true });
  const compact = measure<ChatComposerMetadataResult>("chat.metadata", { mode: "composer" });
  const load = loadavg();
  const samples = 10;
  for (let i = 0; i <= samples; i++) {
    const catalog = await full.sample(i > 0);
    const composer = await compact.sample(i > 0);
    assert.equal(catalog.models.length, models.length);
    assert.equal(composer.currentModel?.id, "model-0");
    assert.deepEqual(
      composer.currentModel,
      catalog.models.find((m) => m.provider === "example" && m.id === "model-0"),
    );
    assert.deepEqual(composer.recording, catalog.recording);
    assert(!("models" in composer || "accountSelection" in composer || "commands" in composer));
    assert(
      Buffer.byteLength(JSON.stringify(composer)) < Buffer.byteLength(JSON.stringify(catalog)),
    );
  }
  console.log(JSON.stringify({ samples, load, full: full.stats(), compact: compact.stats() }));
} finally {
  client.stop();
  await server.close({ reason: "comparison complete" });
}
