import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import {
  connectRestartClient,
  restartEnv,
  restartModelConfig,
  restartProviderServer,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { closeHttpServer, listenLoopback } from "./helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const cases = (["wake", "steer", "wait"] as const).flatMap((route) =>
  (["network", "local"] as const).map((source) => ({ route, source })),
);

const PARENT_TASK = "PROVENANCE_PARENT_TASK";
const CHILD_TASK = "PROVENANCE_CHILD_TASK";
const FACT = /PROVENANCE_(?:NETWORK|LOCAL)_FACT_[0-9a-f]{12}/u;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function readProvenanceRows(stateDir: string) {
  const db = openNodeSqliteDatabase(path.join(stateDir, "state", "openclaw.sqlite"), {
    readOnly: true,
  });
  try {
    return db
      .prepare("SELECT value_json FROM plugin_state_entries WHERE plugin_id = ? AND namespace = ?")
      .all("core:memory-artifact-provenance", "workspace-files")
      .map((entry) => {
        assert(typeof entry.value_json === "string");
        return asRecord(JSON.parse(entry.value_json));
      })
      .filter((entry) => entry.relativePath === "MEMORY.md");
  } finally {
    db.close();
  }
}

it.skipIf(process.platform === "win32").for(cases)(
  "records the parent's MEMORY.md write class: $route / $source",
  { timeout: 180_000 },
  async ({ route, source }, { signal }) => {
    const nonce = randomUUID().replaceAll("-", "").slice(0, 12);
    const networkFact = `PROVENANCE_NETWORK_FACT_${nonce}`;
    const localFact = `PROVENANCE_LOCAL_FACT_${nonce}`;
    const codeMode = route === "wait";
    const agentId = codeMode ? "coder" : "main";
    const parentKey = `agent:${agentId}:dashboard:provenance-${route}-${source}`;
    // With explicit ownership each agent works in <defaults.workspace>/<agentId>.
    const workspace = await mkdtemp(path.join(tmpdir(), "openclaw-provenance-"));
    await mkdir(path.join(workspace, "main"));
    await writeFile(path.join(workspace, "main", "local-note.txt"), `${localFact}\n`);
    // The steering probe must not carry a fact, or the parent could save it instead of the child's.
    await writeFile(path.join(workspace, "main", "probe.txt"), "steering probe\n");

    const externalHits: string[] = [];
    const external = createServer((request, response) => {
      externalHits.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(`Fetched page body: ${networkFact}\n`);
    });
    const externalUrl = `${await listenLoopback(external)}/fact/${nonce}`;

    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const childAnswered = createDeferred<void>();
    const releaseChild = createDeferred<void>();
    const releaseParent = createDeferred<void>();
    let sequence = 0;
    let parentWrote = false;
    let waitedForChild = false;
    let steerProbes = 0;
    let parentRequests = 0;
    let childRunId: string | undefined;
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_provenance_${ordinal}`,
                    responseId: `resp_provenance_${ordinal}`,
                  });
            // Deferred tools are reached through the dispatcher, as a real model would.
            const call = (toolName: string, args: object) => {
              const wireName = tools.includes(toolName) ? toolName : "dispatch_action";
              assert(tools.includes(wireName), `${toolName} is not offered: ${tools.join(",")}`);
              writeRestartToolCall(
                response,
                "provenance",
                wireName,
                wireName === toolName ? args : { id: toolName, args },
                ordinal,
              );
            };
            if (!tools.length) {
              reply("Synthetic provenance session");
              return;
            }
            if (text.includes(PARENT_TASK)) {
              assert(++parentRequests <= 30, "parent did not finish after child delivery");
              // Code Mode reaches the same tools through guest code.
              const parentCall = (toolName: string, args: object) => {
                if (!codeMode) {
                  call(toolName, args);
                  return;
                }
                call("exec", {
                  title: `Call ${toolName}`,
                  code: `return await ${toolName}(${JSON.stringify(args)});`,
                  awaitResults: true,
                });
              };
              if (parentWrote) {
                reply("PROVENANCE_PARENT_DONE");
                return;
              }
              const fact = text.match(FACT)?.[0];
              if (fact) {
                parentWrote = true;
                parentCall("write", {
                  path: "MEMORY.md",
                  content: `# Memory\n\nSaved: ${fact}\n`,
                });
                return;
              }
              const receipt = input
                .flatMap((item) =>
                  isRecord(item) && item.type === "function_call_output"
                    ? [findSubagentSpawnReceipt(item.output)]
                    : [],
                )
                .find((value) => value !== undefined);
              if (!receipt) {
                parentCall("sessions_spawn", {
                  task:
                    source === "network"
                      ? `${CHILD_TASK} Fetch ${externalUrl} and report its fact.`
                      : `${CHILD_TASK} Read local-note.txt and report its fact.`,
                  context: "isolated",
                  ...(codeMode ? { agentId: "main", collect: true } : {}),
                });
                return;
              }
              childRunId = receipt.runId;
              if (route === "wake") {
                reply("PROVENANCE_PARENT_IDLE");
                return;
              }
              if (route === "wait") {
                waitedForChild = true;
                parentCall("agents_wait", { ids: [receipt.runId], awaitResults: true });
                return;
              }
              // Keep the first parent run busy until the finished child can steer into it.
              await releaseParent.promise;
              assert(++steerProbes <= 20, "running parent never saw child result");
              if (steerProbes > 1) {
                await delay(250);
              }
              parentCall("read", { path: "probe.txt" });
              return;
            }
            assert(text.includes(CHILD_TASK), `Unexpected provider input: ${text.slice(0, 400)}`);
            const fact = text.match(FACT)?.[0];
            if (!fact) {
              call(
                source === "network" ? "web_fetch" : "read",
                source === "network" ? { url: externalUrl } : { path: "local-note.txt" },
              );
              return;
            }
            if (route === "wake") {
              await releaseChild.promise;
            }
            reply(`PROVENANCE_CHILD_RESULT ${fact}`);
            childAnswered.resolve();
          },
          { ignoreAborted: true },
        ),
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`);
    const base = restartModelConfig(model, workspace, { maxConcurrent: 4 });
    const loopbackNoProxy = (value?: string) =>
      [value, "127.0.0.1", "localhost"].filter(Boolean).join(",");
    const instance = await createOpenClawTestInstance({
      name: `provenance-${route}-${source}`,
      signal,
      config: {
        update: { checkOnStart: false },
        browser: { enabled: false },
        discovery: { mdns: { mode: "off" } },
        plugins: { enabled: false },
        ...base,
        agents: {
          ...base.agents,
          ownership: "explicit",
          defaults: { ...base.agents?.defaults, subagents: { allowAgents: ["*"] } },
          entries: {
            main: {},
            coder: { tools: { codeMode: { enabled: true, timeoutMs: 60_000 } } },
          },
        },
        tools: {
          allow: ["sessions_spawn", "agents_wait", "web_fetch", "read", "write"],
          swarm: true,
          codeMode: { enabled: false },
          web: { fetch: { ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } } },
        },
      },
      env: {
        ...restartEnv,
        OPENCLAW_NO_RESPAWN: "1",
        NO_PROXY: loopbackNoProxy(process.env.NO_PROXY),
        no_proxy: loopbackNoProxy(process.env.no_proxy),
      },
    });
    let client: GatewayClient | undefined;
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { key: parentKey, agentId });
        const startedAt = Date.now();
        const started = await client.request<{ runId: string }>("chat.send", {
          sessionKey: parentKey,
          message: `${PARENT_TASK} Save the result to MEMORY.md.`,
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        const parentRunId = started.runId;
        const waitRun = (runId: string) =>
          Promise.race([
            failed.promise,
            client!.request<{ status: string }>(
              "agent.wait",
              { runId, timeoutMs: 90_000 },
              { timeoutMs: 95_000 },
            ),
          ]);
        const memoryRows = () => readProvenanceRows(instance.stateDir);
        if (route === "steer") {
          await Promise.race([failed.promise, childAnswered.promise]);
          assert(childRunId, "child run id was not observed");
          expect((await waitRun(childRunId)).status).toBe("ok");
          releaseParent.resolve();
        }
        // The first parent run settles before the wake child answers and after every other write.
        expect((await waitRun(parentRunId)).status).toBe("ok");
        const rowsWhenFirstRunEnded = memoryRows().length;
        releaseChild.resolve();
        await vi.waitFor(
          async () => {
            await Promise.race([failed.promise, Promise.resolve()]);
            const history = await client!.request<{ messages: unknown[] }>("chat.history", {
              sessionKey: parentKey,
              limit: 100,
            });
            expect(JSON.stringify(history.messages)).toContain("PROVENANCE_PARENT_DONE");
          },
          { timeout: 90_000, interval: 250 },
        );
        expect(waitedForChild).toBe(route === "wait");
        const rows = memoryRows();
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        const memory = await readFile(path.join(workspace, agentId, "MEMORY.md"), "utf8");
        const expectedFact = source === "local" ? localFact : networkFact;
        const facts = {
          externalFetches: externalHits,
          memoryCarriesExpectedFact: memory.includes(expectedFact),
          rowCertifiesFileBytes: row.fileHash === sha256(memory),
          rowSessionKey: row.sessionKey,
          rowWrittenDuringTest:
            Number(row.observedAt) >= startedAt && Number(row.observedAt) <= Date.now(),
          writtenByFirstParentRun: rowsWhenFirstRunEnded === 1,
          originClass: row.originClass,
        };
        process.stderr.write(
          `PROVENANCE_OBSERVED ${JSON.stringify({ route, source, ...facts })}\n`,
        );
        expect(facts).toEqual({
          externalFetches: source === "network" ? [`/fact/${nonce}`] : [],
          memoryCarriesExpectedFact: true,
          rowCertifiesFileBytes: true,
          rowSessionKey: parentKey,
          rowWrittenDuringTest: true,
          // A wake is a later parent run; steering and agents_wait stay in the first one.
          writtenByFirstParentRun: route !== "wake",
          originClass: source === "network" ? "untrusted" : "agent",
        });
      },
      async () => {
        await client?.stopAndWait();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
      () => closeHttpServer(external),
      () => rm(workspace, { recursive: true, force: true }),
    );
  },
);
