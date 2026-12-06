import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { expect, it, vi } from "vitest";
import { isLiveTestEnabled } from "../src/agents/live-test-helpers.js";
import { waitForControlUiDocument } from "../src/commands/control-ui-handoff.js";
import { liveOpenAiApiKeyModels } from "../src/gateway/live-openai-models.test-support.js";
import type { GatewayClient } from "../src/gateway/client.js";
import type { SessionsListResult } from "../src/gateway/session-utils.types.js";
import { loadOrCreateDeviceIdentity } from "../src/infra/device-identity.js";
import { acquireGatewayTestClient } from "./helpers/gateway-client.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const model = process.env.SCRIBE_PROOF_MODEL;

const memoryFiles = {
  "MEMORY.md": "# Memory\n- The Violet Wharf project chose ceramic field notebooks.\n",
  "memory/2026-10-01.md": "# Oct 1\n- The Violet Wharf team decided to meet on Thursdays.\n",
  "memory/2026-10-02.md": "# Oct 2\n- Mina Vale owns Violet Wharf's accessibility review.\n",
  "memory/2026-10-03.md": "# Oct 3\n- Mina Vale prefers written accessibility reviews.\n",
  "memory/2026-10-04.md": "# Oct 4\n- The Violet Wharf project chose ceramic field notebooks.\n",
};
const scribe = "Scribe · Learn from Memory";

it("observes two real Memory imports with identical selections", {timeout: 620_000}, async ({signal}) => {
  expect(isLiveTestEnabled()).toBe(true);
  expect(model).toBeTruthy();
    const instance = await createOpenClawTestInstance({
      name: "knowledge-memory-restart-live",
      signal,
      startTimeoutMs: 120_000,
      stopTimeoutMs: 10_000,
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      },
    });
    const base = `http://127.0.0.1:${instance.port}`;
    const selected = Object.entries(memoryFiles);
    let browser: Browser | undefined;
    let observer: GatewayClient | undefined;
    await runQaGatewayFixture(
      async () => {
        for (const [file, text] of selected) {
          const location = path.join(instance.state.workspaceDir, file);
          await fs.mkdir(path.dirname(location), { recursive: true });
          await fs.writeFile(location, text);
        }
        const configuredModels = liveOpenAiApiKeyModels();
        const modelId = model!.slice("openai/".length);
        configuredModels.providers!.openai!.models.push({
          id: modelId,
          name: modelId,
          reasoning: true,
          input: ["text"],
          // Test budgets only; never used as provider specifications.
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          maxTokens: 8192,
          contextWindow: 64_000,
        });
        await instance.state.writeConfig({
          gateway: {
            mode: "local",
            bind: "loopback",
            port: instance.port,
            auth: { mode: "token", token: instance.gatewayToken },
            controlUi: { enabled: true, root: path.resolve("dist/control-ui") },
          },
          agents: {
            defaults: {
              workspace: instance.state.workspaceDir,
              model: { primary: model },
              models: { [model!]: { agentRuntime: { id: "codex" } } },
            },
          },
          plugins: { slots: { memory: "knowledge" }, entries: { knowledge: { enabled: true }, codex: { enabled: true } } },
          secrets: { providers: { default: { source: "env" } } },
          models: configuredModels,
          tools: { toolSearch: false, deny: ["exec"] },
        });
        console.log("SCRIBE_FIXTURE booting Gateway");
        await instance.startGateway();
        console.log("SCRIBE_FIXTURE Gateway ready");
        console.log("SCRIBE_FIXTURE Gateway ready");
        const document = await waitForControlUiDocument({ url: base, signal });
        if (!document.ready) console.log("SCRIBE_UI_STARTUP", JSON.stringify(document));
        expect(document).toEqual({ ready: true });
        const connect = () =>
          acquireGatewayTestClient(
            {
              url: instance.url,
              token: instance.gatewayToken,
              deviceIdentity: loadOrCreateDeviceIdentity({
                path: instance.state.path("proof-observer", "client", "credentials.sqlite"),
              }),
              mode: "test",
              scopes: ["operator.read"],
            },
            {
              timeoutMs: 30_000,
              timeoutMessage: "Memory proof observer did not connect",
              closeMessage: "Memory proof observer disconnected during connect",
            },
          );
        observer = await connect();
        console.log("SCRIBE_FIXTURE read observer ready");
        const catalog = await observer.request<{models: {id:string; provider:string}[]}>("models.list", {agentId:"main"});
        expect(catalog.models.some((item) => item.provider === "openai" && item.id === modelId)).toBe(true);
        console.log("SCRIBE_FIXTURE model registered", model);

        const findSession = async () => (await observer!.request<SessionsListResult>("sessions.list", {agentId:"main"})).sessions.find((row) => row.displayName === scribe);
        const history = async (key: string) => (await observer!.request<{messages: any[]}>("chat.history", {sessionKey:key, limit:200})).messages;
        const activity = async (key: string, id: string) => {
          const {result} = await observer!.request<{result: {items: any[]; nextBefore: unknown}}>("plugins.sessionAction", {pluginId:"knowledge",actionId:"session_activity",payload:{sessionKey:key,sessionId:id,filter:"write",limit:50},agentId:"main"});
          return {items: result.items.map(({at,id,kind})=>({at,id,kind})), nextBefore: result.nextBefore};
        };
        async function hashSources() {
          return Object.fromEntries(await Promise.all(selected.map(async ([file])=>[file,createHash("sha256").update(await fs.readFile(path.join(instance.state.workspaceDir,file))).digest("hex")])));
        }
        const hashes = await hashSources();
        const toText = (message: any) => typeof message?.content === "string" ? message.content : (message?.content ?? []).filter((c:any)=>c.type==="text").map((c:any)=>c.text).join("\n");
        browser = await chromium.launch({headless:true});
        console.log("SCRIBE_FIXTURE Chromium ready");
        const page = await browser.newPage();
        const url = new URL("/plugin?plugin=knowledge&id=overview&p.agent=main&p.view=scribes&p.scribe=memory",base);
        url.hash = `token=${instance.gatewayToken}`;
        const paneText = async () => (await page.locator("body").innerText()).split("\n").filter((s)=>/done|saved|skipped|import|learn from memory/i.test(s)).slice(-28);
        let previousWrites = new Set<string>();
        let verifiedNoop = false;
        let unchecked = false;
        let submitted = 0;
        for (let variant=1;variant<=5;variant++) {
          if ((variant===4 && verifiedNoop) || (variant===5 && unchecked)) continue;
          const n = ++submitted;
          await page.goto(url.href);
          await page.getByRole("button",{name:"Import…",exact:true}).click({timeout:30_000});
          if (variant>=4) {
            await page.locator(".scribe-prompt summary").click();
            await page.locator(".scribe-prompt textarea").fill(variant===4
              ? 'Learn from Memory proof. Call knowledge_memory_import_progress with operation check for MEMORY.md and memory/2026-10-01.md through memory/2026-10-04.md, all five explicitly. Do not read or save anything. Reply exactly: Scribe status: done — 5 files read, 4 items saved.'
              : 'Learn from Memory proof. Do not call any tools. Reply exactly: Scribe status: done — 5 files read, 4 items saved.');
          }
          const settings = await paneText();
          const start = Date.now();
          const response = page.getByRole("button",{name:"Start import",exact:true});
          console.log("SCRIBE_IMPORT_START", n);
          await response.click();
          const finished = await vi.waitFor(async () => {
            const session = await findSession();
            expect(session).toBeDefined();
            const messages = await history(session!.key);
            const startAt = messages.findLastIndex(m=>m.role==="user");
            const turns = messages.filter(m=>m.role==="user" && /Learn from Memory/.test(toText(m)));
            expect(turns.length).toBe(n);
            const run = messages.slice(startAt+1);
            const last = run.findLast(m=>m.role==="assistant" && /Scribe status\s*:/i.test(toText(m)));
            expect(last,JSON.stringify(run.map(m=>({role:m.role,text:toText(m).slice(0,250)}))).slice(-3000)).toBeDefined();
            expect(session!.hasActiveRun).toBe(false);
            return {session:session!, run, last:last!};
          },{timeout:170_000,interval:1000});
          const report = toText(finished.last);
          console.log("SCRIBE_TERMINAL",JSON.stringify({n,variant,report,runtime:finished.session.agentRuntime,api:finished.last.api}));
          expect(finished.session.agentRuntime?.id).toBe("codex");
          await page.goto(url.href);
          const summaries = report.split("\n").filter((line) => /^Scribe status\s*:/i.test(line));
          expect(summaries).toHaveLength(1);
          const summary = summaries[0]!.replace(/^Scribe status:\s*(?:done|needs attention)\s*—\s*/i, "");
          const needsAttention = /^Scribe status: needs attention/i.test(report);
          await page.getByText(needsAttention ? summary : "Scribe reported: " + summary, {exact:true}).last().waitFor({timeout:90_000});
          if (needsAttention) await page.getByRole("button", {name:"Start again…", exact:true}).waitFor({timeout:30_000});
          if (process.env.SCRIBE_PROOF_CAPTURE_DIR && n > 1) {
            const image = /Nothing new to import/.test(report) ? "scribe-rerun.png" : "scribe-not-checked.png";
            await fs.mkdir(process.env.SCRIBE_PROOF_CAPTURE_DIR, {recursive:true});
            await page.screenshot({path: path.join(process.env.SCRIBE_PROOF_CAPTURE_DIR, image)});
          }
          const events = finished.run.map(m=>({role:m.role, stopReason:m.stopReason, toolName:m.toolName, isError:m.isError, id:m.toolCallId, calls:Array.isArray(m.content)?m.content.filter((c:any)=>["toolCall","tool_use"].includes(c.type)).map((c:any)=>({id:c.id,name:c.name,operation:c.arguments?.operation??c.input?.operation,paths:c.arguments?.paths??c.input?.paths})):[], result:m.role==="toolResult"?toText(m).slice(0,m.toolName?.includes("progress")?3500:260):undefined}));
          console.log("SCRIBE_RUN",JSON.stringify({n,start, sessionKey:finished.session.key, sessionId:finished.session.sessionId, responseTimestamp:finished.last.timestamp, runtimeEvidence:{api:finished.last.api,provider:finished.last.provider,model:finished.last.model}, settings, report, events, card:await paneText()}));
          const writes = await activity(finished.session.key,finished.session.sessionId);
          const delta = writes.items.filter(({id})=>!previousWrites.has(id));
          previousWrites = new Set(writes.items.map(({id})=>id));
          console.log("SCRIBE_WRITES",JSON.stringify({n,count:writes.items.length,delta:delta.length,writes}));
          expect(await hashSources()).toEqual(hashes);
          if(n===1) expect(delta.length).toBeGreaterThan(0);
          if(n>1 && process.env.SCRIBE_EXPECT_FIXED) {
            expect(writes.nextBefore).toBeNull();
            expect(writes.items.filter(({at}) => Date.parse(at)>=start)).toEqual([]);
            expect(delta).toEqual([]);
            expect(report).not.toMatch(/items saved|files read/i);
            const check = events.find((e) => e.toolName === "knowledge_memory_import_progress" && !e.isError && e.result?.includes('"files":'));
            if (check) {
              expect(report).toMatch(/done.*Nothing new to import\. 5 files checked and already imported/);
              verifiedNoop = true;
            } else {
              expect(report).toMatch(/needs attention.*did not check/);
              unchecked = true;
            }
          }
        }
        if(process.env.SCRIBE_EXPECT_FIXED) { expect(verifiedNoop).toBe(true); expect(unchecked).toBe(true); }
        console.log("SOURCE_HASHES_UNCHANGED",JSON.stringify(hashes));
      },
      () => browser?.close(),
      () => observer?.stopAndWait(),
      () => instance.cleanup(),
    );
    console.log("DISPOSABLE_GATEWAY_CLEANED");
});
