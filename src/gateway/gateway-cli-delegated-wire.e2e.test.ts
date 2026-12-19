import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { connectProofClient } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { writeSecretStoreEntry } from "../secrets/store/secret-store.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";

const key = "synthetic-cli-wire-key";
const secret = { source: "store", provider: "default", id: "CLI_WIRE_TEST_KEY" };

const cliScript = `const fs=require('node:fs');
function resolveEnv(value){return typeof value==='string'?value.replace(/\\$\\{([^}]+)\\}/g,(_,name)=>process.env[name]||''):value;}
function parseBody(text,contentType){if(contentType.includes('text/event-stream')){const lines=text.split('\\n').filter(l=>l.startsWith('data:'));return JSON.parse(lines.at(-1).slice(5).trim());}return JSON.parse(text);}
(async()=>{
  const argv=process.argv;
  const mcpPath=argv[argv.indexOf('--mcp-config')+1];
  const cfg=JSON.parse(fs.readFileSync(mcpPath,'utf8'));
  const server=cfg.mcpServers.openclaw;
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
  for(const [k,v] of Object.entries(server.headers||{})){const rv=resolveEnv(v); if(rv) headers[k]=rv;}
  let nextId=1;
  async function call(method,params,notify){
    const body={jsonrpc:'2.0',method,...(notify?{}:{id:nextId++}),params};
    const res=await fetch(server.url,{method:'POST',headers,body:JSON.stringify(body)});
    const text=await res.text();
    if(!res.ok){throw new Error('MCP '+method+' HTTP '+res.status+' '+text.slice(0,400));}
    if(notify||!text.trim()) return null;
    const parsed=parseBody(text,res.headers.get('content-type')||'');
    if(parsed.error) throw new Error('MCP '+method+' error '+JSON.stringify(parsed.error));
    return parsed.result;
  }
  await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'synthetic-cli',version:'1'}});
  await call('notifications/initialized',{},true);
  const listed=await call('tools/list',{});
  const names=(listed?.tools||[]).map(t=>t.name);
  const tool=(listed?.tools||[]).find(t=>t.name==='openclaw')||(listed?.tools||[]).find(t=>t.name.endsWith('openclaw'));
  if(!tool) throw new Error('openclaw tool missing; tools='+JSON.stringify(names));
  const prompt=String(argv[argv.length-1]||'');
  const requested=/^config set logging\\.level\\s+[a-z]+/.exec(prompt.split('\\n')[0].trim());
  const message=requested?requested[0].replace(/\\s+/g,' '):'config set logging.level warn';
  const result=await call('tools/call',{name:tool.name,arguments:{message}});
  const content=(result?.content||[]).map(b=>b.text||'').join('');
  console.log(JSON.stringify({ok:!result?.isError,tools:names,content,result}));
})().catch(e=>{console.error(String(e&&e.stack||e));process.exitCode=1;});`;

function text(response: import("node:http").ServerResponse, value: string) {
  const id = randomUUID();
  writeOpenAiResponsesText(response, {
    text: value,
    messageId: `msg_${id}`,
    responseId: `resp_${id}`,
  });
}

it(
  "carries delegated OpenClaw changes from a CLI backend through real Gateway transport",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
    const approvals: Record<string, unknown>[] = [];
    const observations: unknown[] = [];
    let requested = createDeferred<string>();
    let instance: Awaited<ReturnType<typeof createOpenClawTestInstance>> | undefined;
    let client: Awaited<ReturnType<typeof connectProofClient>> | undefined;
    const provider = createTrackedProvider(
      (_raw, response) => {
        text(response, "CLI wire helper OK");
      },
      { signal },
    );
    onTestFailed(() => {
      process.stderr.write(
        `${JSON.stringify({
          observations,
          approvals,
          providerErrors: provider.errors.map(String),
          logs: instance?.logs().slice(-12_000),
        })}\n`,
      );
    });
    const pluginDir = path.join(
      await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "openclaw-cli-wire-")),
    );
    await fs.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "cli-wire",
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      }),
    );
    await fs.writeFile(
      path.join(pluginDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: "cli-wire",
        cliBackends: ["cli-wire"],
        activation: { onStartup: true },
        configSchema: { type: "object" },
      }),
    );
    await fs.writeFile(path.join(pluginDir, "script.cjs"), cliScript);
    await fs.writeFile(
      path.join(pluginDir, "index.cjs"),
      `module.exports = { id: "cli-wire", register(api) {
        api.registerCliBackend({
          id: "cli-wire", modelProvider: "cli-wire", bundleMcp: true, bundleMcpMode: "claude-config-file",
          config: {
            command: ${JSON.stringify(process.execPath)},
            args: [${JSON.stringify(path.join(pluginDir, "script.cjs"))}, "--"],
            input: "arg", output: "text", sessionMode: "none",
          },
        });
      } };`,
    );
    await runQaGatewayFixture(
      async () => {
        const baseUrl = await provider.listen();
        instance = await createOpenClawTestInstance({
          name: "cli-delegated-wire",
          signal,
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_TEST_FAST: "1",
            OPENAI_API_KEY: undefined,
            ANTHROPIC_API_KEY: undefined,
          },
          config: {
            plugins: {
              enabled: true,
              allow: ["cli-wire"],
              load: { paths: [pluginDir] },
            },
            logging: { level: "info" },
            agents: {
              defaults: {
                model: "cli-wire/proof",
                workspace: "~/workspace",
                skipBootstrap: true,
              },
            },
            tools: { profile: "full", codeMode: { enabled: false } },
            models: {
              providers: {
                fixture: {
                  api: "openai-responses",
                  baseUrl,
                  apiKey: secret,
                  request: { allowPrivateNetwork: true },
                  models: [
                    {
                      id: "probe-model",
                      name: "CLI wire fixture",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 128_000,
                      maxTokens: 1000,
                    },
                  ],
                },
                "cli-wire": {
                  baseUrl: "http://127.0.0.1:1/v1",
                  api: "openai-responses",
                  apiKey: "test",
                  models: [
                    {
                      id: "proof",
                      name: "CLI wire",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 128_000,
                      maxTokens: 1000,
                    },
                  ],
                },
              },
            },
          },
        });
        await writeSecretStoreEntry({
          scope: { kind: "team" },
          name: secret.id,
          value: key,
          kind: "secret",
          allowedHosts: ["127.0.0.1"],
          updatedBy: "test",
          database: { env: instance.env },
        });
        await instance.startGateway();
        client = await connectProofClient(instance, {
          signal,
          scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals"],
          caps: [GATEWAY_CLIENT_CAPS.APPROVALS],
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: instance.state.statePath("cli-wire-client", "client", "credentials.sqlite"),
          }),
          onEvent(event) {
            if (event.event === "openclaw.approval.requested" && isRecord(event.payload)) {
              approvals.push(event.payload);
              if (typeof event.payload.id === "string") {
                requested.resolve(event.payload.id);
              }
            }
          },
        });
        const readLevel = async () =>
          (
            JSON.parse(await fs.readFile(instance!.configPath, "utf8")) as {
              logging?: { level?: string };
            }
          ).logging?.level;
        const runCli = async (opts: { sessionKey: string; message: string; full?: boolean }) => {
          if (opts.full) {
            await expect(
              client!.request("sessions.patch", {
                key: opts.sessionKey,
                model: "cli-wire/proof",
                agentRuntime: "cli-wire",
                permissionMode: "full",
              }),
            ).resolves.toMatchObject({ entry: { permissionMode: "full" } });
          } else {
            await expect(
              client!.request("sessions.patch", {
                key: opts.sessionKey,
                model: "cli-wire/proof",
                agentRuntime: "cli-wire",
              }),
            ).resolves.toBeTruthy();
          }
          const started = await client!.request<{ runId: string; status: string }>("chat.send", {
            sessionKey: opts.sessionKey,
            message: opts.message,
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          expect(started.status).toBe("started");
          return client!.request<{ status: string }>(
            "agent.wait",
            { runId: started.runId, timeoutMs: 120_000 },
            { timeoutMs: 125_000 },
          );
        };

        const before = await readLevel();
        expect(before).toBe("info");
        observations.push({ scenario: "baseline", level: before });

        // (a) Full Access delegated config write from a real CLI backend process.
        const fullKey = `agent:main:cli-wire-full-${randomUUID()}`;
        await withinTest(
          await runCli({
            sessionKey: fullKey,
            message: "config set logging.level warn",
            full: true,
          }),
          signal,
        );
        const afterFull = await readLevel();
        observations.push({ scenario: "full-access", level: afterFull });
        expect(afterFull).toBe("warn");
        const history = await client.request("chat.history", { sessionKey: fullKey });
        expect(JSON.stringify(history)).toContain("Updated");
        // restore
        await withinTest(
          await runCli({
            sessionKey: fullKey,
            message: "config set logging.level info",
            full: true,
          }),
          signal,
        );
        expect(await readLevel()).toBe("info");

        // (b) Guarded approval decided after more than 30 seconds.
        requested = createDeferred<string>();
        const approvalCount = approvals.length;
        const guardedKey = `agent:main:cli-wire-guarded-${randomUUID()}`;
        const finished = runCli({
          sessionKey: guardedKey,
          message: "config set logging.level debug",
        });
        const id = await withinTest(
          awaitGateBeforeSettlement(
            requested.promise,
            finished,
            "guarded CLI delegation settled before requesting approval",
          ),
          signal,
        );
        expect(await readLevel()).toBe("info");
        expect(approvals).toHaveLength(approvalCount + 1);
        observations.push({ scenario: "guarded-pending", approvalId: id });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 31_000);
        });
        expect(await readLevel()).toBe("info");
        await client.request("approval.resolve", {
          id,
          kind: "system-agent",
          decision: "allow-once",
        });
        expect(await withinTest(finished, signal)).toMatchObject({ status: "ok" });
        expect(await readLevel()).toBe("debug");
        observations.push({ scenario: "guarded-delayed-allow", level: await readLevel() });
        // restore
        await withinTest(
          await runCli({
            sessionKey: fullKey,
            message: "config set logging.level info",
            full: true,
          }),
          signal,
        );
        expect(await readLevel()).toBe("info");
      },
      () => client?.stopAndWait(),
      () => instance?.cleanup(),
      () => provider.close(),
    );
    await fs.rm(pluginDir, { recursive: true, force: true }).catch(() => undefined);
  },
);
