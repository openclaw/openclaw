import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { loadBundledPluginFacade } from "../src/test-utils/bundled-plugin-public-surface.js";
import { buildFakeProvider, writeReply } from "./helpers/fake-model-transports.js";
import { connectProofClient, respondJson } from "./helpers/gateway-integration-fixtures.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const { ongoingPrompt, scribeSetup } = await loadBundledPluginFacade<
  typeof import("../extensions/knowledge/test-api.js")
>({ pluginId: "knowledge", artifactBasename: "test-api.ts" });

it(
  "recovers a timed short refusal without retrying long or untimed learning limits",
  { timeout: 240_000 },
  async ({ signal }) => {
    const cases = [
      { message: "429 Too Many Requests. Retry after 0.001s.", retryAfter: "0.001", enabled: true },
      { message: "429 usage limit reached. Retry after 30s.", retryAfter: "30", enabled: false },
      { message: "429 Too Many Requests.", retryAfter: undefined, enabled: false },
    ];
    let scenario = cases[0]!;
    let requests = 0;
    let replies = 0;
    const steps = [
      { tool: "knowledge_status", args: {} },
      {
        tool: "sessions_list",
        args: { agentId: "main", archived: false, excludeSubagents: true, limit: 200 },
      },
      { tool: "knowledge_plan_conversations", args: { sources: [] } },
    ];
    const provider = createTrackedProvider(
      (raw, response, request) => {
        if (request.method !== "POST") {
          respondJson(response, { data: [] });
          return;
        }
        requests++;
        if (requests === 1) {
          response.writeHead(429, {
            "content-type": "application/json",
            ...(scenario.retryAfter === undefined ? {} : { "retry-after": scenario.retryAfter }),
          });
          response.end(
            JSON.stringify({ error: { code: "rate_limit_exceeded", message: scenario.message } }),
          );
          return;
        }
        expect(scenario.enabled, "only the timed short refusal may be retried").toBe(true);
        const body: unknown = JSON.parse(raw);
        if (!isRecord(body) || !Array.isArray(body.messages)) {
          throw new Error("Expected a model request with its conversation");
        }
        const step = body.messages
          .filter(isRecord)
          .filter((message) => message.role === "tool").length;
        writeReply(
          "openai-completions",
          response,
          steps[step] ?? { text: "Scribe status: on" },
          ++replies,
        );
      },
      { signal },
    );
    let gateway: OpenClawTestInstance | undefined;
    let client: Awaited<ReturnType<typeof connectProofClient>> | undefined;
    await runQaGatewayFixture(
      async () => {
        const model = buildFakeProvider(
          "openai-completions",
          new URL(await provider.listen()).origin,
        );
        gateway = await createOpenClawTestInstance({
          name: "knowledge-cron-retry",
          signal,
          config: {
            agents: {
              defaults: {
                workspace: "~/workspace",
                skipBootstrap: true,
                model: { primary: model.modelRef },
                heartbeat: { every: "0m" },
              },
            },
            models: { mode: "replace", providers: { [model.providerId]: model.config } },
            plugins: {
              allow: ["knowledge"],
              slots: { memory: "knowledge" },
              entries: {
                knowledge: {
                  enabled: true,
                  config: { maintenance: { enabled: false }, recallGate: { mode: "off" } },
                },
              },
            },
            tools: { profile: "full", codeMode: { enabled: false } },
            cron: { enabled: true },
          },
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_SKIP_CRON: "0",
            OPENCLAW_AGENT_RUNTIME: undefined,
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        });
        await gateway.startGateway();
        client = await connectProofClient(gateway, { signal });
        const tomorrow = new Date(Date.now() + 86_400_000);
        const schedule = [
          tomorrow.getUTCMinutes(),
          tomorrow.getUTCHours(),
          tomorrow.getUTCDate(),
          tomorrow.getUTCMonth() + 1,
          "*",
        ].join(" ");
        const message = ongoingPrompt(
          scribeSetup(
            "conversations",
            "ongoing",
            { scope: "active", since: "all", schedule },
            "UTC",
          ),
        );
        for (scenario of cases) {
          requests = 0;
          const target = await client.request<{ key: string }>("sessions.create", {
            agentId: "main",
            displayName: "Knowledge retry control",
            surface: "plugin-dock",
          });
          const { job } = await client.request<{ job: { id: string } }>("cron.add", {
            agentId: "main",
            name: "Knowledge retry control",
            enabled: true,
            schedule: { kind: "cron", expr: schedule, tz: "UTC" },
            sessionTarget: "current",
            sessionKey: target.key,
            wakeMode: "now",
            declarationKey: "knowledge:scribe:conversations",
            payload: { kind: "agentTurn", message, model: model.modelRef, timeoutSeconds: 90 },
            delivery: { mode: "none" },
          });
          const result = await client.request<{ run: { status: string } }>(
            "cron.run",
            { id: job.id, mode: "force", waitTimeoutMs: 90_000 },
            { timeoutMs: 95_000 },
          );
          const list = await client.request<{ jobs: { id: string; enabled: boolean }[] }>(
            "cron.list",
            { includeDisabled: true },
          );
          expect(requests).toBe(scenario.enabled ? steps.length + 2 : 1);
          expect(result.run.status).toBe(scenario.enabled ? "ok" : "error");
          expect(list.jobs.find((entry) => entry.id === job.id)?.enabled).toBe(scenario.enabled);
          await client.request("cron.update", { id: job.id, patch: { enabled: false } });
        }
      },
      () => client?.stopAndWait(),
      () => gateway?.cleanup(),
      () => provider.close(),
    );
  },
);
