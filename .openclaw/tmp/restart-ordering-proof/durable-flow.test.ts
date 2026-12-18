import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile, copyFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { promisify } from "node:util";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { it } from "vitest";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { createOpenClawTestInstance, type OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { connectRestartClient, restartProviderServer, restartToolNames, writeRestartToolCall, writeRestartJsonText } from "../../../test/gateway-restart.test-support.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { readActiveGatewayLockIdentity } from "../../../src/infra/gateway-lock.ts";
import { openNodeSqliteDatabase } from "../../../src/infra/node-sqlite.ts";
import { readTranscriptExportSnapshotReadOnlySync } from "../../../src/config/sessions/session-accessor.sqlite-export-read.ts";
import { pairFixture, chatControls, assertServedUi } from "../../../ui/src/e2e/chat-lifecycle.test-support.ts";
import { waitForControlUiGatewayReady } from "../../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../../../ui/src/test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eArtifactDir } from "../../../ui/src/test-helpers/control-ui-e2e-artifacts.ts";

const runFile = promisify(execFile);
const key = "agent:main:task-durable-restart-proof";
const label = "Durable check";
const taskTag = "DURABLE_PARENT_TASK";
const helperTag = "DURABLE_HELPER_TASK";
const commandResult = "DURABLE_COMMAND_RESULT_OK";
const helperResult = "The durable check completed successfully: DURABLE_HELPER_RESULT_OK.";
const finalReply = "The durable check finished successfully. Its helper result is saved.";
const lostOwner = "Child result delivery lost its Gateway owner. Inspect the saved child results and retry.";
const sourceFailure = /requester-source-unavailable|requester-access-ended|original requester.s sign-in was not saved|Queued operator authority cannot be recovered|Constrained completion requires|grant-revoked|access-record-inactive/i;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const strings = (v: unknown): string[] => typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : isRecord(v) ? Object.values(v).flatMap(strings) : [];
const textOf = (v: unknown): string => typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => isRecord(x) && typeof x.text === "string" ? x.text : "").join("") : "";
function records(v: unknown): Record<string, unknown>[] {
  if (typeof v === "string") { try { return records(JSON.parse(v)); } catch { return []; } }
  if (Array.isArray(v)) return v.flatMap(records);
  return isRecord(v) ? [v, ...Object.values(v).flatMap(records)] : [];
}
const messageOf = (v: unknown) => { const r = asRecord(v); return String(r.message ?? r["1"] ?? ""); };
const timeOf = (v: unknown) => { const r = asRecord(v); return Date.parse(String(r.time ?? asRecord(r._meta).date)); };
const shellQuote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function decodeOutcome(row: unknown) {
  const text = messageOf(row);
  const prefix = "startup restart resume outcome: ";
  if (!text.startsWith(prefix)) return undefined;
  try { return { at: timeOf(row), ...asRecord(JSON.parse(text.slice(prefix.length))) }; } catch { return undefined; }
}

it("replays one real parent-targeted durable exec/yield flow across owned cold restart", { timeout: 1200000 }, async ({ signal }) => {
  const stage = process.env.PROOF_STAGE;
  const source = process.env.PROOF_SOURCE;
  const output = process.env.PROOF_OUTPUT;
  const gateFile = process.env.PROOF_BASELINE_GATE;
  assert(stage === "before" || stage === "after");
  assert(source && /^[a-f0-9]{40}$/.test(source));
  assert(output && gateFile && process.env.PROOF_INPUT);
  const manifest = JSON.parse(await readFile(path.join(process.env.PROOF_INPUT, "source-manifest.json"), "utf8"));
  assert(source === manifest[stage]);
  if (stage === "after") {
    const gate = JSON.parse(await readFile(gateFile, "utf8"));
    assert(gate.qualified === true && gate.base === manifest.before && gate.head === manifest.after);
    assert(gate.scenarioSha256 === manifest.scenarioSha256, "Candidate requires the same qualified public scenario");
  }
  const dir = await createControlUiE2eArtifactDir("durable-restart-" + stage, output);
  await writeFile(path.join(output, "artifact-dir.txt"), dir);
  const events: Record<string, unknown>[] = [];
  const result: Record<string, unknown> = { stage, source, earlyCandidateWaitObserved: false, scenarioSha256: manifest.scenarioSha256, events };
  let phase = "preflight";
  const event = (kind: string, extra: Record<string, unknown> = {}) => events.push({ at: Date.now(), kind, phase, ...extra });
  const failed = createDeferred<never>(); void failed.promise.catch(() => {});
  const progress = async (kind: string, extra: Record<string, unknown> = {}) => {
    event(kind, extra);
    console.info("[durable-restart-proof]", JSON.stringify({ stage, phase, event: kind, ...extra }));
    await writeFile(path.join(dir, "checkpoint.json"), JSON.stringify({ stage, source, phase, events }, null, 2));
  };
  const wait = async (check: () => boolean, end: number, what: string) => {
    while (!check()) {
      signal.throwIfAborted();
      assert(Date.now() < end, "Bound exceeded: " + what);
      await Promise.race([sleep(25), failed.promise]);
    }
  };
  let instance: OpenClawTestInstance | undefined;
  let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
  let browser: Browser | undefined;
  let page: Page | undefined;
  let storage: Awaited<ReturnType<BrowserContext["storageState"]>> | undefined;
  let child: { runId: string; childSessionKey: string } | undefined;
  let rootRunId: string | undefined;
  let processReceipt: Record<string, unknown> | undefined;
  let rootYield: Record<string, unknown> | undefined;
  let childYield: Record<string, unknown> | undefined;
  let workerIdentity: Record<string, unknown> | undefined;
  let workerWait: ServerResponse | undefined;
  let workerPrinted = false;
  let releasedAt: number | undefined;
  let execWakeObserved = false;
  let restarted = false;
  let commandCalls = 0;
  let providerRequests = 0;
  let finalEmissions = 0;
  let providerActive = 0;
  let stoppedSourceHash: string | undefined;
  let stoppedTaskId: unknown;
  let durableRecord: Record<string, unknown> | undefined;
  let stoppedSnapshot: ReturnType<typeof offlineSnapshot> | undefined;
  let framePath: string | undefined;
  let frameText: string | undefined;
  let provisionalQualified = false;
  const releaseWorker = (reason: string) => {
    if (releasedAt !== undefined) return;
    releasedAt = Date.now();
    event("external-command-released", { reason, releasedAt });
    assert(workerWait && !workerWait.destroyed, "Original live command must still own the external barrier");
    workerWait.writeHead(200, { "content-type": "text/plain" });
    workerWait.end("release");
  };
  const worker = await reserveTestPortListener({
    offsets: [0], signal, createListener: () => createServer((req, res) => {
      void (async () => {
        assert(req.method === "POST");
        const data = asRecord(await json(req));
        if (req.url === "/ready") {
          assert(!workerIdentity, "Only one actual command launch is permitted");
          assert(Number.isInteger(data.pid) && Number.isInteger(data.startedAt));
          workerIdentity = data; event("command-ready", { pid: data.pid, startedAt: data.startedAt });
          res.writeHead(204); res.end(); return;
        }
        if (req.url === "/wait") {
          assert(workerIdentity && data.pid === workerIdentity.pid && !workerWait);
          workerWait = res; event("external-command-waiting", { pid: data.pid });
          res.once("close", () => { if (releasedAt === undefined) failed.reject(new Error("Real command barrier closed before external release")); });
          return;
        }
        if (req.url === "/printed") {
          assert(data.pid === workerIdentity?.pid && data.result === commandResult && releasedAt !== undefined);
          workerPrinted = true; event("command-printed-result", { pid: data.pid, resultSha256: sha(commandResult) });
          res.writeHead(204); res.end(); return;
        }
        throw new Error("Unknown external command request");
      })().catch((error: unknown) => { failed.reject(error); res.destroy(error instanceof Error ? error : undefined); });
    }),
  });
  const command = [process.execPath, path.resolve(".openclaw/tmp/restart-ordering-proof/durable-worker.cjs"), "http://127.0.0.1:" + worker.claim.port].map(shellQuote).join(" ");
  let provider: Awaited<ReturnType<typeof reserveTestPortListener<ReturnType<typeof restartProviderServer>>>> | undefined;
  const sendModel = (response: ServerResponse, body: Record<string, unknown>, value: string, seq: number) =>
    body.stream === false ? writeRestartJsonText(response, value, String(seq)) : writeOpenAiResponsesText(response, { text: value, messageId: "msg_durable_" + seq, responseId: "resp_durable_" + seq });
  const invoke = (response: ServerResponse, names: string[], name: string, args: Record<string, unknown>, seq: number) => {
    const wire = names.includes(name) ? name : "dispatch_action";
    assert(names.includes(wire), "Required actual tool is not advertised: " + name);
    event("tool-request", { name, seq });
    writeRestartToolCall(response, "durable", wire, wire === name ? args : { id: name, args }, seq);
  };
  function offlineSnapshot() {
    assert(instance && (!instance.child || instance.child.exitCode !== null || instance.child.signalCode !== null), "Database inspection is offline only");
    const shared = openNodeSqliteDatabase(path.join(instance.stateDir, "state", "openclaw.sqlite"), { readOnly: true });
    const agentPath = path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite");
    const agent = openNodeSqliteDatabase(agentPath, { readOnly: true });
    try {
      const runs = shared.prepare("SELECT payload_json FROM subagent_runs").all().map((row) => {
        assert(typeof row.payload_json === "string"); const r = asRecord(JSON.parse(row.payload_json));
        return isRecord(r.parentCompletion) ? r.parentCompletion : r;
      }).filter((r) => r.requesterSessionKey === key && (!child || r.childSessionKey === child.childSessionKey));
      const processes = shared.prepare("SELECT record_json FROM durable_background_processes").all().map((r) => {
        assert(typeof r.record_json === "string"); return asRecord(JSON.parse(r.record_json));
      }).filter((r) => r.sessionKey === child?.childSessionKey);
      const entries = new Map<string, Record<string, unknown>>();
      for (const k of [key, child?.childSessionKey].filter((x): x is string => !!x)) {
        const row = agent.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?").get(k);
        if (typeof row?.entry_json === "string") entries.set(k, asRecord(JSON.parse(row.entry_json)));
      }
      const transcripts = [...entries].map(([sessionKey, entry]) => {
        assert(typeof entry.sessionId === "string");
        return { sessionKey, events: readTranscriptExportSnapshotReadOnlySync({ agentId: "main", sessionKey, sessionId: entry.sessionId, storePath: agentPath })?.events ?? [] };
      });
      return { at: Date.now(), runs, processes, entries: Object.fromEntries(entries), transcripts };
    } finally { shared.close(); agent.close(); }
  }
  const logs = async () => {
    const raw = await readFile(path.join(dir, "gateway.ndjson"), "utf8");
    return raw.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as unknown]; } catch { return []; } });
  };
  const openUi = async (initial: boolean) => {
    assert(instance);
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu-rasterization", "--disable-partial-raster"] });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: "dark", ...(storage ? { storageState: storage } : {}) });
    page = await ctx.newPage();
    if (initial) {
      const sends = new Set<string>();
      page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => { try { const f = JSON.parse(String(payload)); if (f.type === "req" && f.method === "chat.send" && f.params?.sessionKey === key) sends.add(f.id); } catch {} });
        socket.on("framereceived", ({ payload }) => { try { const f = JSON.parse(String(payload)); if (f.type === "res" && sends.has(f.id) && f.ok && typeof f.payload?.runId === "string") rootRunId = f.payload.runId; } catch {} });
      });
    }
    const assets: Promise<Record<string, unknown>>[] = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.origin !== "http://127.0.0.1:" + instance!.port || !/^\/assets\/[^/]+\.js$/.test(url.pathname) || response.status() !== 200) return;
      const reading = (async () => { const bytes = await response.body(); assert(bytes.equals(await readFile(path.join(process.cwd(), "dist/control-ui", url.pathname.slice(1))))); return { path: url.pathname, sha256: sha(bytes) }; })();
      void reading.catch(() => {}); assets.push(reading);
    });
    await pairFixture(page, instance);
    await page.goto("http://127.0.0.1:" + instance.port + "/chat/main/~key/task-durable-restart-proof");
    await waitForControlUiGatewayReady(page, 30000);
    await assertServedUi(page, "http://127.0.0.1:" + instance.port + "/");
    return { ctx, assets, ...chatControls(page) };
  };
  try {
    assert(process.platform === "linux", "This prepared source-bundle workflow requires the existing supported Linux manager");
    const manager = await runFile("systemctl", ["--user", "show", "--property=Version"], { timeout: 10000 });
    const version = Number(/^Version=(\d+)/m.exec(manager.stdout)?.[1]);
    assert(version >= 250 && (process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS), "Existing systemd 250+ user manager is required; no manager/proxy repair is permitted");
    result.manager = { version, xdgPresent: !!process.env.XDG_RUNTIME_DIR, dbusPresent: !!process.env.DBUS_SESSION_BUS_ADDRESS, altered: false };
    provider = await reserveTestPortListener({
      offsets: [0], signal, createListener: () => restartProviderServer(failed, async (request, response, body) => {
        providerActive++;
        response.once("close", () => { providerActive--; });
        const seq = ++providerRequests; assert(seq <= 80, "Bounded provider request budget exceeded");
        if (request.url?.endsWith("/embeddings")) {
          const input = Array.isArray(body.input) ? body.input : [body.input];
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ object: "list", model: body.model, data: input.map((_, index) => ({ object: "embedding", index, embedding: Array.from({ length: 1536 }, (_, n) => n === 0 ? 1 : 0) })), usage: { prompt_tokens: input.length, total_tokens: input.length } })); return;
        }
        const input = Array.isArray(body.input) ? body.input : [];
        const contents = strings(body.input).join("\n");
        const names = restartToolNames(body);
        const realExit = /Exec completed[^\n]*\n(?:System: )?DURABLE_COMMAND_RESULT_OK(?:\n|$)/.test(contents);
        if (!names.length && !realExit) { sendModel(response, body, "Durable check", seq); return; }
        if (contents.includes(taskTag)) {
          for (const item of input) if (isRecord(item) && item.type === "function_call_output") {
            const receipt = records(item.output).find((r) => r.status === "accepted" && typeof r.childSessionKey === "string" && typeof r.runId === "string");
            if (receipt) {
              assert(String(receipt.childSessionKey).startsWith("agent:main:subagent:"));
              assert(!child || child.childSessionKey === receipt.childSessionKey);
              child = { runId: String(receipt.runId), childSessionKey: String(receipt.childSessionKey) };
            }
          }
          const delivered = contents.includes("Child completion results:") && /(?:^|\n)status: ok(?:\n|$)/.test(contents) && contents.includes(helperResult);
          event("parent-model-input", { seq, delivered });
          if (delivered) { finalEmissions++; sendModel(response, body, finalReply, seq); return; }
          invoke(response, names, child ? "sessions_yield" : "sessions_spawn", child ? { acknowledgment: "The durable check is running; I will report its result." } : {
            task: helperTag + ": Start the supplied independent durable command, yield for its confirmed exit notification, and return its actual result.",
            label, context: "isolated", runtime: "subagent", completionTarget: "parent", cleanup: "keep", expectsCompletionMessage: true,
          }, seq); return;
        }
        assert(contents.includes(helperTag), "Unidentified non-auxiliary model request");
        for (const item of input) if (isRecord(item) && item.type === "function_call_output") {
          const structured = records(item.output).find((r) => r.status === "running" && typeof r.sessionId === "string" && typeof r.followUp === "string");
          const rendered = strings(item.output).join("\n");
          const handle = /Command still running \(session ([a-zA-Z0-9_-]+), pid ([^)]*)\)/.exec(rendered);
          const receipt = structured ?? (handle ? { status: "running", sessionId: handle[1], followUp: rendered, receiptSource: "actual rendered exec result", textSha256: sha(rendered) } : undefined);
          if (receipt) {
            assert(!processReceipt || receipt.sessionId === processReceipt.sessionId);
            processReceipt = receipt;
          }
          const blocked = records(item.output).find((r) => /approval|denied|failed/.test(String(r.status)) && !processReceipt);
          assert(!blocked, "Actual exec permission/launch was not confirmed; no policy changes or approval bypass");
        }
        if (realExit) {
          assert(restarted && workerPrinted && releasedAt !== undefined);
          execWakeObserved = true; event("helper-real-exec-input", { seq, processSessionId: processReceipt?.sessionId });
          sendModel(response, body, helperResult, seq); return;
        }
        if (execWakeObserved && workerPrinted) { sendModel(response, body, helperResult, seq); return; }
        if (processReceipt) {
          assert(/resumes with its result.*sessions_yield|exit wakes this conversation/.test(String(processReceipt.followUp)), "Exec did not confirm an automatic exit wake");
          invoke(response, names, "sessions_yield", { acknowledgment: "Waiting for the durable command's actual result." }, seq); return;
        }
        assert(commandCalls++ === 0, "Fixture must launch one actual command");
        invoke(response, names, "exec", { command, background: true, host: "gateway" }, seq);
      }, { ignoreAborted: true }),
    });
    const model = "openai/restart-fixture";
    instance = await createOpenClawTestInstance({
      name: "durable-restart-" + stage, signal, entrypoint: ["dist/index.js"], startTimeoutMs: 90000, gracefulShutdownTimeoutMs: 330000,
      env: { VITEST: undefined, NODE_ENV: undefined, OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, OPENCLAW_SKIP_PROVIDERS: undefined, OPENCLAW_NO_RESPAWN: "1", OPENCLAW_GATEWAY_RESTART_TRACE: "1", OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined, OPENAI_API_BASE: undefined },
      config: {
        update: { checkOnStart: false }, gateway: { controlUi: { enabled: true } }, logging: { file: path.join(dir, "gateway.ndjson"), level: "info" },
        ...(process.env.HTTPS_PROXY ? { proxy: { proxyUrl: process.env.HTTPS_PROXY } } : {}),
        agents: { ownership: "explicit", defaults: { model, modelPolicy: { allow: [model] }, models: { [model]: { agentRuntime: { id: "openclaw" }, params: { transport: "sse" } } } }, entries: { main: { identity: { name: "Durable check assistant" } } } },
        models: { mode: "replace", catalogRefresh: { enabled: false }, providers: { openai: { api: "openai-responses", apiKey: "synthetic-durable-proof-key", baseUrl: "http://127.0.0.1:" + provider.claim.port + "/v1", request: { allowPrivateNetwork: true }, models: [{ id: "restart-fixture", name: "Restart fixture", contextWindow: 128000, maxTokens: 4096 }] } } },
        tools: { allow: ["sessions_spawn", "sessions_yield", "exec", "process"] }, plugins: { allow: ["openai"] },
      },
    });
    assert(instance.env.XDG_RUNTIME_DIR === process.env.XDG_RUNTIME_DIR && instance.env.DBUS_SESSION_BUS_ADDRESS === process.env.DBUS_SESSION_BUS_ADDRESS);
    phase = "initial-public-flow"; await instance.startGateway();
    client = await connectRestartClient(instance, {}, signal);
    const config = asRecord(await client.request("config.get", {}));
    result.policy = [config.runtimeConfig, config.resolved, config.config].filter(isRecord).map((c) => ({ tools: asRecord(c.tools).exec, sandbox: asRecord(asRecord(c.agents).defaults).sandbox, proxyConfigured: !!c.proxy }));
    assert(JSON.stringify(await client.request("models.list", {})).includes("restart-fixture"));
    const created = asRecord(await client.request("sessions.create", { key, agentId: "main", label: "Durable restart check" }));
    assert(created.key === key);
    await client.request("sessions.patch", { key, model });
    const ui = await openUi(true);
    const setupEnd = Date.now() + 300000;
    assert(await ui.composer.isEditable());
    await ui.composer.fill(taskTag + ": Ask one helper to start an independent durable check, wait for its real result, then summarize that result.");
    await ui.send.click();
    await wait(() => !!rootRunId && !!child && !!processReceipt && !!workerWait, setupEnd, "public spawn and actual running command receipts");
    rootYield = asRecord(await client.request("agent.wait", { runId: rootRunId, timeoutMs: 15000 }));
    childYield = asRecord(await client.request("agent.wait", { runId: child!.runId, timeoutMs: 15000 }));
    assert(rootYield.status === "ok" && rootYield.yielded === true && childYield.status === "ok" && childYield.yielded === true);
    assert(!workerPrinted && finalEmissions === 0 && !workerWait!.destroyed);
    result.receipts = { rootRunId, child, processReceipt, rootYield, childYield, workerIdentity };
    storage = await ui.ctx.storageState(); await browser!.close(); browser = undefined; page = undefined;
    await progress("actual-parent-helper-yield-receipts-confirmed");
    phase = "owned-graceful-stop";
    const lock = await readActiveGatewayLockIdentity({ env: instance.env });
    const old = instance.child; assert(lock && old?.pid && lock.pid === old.pid && lock.port === instance.port);
    result.predecessor = { pid: lock.pid, ownerId: lock.ownerId, port: lock.port };
    await client.stopAndWait(); client = undefined;
    const closed = once(old, "close", { signal }); void closed.catch(() => {});
    event("owned-sigterm", { pid: old.pid }); assert(old.kill("SIGTERM"));
    await closed;
    assert(old.signalCode !== "SIGKILL" && (old.exitCode === 0 || old.signalCode === "SIGTERM"));
    assert((await logs()).some((r) => messageOf(r).startsWith("shutdown completed")));
    await instance.stopGateway();
    stoppedSnapshot = offlineSnapshot();
    assert(stoppedSnapshot.runs.length === 1);
    const paused = stoppedSnapshot.runs[0]!;
    assert(paused.pauseReason === "sessions_yield" && paused.completionTarget === "parent");
    assert(paused.requiresCompletionAuthority !== true, "Ordinary unconstrained completion precondition was not met");
    const recorded = asRecord(paused.requesterOperatorSource);
    assert(typeof recorded.kind === "string" && recorded.kind !== "unavailable");
    stoppedSourceHash = sha(JSON.stringify(recorded)); stoppedTaskId = paused.taskRunId ?? paused.runId;
    assert(asRecord(asRecord(paused.delivery).requesterDelivery).state !== "consumed");
    durableRecord = stoppedSnapshot.processes.find((r) => r.id === processReceipt!.sessionId);
    assert(durableRecord && durableRecord.kind !== "ordinary" && !durableRecord.result && durableRecord.notifyOnExit === true);
    assert(durableRecord.sessionKey === child!.childSessionKey && typeof durableRecord.unitName === "string" && /^openclaw-proc-[a-f0-9]{64}\.service$/.test(durableRecord.unitName));
    assert(durableRecord.startedByTaskRunId === stoppedTaskId || durableRecord.startedByRunId === child!.runId);
    const active = await runFile("systemctl", ["--user", "--no-ask-password", "show", "--property=ActiveState,SubState,MainPID", "--", durableRecord.unitName], { timeout: 10000, env: instance.env });
    assert(/^ActiveState=active$/m.test(active.stdout) && !/^MainPID=0$/m.test(active.stdout));
    assert(workerWait && !workerWait.destroyed && !workerPrinted);
    result.durableSurvival = { processId: durableRecord.id, unitName: durableRecord.unitName, observation: active.stdout, recordedKind: durableRecord.kind ?? "durable", requesterSourceSha256: stoppedSourceHash };
    await writeFile(path.join(dir, "stopped-snapshot.json"), JSON.stringify(stoppedSnapshot, null, 2));
    await progress("real-service-survived-predecessor-exit");
    phase = "replacement-start";
    restarted = true;
    let replacementReadyAt: number | undefined;
    const starting = instance.startGateway().then(() => {
      replacementReadyAt = Date.now();
      event("replacement-readiness-settled", { replacementReadyAt });
    });
    void starting.catch(failed.reject);
    await wait(() => !!instance!.child?.pid && instance!.child!.pid !== old.pid, Date.now() + 90000, "observable replacement process");
    event("replacement-process-observed", { pid: instance.child!.pid, releaseBoundary: "first observed owned replacement child handle", readinessAlreadySettled: replacementReadyAt !== undefined });
    releaseWorker("owned replacement process observed");
    await starting;
    const fresh = await readActiveGatewayLockIdentity({ env: instance.env });
    assert(fresh && fresh.pid !== lock.pid && fresh.ownerId !== lock.ownerId && fresh.port === lock.port);
    result.replacement = { pid: fresh.pid, ownerId: fresh.ownerId, port: fresh.port };
    await progress("replacement-ready");
    phase = "bounded-observation";
    const end = Date.now() + 480000;
    let lastProgress = Date.now();
    while (Date.now() < end) {
      await Promise.race([sleep(1000), failed.promise]);
      if (Date.now() - lastProgress >= 30000) {
        lastProgress = Date.now();
        await progress("observed-runtime-progress", { workerPrinted, execWakeObserved, finalEmissions, providerRequests, providerActive, remainingMs: end - Date.now() });
      }
    }
    assert(workerPrinted && execWakeObserved && providerActive === 0, "Actual command result and terminal model responses must finish");
    const observedLogs = await logs();
    const outcomes = observedLogs.map(decodeOutcome).filter((r) => r?.sessionKey === key);
    assert(outcomes.some((r) => r?.outcome === "parked" || r?.outcome === "resumed"), "Normal requester recovery trace is required");
    const scopedLogs = observedLogs.filter((r) => strings(r).some((s) => s.includes(key) || s.includes(child!.childSessionKey)));
    assert(!sourceFailure.test(JSON.stringify(scopedLogs)), "Actual authority/source refusal is not the target negative control");
    result.normalRecovery = outcomes;
    const ownerRows = observedLogs.flatMap((row) => records(row).filter((r) => r.requesterSessionKey === key && r.deliveryError === lostOwner).map((r) => ({ at: timeOf(row), runIds: r.runIds })));
    result.ownerDecisions = ownerRows;
    if (stage === "before") assert(ownerRows.length > 0 && finalEmissions === 0, "NON_REPRODUCTION: no target loss or requester already completed; candidate stays gated");
    else assert(ownerRows.length === 0 && finalEmissions === 1, "Candidate must deliver one result with no target refusal");
    phase = "real-ui-capture";
    const finalUi = await openUi(false); assert(page);
    const target = stage === "after" ? finalUi.pane.getByText(finalReply, { exact: true }) : finalUi.pane.getByText(/couldn['’]t deliver the automatic follow-up from "Durable check"(?: because [^.]+)?\. Its status is saved for the next turn\./i);
    await target.waitFor({ timeout: 20000 });
    assert(await target.count() === 1);
    frameText = await target.innerText();
    const frame = await takeControlUiScreenshotFrame(page, finalUi.pane, [target], { elements: [target], animations: "disabled", scrollTo: target });
    framePath = path.join(dir, "observed-unqualified.png");
    await writeFile(framePath, frame.png);
    result.capture = { text: frameText, sha256: sha(frame.png), bounds: frame.elements[0]?.bounds, qualified: false };
    result.loadedAssets = await Promise.all(finalUi.assets); assert(finalUi.assets.length > 1);
    provisionalQualified = true;
  } catch (error) {
    result.error = String(error); result.failedPhase = phase;
    if (page) { try { await writeFile(path.join(dir, "diagnostic.png"), await page.screenshot({ animations: "disabled" })); } catch {} }
    throw error;
  } finally {
    phase = "terminal-audit-cleanup";
    if (releasedAt === undefined && workerWait && !workerWait.destroyed) {
      try { releaseWorker("failure cleanup, not a proof release"); } catch (error) { result.commandCleanupError = String(error); }
    }
    const cleanup = await Promise.allSettled([client?.stopAndWait(), browser?.close(), instance?.stopGateway()]);
    if (instance && child) {
      try {
        const final = offlineSnapshot();
        await writeFile(path.join(dir, "final-snapshot.json"), JSON.stringify(final, null, 2));
        const rootTranscript = final.transcripts.find((t) => t.sessionKey === key)?.events ?? [];
        const childTranscript = final.transcripts.find((t) => t.sessionKey === child!.childSessionKey)?.events ?? [];
        const messages = rootTranscript.filter((e) => isRecord(e) && e.type === "message").map((e) => asRecord(asRecord(e).message));
        const finals = messages.filter((m) => m.role === "assistant" && textOf(m.content) === finalReply);
        const inputs = messages.filter((m) => asRecord(m.provenance).sourceTool === "subagent_settle");
        const notices = rootTranscript.filter((e) => isRecord(e) && e.type === "custom_message" && e.customType === "subagent-completion-notice" && e.display === true).map((e) => String(asRecord(e).content));
        const successful = final.runs.filter((r) => (r.taskRunId ?? r.runId) === stoppedTaskId && asRecord(asRecord(r.execution).outcome).status === "ok" && asRecord(r.completion).resultText === helperResult);
        const sourceUnchanged = successful.length === 1 && sha(JSON.stringify(successful[0]!.requesterOperatorSource)) === stoppedSourceHash;
        const observedLogs = await logs();
        const decisions = observedLogs.flatMap((row) => records(row).filter((r) => r.requesterSessionKey === key && r.deliveryError === lostOwner).map((r) => ({ at: timeOf(row), runIds: r.runIds })));
        const knownIds = new Set(final.runs.map((r) => r.runId));
        const realDecision = decisions.some((d) => Number.isFinite(d.at) && Array.isArray(d.runIds) && d.runIds.length === 1 && d.runIds.every((id) => knownIds.has(id)));
        const owned = successful[0];
        const captured = asRecord(owned?.completion).capturedAt;
        const successBeforeDecision = typeof captured === "number" && decisions.some((d) => captured <= d.at);
        const scoped = observedLogs.filter((r) => strings(r).some((s) => s.includes(key) || s.includes(child!.childSessionKey)));
        const noOtherRefusal = !sourceFailure.test(JSON.stringify(scoped)) && !sourceFailure.test(JSON.stringify(notices));
        const root = asRecord(final.entries[key]);
        const pendingInputs = inputs.filter((m) => asRecord(m.provenance).sourceSessionKey === child!.childSessionKey);
        const commandTerminal = final.processes.find((p) => p.id === processReceipt?.sessionId);
        const actualExecInput = childTranscript.some((e) => isRecord(e) && e.type === "message" && asRecord(asRecord(e.message).provenance).sourceTool === "exec" && textOf(asRecord(e.message).content).includes(commandResult));
        const outcome = {
          finals: finals.length, completionInputs: inputs.length, ownCompletionInputs: pendingInputs.length,
          notices, realDecision, successBeforeDecision, sourceUnchanged, noOtherRefusal, actualExecInput,
          successful: successful.map((r) => ({ runId: r.runId, taskRunId: r.taskRunId, completion: { capturedAt: asRecord(r.completion).capturedAt, resultSha256: sha(String(asRecord(r.completion).resultText)) }, delivery: r.delivery, requesterSettleWake: r.requesterSettleWake })),
          rootState: { status: root.status, lifecycleRunId: root.lifecycleRunId, activeWriterRunId: root.activeWriterRunId },
          commandResult: commandTerminal?.result ?? null,
          earlyCandidateWaitObserved: false,
        };
        result.audit = outcome;
        if (provisionalQualified) {
          assert(sourceUnchanged && noOtherRefusal && actualExecInput && commandCalls === 1);
          assert(commandTerminal && asRecord(commandTerminal.result).exitCode === 0, "Durable command must have a real successful terminal outcome");
          assert(stage === "before"
            ? realDecision && successBeforeDecision && finals.length === 0 && inputs.length === 0 && finalEmissions === 0 && notices.length === 1 && notices[0] === frameText && asRecord(owned?.delivery).status === "failed" && !owned?.requesterSettleWake
            : decisions.length === 0 && finals.length === 1 && inputs.length === 1 && pendingInputs.length === 1 && finalEmissions === 1 && notices.length === 0 && asRecord(owned?.delivery).status === "delivered" && asRecord(asRecord(owned?.delivery).requesterDelivery).state === "consumed",
            "Terminal audit did not qualify the required actual result/delivery/notice outcome");
          assert(framePath); await copyFile(framePath, path.join(dir, stage + "-clean.png"));
          result.qualified = true;
          asRecord(result.capture).qualified = true;
        }
      } catch (error) { result.auditError = String(error); result.qualified = false; }
      await writeFile(path.join(dir, "gateway-console.log"), instance.logs());
    }
    if (durableRecord && typeof durableRecord.unitName === "string" && instance) {
      try {
        const unit = durableRecord.unitName;
        assert(/^openclaw-proc-[a-f0-9]{64}\.service$/.test(unit));
        const observe = () => runFile("systemctl", ["--user", "--no-ask-password", "show", "--property=MainPID,ActiveState,SubState", "--", unit], { timeout: 10000, env: instance!.env });
        let observed = await observe();
        if (!/^MainPID=0$/m.test(observed.stdout)) {
          result.forcedOwnedServiceCleanup = true;
          result.qualified = false;
          await runFile("systemctl", ["--user", "--no-ask-password", "stop", "--", unit], { timeout: 20000, env: instance.env });
          observed = await observe();
        }
        assert(/^MainPID=0$/m.test(observed.stdout), "Owned durable service cleanup is unconfirmed");
        result.serviceCleanup = { unit, observed: observed.stdout, confirmed: true };
      } catch (error) {
        result.serviceCleanupError = String(error);
        result.qualified = false;
      }
    }
    if (workerWait && !workerWait.destroyed) workerWait.end();
    cleanup.push(...await Promise.allSettled([
      instance?.cleanup(),
      (async () => { if (provider) { provider.listener.closeAllConnections(); await provider.releaseListener(); await provider.claim.release(); } })(),
      (async () => { worker.listener.closeAllConnections(); await worker.releaseListener(); await worker.claim.release(); })(),
    ]));
    result.cleanup = cleanup.map((x) => x.status === "fulfilled" ? { status: "fulfilled" } : { status: "rejected", reason: String(x.reason) });
    result.providerRequests = providerRequests;
    result.finalEmissions = finalEmissions;
    result.commandCalls = commandCalls;
    const scrub = (s: string) => [instance?.gatewayToken, instance?.hookToken, "synthetic-durable-proof-key"].reduce((value, secret) => secret ? value.replaceAll(secret, "[redacted]") : value, s);
    for (const name of ["gateway.ndjson", "gateway-console.log", "stopped-snapshot.json", "final-snapshot.json"]) {
      try { const file = path.join(dir, name); await writeFile(file, scrub(await readFile(file, "utf8"))); } catch {}
    }
    await writeFile(path.join(dir, "result.json"), scrub(JSON.stringify(result, null, 2)));
    assert(cleanup.every((x) => x.status === "fulfilled"), "Owned cleanup remains unconfirmed");
    assert(!result.auditError, String(result.auditError));
    assert(!result.serviceCleanupError && !result.forcedOwnedServiceCleanup, String(result.serviceCleanupError ?? "Unexpected live service required cleanup"));
    if (result.qualified && stage === "before") await writeFile(gateFile, JSON.stringify({ qualified: true, base: manifest.before, head: manifest.after, scenarioSha256: manifest.scenarioSha256, artifactDir: dir, resultSha256: sha(await readFile(path.join(dir, "result.json"))) }, null, 2));
  }
});
