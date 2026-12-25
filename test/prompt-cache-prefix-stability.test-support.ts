import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect } from "vitest";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../src/agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../src/agents/sessions/compaction/checkpoint.test-support.js";
import { startGatewayWithClient } from "../src/gateway/test-helpers.e2e.js";
import { waitForGatewayActiveWork } from "../src/infra/gateway-active-work.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../src/test-utils/env.js";
import {
  buildFakeProvider,
  requestSession,
  fakeTransportRuntime,
  hasToolResult as containsToolResult,
  latestInput as lastMessage,
  readWireRequest,
  toolNames,
  writeReply,
  type FakeReply as Reply,
  type FakeTransport as Api,
  type WireRequest,
} from "./helpers/fake-model-transports.js";
import { FORK_PLUGIN_ID, FORK_PROBE, writeForkProofPlugin } from "./helpers/fork-proof-plugin.js";
import { listenProofProvider, useRuntimeProofFixture } from "./runtime-proof.test-support.js";

const TOKEN = "prefix-stability-token";
const TARGET = "agent:main:prefix-stability-target";
const SENDER = "agent:main:prefix-stability-sender";
const HOSTED_SEARCH = "agent:hosted:prefix-stability-hosted-search";
const OTHER = "agent:other:prefix-stability-other";
const CRON_FIRST = "agent:main:prefix-stability-cron-first";
const OVERFLOW_CHUNKS = 24;
const OVERFLOW_CHUNK_CHARS = 8_000;
const WIDE = "agent:wide:prefix-stability-wide";
const WIDE_IMAGES = 4;
const WIDE_IMAGE_SIDE = 220;

function noisePng(side: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Array.from({ length: side }, () =>
    Buffer.concat([Buffer.from([0]), randomBytes(side * 3)]),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const KNOWN_BREAKS: ReadonlyArray<{
  api: Api;
  chat: "target" | "other";
  accepts: (previous: WireRequest, current: WireRequest) => boolean;
  owner: string;
}> = [];

// Bedrock merges consecutive user inputs after a silent turn. Compare the existing
// blocks, including their order and the entire message envelope, before any append.
function extendsBedrockUserTurn(previous: string, current: string): boolean {
  const before = JSON.parse(previous) as { role?: string; content?: unknown[] };
  const after = JSON.parse(current) as { role?: string; content?: unknown[] };
  return (
    before.role === "user" &&
    Array.isArray(before.content) &&
    Array.isArray(after.content) &&
    after.content.length > before.content.length &&
    JSON.stringify({ ...after, content: after.content.slice(0, before.content.length) }) ===
      previous
  );
}

function prefixBreaks(
  api: Api,
  requests: readonly WireRequest[],
  isKnown: (previous: WireRequest, current: WireRequest) => boolean = () => false,
): Array<{ at: number; change: string }> {
  const breaks: Array<{ at: number; change: string }> = [];
  for (let index = 1; index < requests.length; index++) {
    const previous = requests[index - 1]!;
    const current = requests[index]!;
    if (isKnown(previous, current)) {
      continue;
    }
    const message = previous.messages.findIndex((entry, position) => {
      const next = current.messages[position];
      return (
        entry !== next &&
        !(
          api === "bedrock-converse-stream" &&
          position === previous.messages.length - 1 &&
          position === current.messages.length - 1 &&
          next !== undefined &&
          extendsBedrockUserTurn(entry, next)
        )
      );
    });
    const change =
      previous.system !== current.system
        ? "system"
        : previous.tools !== current.tools
          ? "tools"
          : message >= 0
            ? `message ${message}: ${previous.messages[message]!.slice(0, 160)} -> ${(current.messages[message] ?? "(removed)").slice(0, 160)}`
            : undefined;
    if (change) {
      breaks.push({ at: index, change });
    }
  }
  return breaks;
}

export function usePrefixStabilityJourney() {
  const createFixture = useRuntimeProofFixture(afterEach);
  let assertSetting: string | undefined;
  beforeEach(() => {
    assertSetting = process.env.OPENCLAW_PROMPT_CACHE_ASSERT;
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = "0";
  });
  afterEach(() => {
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = assertSetting;
  });
  return async (api: Api) => {
    const fixture = await createFixture(`openclaw-prefix-stability-${api}-`, TOKEN, "0");
    const targetRequests: WireRequest[] = [];
    const forkRequests: WireRequest[] = [];
    const hostedSearchRequests: WireRequest[] = [];
    const targetResponses: Array<{ id?: string; previousResponseId?: string }> = [];
    const storedResponses = new Map<string, { input: unknown[]; output: unknown[] }>();
    const childRequests: WireRequest[] = [];
    const targetSteps: string[] = [];
    let step = "first turn";
    const slowSteps = new Set<string>();
    const otherRequests: WireRequest[] = [];
    const cronFirstRequests: WireRequest[] = [];
    const wideRequests: WireRequest[] = [];
    let wideBytes = 0;
    let childKey: string | undefined;
    const seen: string[] = [];
    let ordinal = 0;
    const unclassified: string[] = [];
    const script = (request: WireRequest): Reply => {
      const latest = lastMessage(request);
      const hasToolResult = containsToolResult(latest);
      if (latest.includes(CHECKPOINT_INSTRUCTION_MARKER)) {
        return { text: checkpointText({ Done: "- The session ran the probe journey." }) };
      }
      const session = requestSession(request);
      if (!session) {
        unclassified.push("(no session)");
        return { text: "unclassified" };
      }
      if (session === OTHER) {
        otherRequests.push(request);
        const chunk = Number(/overflow-chunk-(\d+)/.exec(latest)?.[1] ?? 0);
        if (
          hasToolResult ? chunk > 0 && chunk < OVERFLOW_CHUNKS : latest.includes("STEP-OVERFLOW")
        ) {
          return {
            tool: "exec",
            args: {
              command: `node -e 'console.log(JSON.stringify({chunk:"overflow-chunk-${chunk + 1}",padding:"x".repeat(${OVERFLOW_CHUNK_CHARS})}))'`,
            },
          };
        }
        return { text: `other ${otherRequests.length}` };
      }
      if (session === WIDE) {
        wideRequests.push(request);
        const image = /WIDE-IMAGE (\d+)/.exec(latest)?.[1];
        return image && !hasToolResult
          ? { tool: "read", args: { path: `wide-${image}.png` } }
          : { text: `wide ${wideRequests.length}` };
      }
      if (session === CRON_FIRST) {
        cronFirstRequests.push(request);
        return { text: "ok" };
      }
      if (session === SENDER) {
        return hasToolResult || !latest.includes("forward a ping")
          ? { text: "REPLY_SKIP" }
          : {
              tool: "sessions_send",
              args: { sessionKey: TARGET, message: "INTER-SESSION ping", timeoutSeconds: 0 },
            };
      }
      const child = session.startsWith("agent:main:subagent:") ? session : undefined;
      if (child) {
        childKey ??= child;
        if (child === childKey) {
          childRequests.push(request);
        }
        return { text: "child-done" };
      }
      if (session === HOSTED_SEARCH) {
        hostedSearchRequests.push(request);
        return { text: latest.includes(FORK_PROBE) ? "fork-done" : "hosted-parent-done" };
      }
      if (session !== TARGET) {
        unclassified.push(session);
        return { text: "child-done" };
      }
      if (latest.includes(FORK_PROBE)) {
        forkRequests.push(request);
        return { text: "fork-done" };
      }
      targetRequests.push(request);
      targetSteps.push(step);
      if (hasToolResult) {
        return { text: "acknowledged" };
      }
      if (latest.includes("STEP-CHILD-FOLLOWUP") && childKey) {
        return {
          tool: "sessions_send",
          args: { sessionKey: childKey, message: "CHILD-FOLLOWUP ping", timeoutSeconds: 0 },
        };
      }
      const slow = [...request.text.matchAll(/STEP-SLOW [a-z ]+/g)]
        .map(([match]) => match)
        .find((match) => !slowSteps.has(match));
      if (slow) {
        const gate = path.join(fixture.workspaceDir, `release-${slowSteps.size}`);
        slowSteps.add(slow);
        return {
          tool: "exec",
          args: {
            command: `touch '${gate}.entered'; until [ -f '${gate}' ]; do sleep 0.1; done; echo slow-finished`,
          },
        };
      }
      if (latest.includes("STEP-EXEC")) {
        return {
          tool: "exec",
          args: { command: "sleep 1; echo exec-finished", background: true },
        };
      }
      if (latest.includes("STEP-SPAWN")) {
        return {
          tool: "sessions_spawn",
          args: { task: "CHILD-TASK reply child-done", expectsCompletionMessage: true },
        };
      }
      return { text: `ok ${targetRequests.length}` };
    };
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/catalog") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ providers: [] }));
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const json = JSON.parse(body) as Record<string, unknown>;
        const previousResponseId =
          typeof json.previous_response_id === "string" ? json.previous_response_id : undefined;
        if (api === "openai-responses" && previousResponseId) {
          const previous = storedResponses.get(previousResponseId);
          if (!previous) {
            response.writeHead(400).end(`Unknown response: ${previousResponseId}`);
            return;
          }
          json.input = [...previous.input, ...previous.output, ...(json.input as unknown[])];
        }
        const wire = readWireRequest(api, json);
        const reply = script(wire);
        const session = /session=(\S+)/.exec(wire.text)?.[1] ?? "?";
        seen.push(
          `${session} bytes=${body.length} last=${lastMessage(wire).slice(-300)} -> ${JSON.stringify(reply)}`,
        );
        const sent = JSON.stringify(json);
        const wide = requestSession(wire) === WIDE;
        if (wide) {
          wideBytes = Math.max(wideBytes, sent.length);
        }
        const result = writeReply(api, response, reply, ++ordinal, {
          inputTokens: Math.ceil(
            (wide ? sent.replace(/[A-Za-z0-9+/]{4096,}={0,2}/g, "") : sent).length / 4,
          ),
          listed: toolNames(wire.tools),
          ...(typeof json.model === "string" ? { model: json.model } : {}),
        });
        if (result) {
          storedResponses.set(result.id, { input: json.input as unknown[], output: result.output });
        }
        if (targetRequests.at(-1) === wire) {
          targetResponses.push({ id: result?.id, previousResponseId });
        }
      });
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let transportEnv: ReturnType<typeof captureEnv> | undefined;
    try {
      const origin = await listenProofProvider(server);
      const provider = buildFakeProvider(api, origin, { continuation: true });
      const runtime =
        api === "openai-responses"
          ? { pluginId: "clawrouter", env: {} }
          : fakeTransportRuntime(api);
      transportEnv = captureEnv(Object.keys(runtime.env));
      for (const [key, value] of Object.entries(runtime.env)) {
        setTestEnvValue(key, value);
      }
      if (runtime.pluginId) {
        deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
        deleteTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR");
      }
      await fs.writeFile(path.join(fixture.workspaceDir, "AGENTS.md"), "# Rules\n- Be brief.\n");
      const forkPlugin = await writeForkProofPlugin(fixture.stateDir);
      const cfg = fixture.config(
        provider,
        {
          compaction: {
            keepRecentTokens: 1,
            memoryFlush: { enabled: false },
          },
        },
        {
          diagnostics: { cacheTrace: { enabled: true } },
          plugins: {
            allow: [FORK_PLUGIN_ID, ...(runtime.pluginId ? [runtime.pluginId] : [])],
            load: { paths: [forkPlugin] },
            entries: {
              [FORK_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
              ...(runtime.pluginId ? { [runtime.pluginId]: { enabled: true } } : {}),
            },
            slots: { memory: "none" },
          },
          tools: {
            codeMode: { enabled: false },
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
        },
      );
      if (api === "openai-responses") {
        const hosted = buildFakeProvider(api, origin, { hostedSearch: true });
        cfg.models!.providers![hosted.providerId] = hosted.config;
        cfg.agents!.entries!.hosted = { model: { primary: hosted.modelRef } };
      }
      cfg.agents!.ownership = "explicit";
      cfg.agents!.entries!.other = {
        model: { primary: provider.smallModelRef },
        tools: { allow: ["exec"] },
      };
      const wideWorkspace = `${fixture.workspaceDir}-wide`;
      await fs.mkdir(wideWorkspace, { recursive: true });
      for (let image = 1; image <= WIDE_IMAGES; image++) {
        await fs.writeFile(
          path.join(wideWorkspace, `wide-${image}.png`),
          noisePng(WIDE_IMAGE_SIDE),
        );
      }
      cfg.agents!.entries!.wide = {
        model: { primary: provider.smallModelRef },
        workspace: wideWorkspace,
        tools: { allow: ["read"] },
      };
      gateway = await startGatewayWithClient({
        cfg,
        configPath: fixture.configPath,
        token: TOKEN,
        clientDisplayName: "prefix-stability",
      });
      const client = gateway.client;
      const settle = async () => {
        await waitForGatewayActiveWork(20_000);
        let count = -1;
        for (let rounds = 0; count !== seen.length && rounds < 20; rounds++) {
          count = seen.length;
          await new Promise((resolve) => {
            setTimeout(resolve, 1_500);
          });
        }
      };
      const start = (
        sessionKey: string,
        message: string,
        queueMode?: "steer",
        attachments?: Array<Record<string, string>>,
      ) =>
        client.request<{ runId?: string }>("chat.send", {
          sessionKey,
          message,
          ...(queueMode ? { queueMode } : {}),
          ...(attachments ? { attachments } : {}),
          deliver: false,
          idempotencyKey: `prefix-stability-${api}-${++ordinal}`,
        });
      const wait = async (label: string, started: { runId?: string }) => {
        const waited = await client.request(
          "agent.wait",
          { runId: started.runId, timeoutMs: 60_000 },
          { timeoutMs: 65_000 },
        );
        seen.push(`send ${label}: ${JSON.stringify(started)} ${JSON.stringify(waited)}`);
      };
      const send = async (sessionKey: string, message: string) => {
        await wait(`${sessionKey} ${message}`, await start(sessionKey, message));
        await settle();
      };
      const reached = async (predicate: () => boolean | Promise<boolean>) => {
        const deadline = Date.now() + 60_000;
        while (!(await predicate())) {
          expect(Date.now(), seen.join("\n")).toBeLessThan(deadline);
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
        }
      };
      const until = async (predicate: () => boolean) => {
        await reached(predicate);
        await settle();
      };
      const sentToTarget = (marker: string) => targetRequests.some((r) => r.text.includes(marker));

      try {
        if (api === "openai-responses") {
          step = "fork of a parent that lists hosted web_search";
          await send(HOSTED_SEARCH, "TARGET parent with hosted search");
          const parent = hostedSearchRequests.at(-1)!;
          expect(JSON.parse(parent.tools), "The parent must list hosted web_search").toContainEqual(
            {
              type: "web_search",
            },
          );
          const forkAt = hostedSearchRequests.length;
          const fork = await client.request<{ status: string; value?: unknown }>(
            "prefixfork.run",
            { sessionKey: HOSTED_SEARCH, tools: ["prefix_fork_note"] },
            { timeoutMs: 65_000 },
          );
          expect(fork).toMatchObject({ status: "settled", value: "fork-settled" });
          expect(hostedSearchRequests.length).toBeGreaterThan(forkAt);
          const request = hostedSearchRequests[forkAt]!;
          expect(
            request.tools,
            "A fork with a granted client tool must preserve the parent's hosted web_search tool bytes",
          ).toBe(parent.tools);
          expect(JSON.parse(request.tools)).toContainEqual({ type: "web_search" });
        }
        step = "mid-turn fork";
        const midTurn = await start(TARGET, "STEP-SLOW mid turn fork");
        const midTurnGate = path.join(fixture.workspaceDir, "release-0");
        await reached(() =>
          fs.access(`${midTurnGate}.entered`).then(
            () => true,
            () => false,
          ),
        );
        const liveParentRequest = targetRequests.at(-1)!;
        const midTurnForkAt = forkRequests.length;
        try {
          const midTurnFork = await client.request<{ status: string; value?: unknown }>(
            "prefixfork.run",
            { sessionKey: TARGET, latest: true },
            { timeoutMs: 65_000 },
          );
          expect(midTurnFork).toMatchObject({ status: "settled", value: "fork-settled" });
          expect(forkRequests.length).toBeGreaterThan(midTurnForkAt);
          const forkRequest = forkRequests[midTurnForkAt]!;
          expect(forkRequest.system).toBe(liveParentRequest.system);
          expect(forkRequest.tools).toBe(liveParentRequest.tools);
          expect(
            forkRequest.messages.slice(0, liveParentRequest.messages.length),
            JSON.stringify(prefixBreaks(api, [liveParentRequest, forkRequest]), null, 2),
          ).toEqual(liveParentRequest.messages);
          expect(targetRequests.at(-1)).toBe(liveParentRequest);
        } finally {
          await fs.writeFile(midTurnGate, "");
        }
        await wait("mid-turn fork parent", midTurn);
        await settle();
        step = "first turn";
        await send(TARGET, "TARGET first user turn");
        step = "background fork between two parent turns";
        const beforeFork = targetRequests.at(-1)!;
        const parentResponseId = targetResponses.at(-1)!.id;
        const fork = await client.request<{ status: string; value?: unknown }>(
          "prefixfork.run",
          { sessionKey: TARGET },
          { timeoutMs: 65_000 },
        );
        expect(fork).toMatchObject({ status: "settled", value: "fork-settled" });
        expect(forkRequests.length).toBeGreaterThan(0);
        for (const request of forkRequests) {
          expect(request.system).toBe(beforeFork.system);
          expect(request.tools).toBe(beforeFork.tools);
        }
        const afterForkAt = targetRequests.length;
        await send(TARGET, "TARGET after fork");
        if (api === "openai-responses") {
          expect(parentResponseId).toBeDefined();
          expect(
            targetResponses[afterForkAt]!.previousResponseId,
            "The parent must continue from its own response, not the background fork.",
          ).toBe(parentResponseId);
        }
        await send(TARGET, "STEP-EXEC run the probe in the background");
        await until(() => targetRequests.some((r) => lastMessage(r).includes("exec-finished")));
        await send(TARGET, "STEP-SPAWN start a child");
        await until(() => targetRequests.some((r) => lastMessage(r).includes("child-done")));
        await send(TARGET, "STEP-CHILD-FOLLOWUP ping the child");
        await until(() => childRequests.some((r) => lastMessage(r).includes("CHILD-FOLLOWUP")));
        await send(SENDER, "forward a ping to the target");
        await until(() => targetRequests.some((r) => lastMessage(r).includes("INTER-SESSION")));
        step = "steer";
        const steerAt = targetRequests.length;
        const steered = await start(TARGET, "STEP-SLOW steer target");
        const steerGate = path.join(fixture.workspaceDir, "release-1");
        await reached(() =>
          fs.access(`${steerGate}.entered`).then(
            () => true,
            () => false,
          ),
        );
        try {
          await start(TARGET, "STEER-INPUT arrives mid tool call", "steer", [
            {
              type: "file",
              mimeType: "text/plain",
              fileName: "steer-notes.txt",
              content: Buffer.from("STEER-DOC-BODY notes for the steered run").toString("base64"),
            },
          ]);
          await reached(() => sentToTarget("STEER-INPUT"));
          const steerInput = lastMessage(targetRequests.at(-1)!);
          expect(containsToolResult(steerInput.slice(0, steerInput.indexOf("STEER-INPUT")))).toBe(
            true,
          );
          expect(steerInput).toMatch(/STEER-INPUT[\s\S]*STEER-DOC-BODY/);
          expect(steerInput).not.toContain("slow-finished");
        } finally {
          await fs.writeFile(steerGate, "");
        }
        await wait("steer", steered);
        await until(() =>
          targetRequests.slice(steerAt).some((r) => lastMessage(r).includes("slow-finished")),
        );
        step = "cron";
        const cronJob = {
          agentId: "main",
          name: "prefix-stability cron",
          enabled: true,
          schedule: { kind: "at", at: new Date(Date.now() + 3_000).toISOString() },
          deleteAfterRun: false,
          sessionTarget: `session:${TARGET}`,
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "CRON-TICK scheduled turn" },
          delivery: { mode: "none" },
        };
        const cronDeadline = Date.now() + 60_000;
        const job = await client.request<{ id: string }>("cron.add", cronJob);
        await reached(() => sentToTarget("CRON-TICK"));
        for (let runs: { entries: unknown[] } = { entries: [] }; runs.entries.length === 0;) {
          expect(Date.now(), seen.join("\n")).toBeLessThan(cronDeadline);
          await new Promise((resolve) => {
            setTimeout(resolve, 200);
          });
          runs = await client.request("cron.runs", { id: job.id, limit: 1 });
        }
        await settle();
        await client.request("cron.remove", { id: job.id });
        step = "cron-first chat";
        const first = await client.request<{ id: string }>("cron.add", {
          ...cronJob,
          sessionTarget: `session:${CRON_FIRST}`,
          schedule: { kind: "at", at: new Date(Date.now() + 3_000).toISOString() },
        });
        await reached(() => cronFirstRequests.length > 0);
        await settle();
        await client.request("cron.remove", { id: first.id });
        await send(CRON_FIRST, "OWNER turn after a scheduled first turn");
        const ownerRequest = cronFirstRequests.at(-1)!;
        expect(ownerRequest.text).toContain("OWNER turn after a scheduled first turn");
        const cronFirstBreaks = prefixBreaks(api, cronFirstRequests);
        expect(cronFirstBreaks, JSON.stringify(cronFirstBreaks, null, 2)).toEqual([]);
        step = "other chat overflow";
        await send(OTHER, "OTHER first turn");
        const overflowStartAt = otherRequests.length;
        await send(OTHER, "STEP-OVERFLOW read large output");
        const overflowEndAt = otherRequests.length;
        step = "other chat compacts during a target run";
        const busy = await start(TARGET, "STEP-SLOW while another chat compacts");
        await reached(() => sentToTarget("STEP-SLOW while another chat compacts"));
        const busyAt = targetRequests.length;
        await client.request("sessions.compact", { key: OTHER }, { timeoutMs: 65_000 });
        expect(targetRequests.length).toBe(busyAt);
        await fs.writeFile(path.join(fixture.workspaceDir, "release-2"), "");
        await wait("busy", busy);
        await settle();
        const otherCompactionAt = otherRequests.length;
        await send(OTHER, "OTHER after compaction");
        step = "screenshot chat over the byte cut";
        for (let image = 1; image <= WIDE_IMAGES; image++) {
          await send(WIDE, `WIDE-IMAGE ${image} view it`);
        }
        await send(WIDE, "WIDE plain turn");
        await send(WIDE, "WIDE second plain turn");
        expect(wideBytes).toBeGreaterThan(64_000 * 8);
        const wideBreaks = prefixBreaks(api, wideRequests);
        expect(wideBreaks, JSON.stringify(wideBreaks, null, 2)).toEqual([]);
        step = "skill and workspace edit";
        const skillDir = path.join(fixture.workspaceDir, "skills", "probe-skill");
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "SKILL.md"),
          "---\nname: probe-skill\ndescription: Probe skill added mid-session.\n---\n\nReply probe.\n",
        );
        await send(TARGET, "TARGET after skill");
        await fs.appendFile(path.join(fixture.workspaceDir, "AGENTS.md"), "- Prefer bullets.\n");
        await send(TARGET, "TARGET after workspace edit");
        step = "explicit compaction";
        await client.request("sessions.compact", { key: TARGET }, { timeoutMs: 65_000 });
        await settle();
        const compactionAt = targetRequests.length;
        await send(TARGET, "TARGET after compaction");
        expect(targetRequests.length).toBeGreaterThan(compactionAt);
        const matched = new Set<(typeof KNOWN_BREAKS)[number]>();
        const isKnown =
          (chat: "target" | "other") => (previous: WireRequest, current: WireRequest) => {
            const known = KNOWN_BREAKS.find(
              (entry) =>
                entry.api === api && entry.chat === chat && entry.accepts(previous, current),
            );
            if (known) {
              matched.add(known);
            }
            return known !== undefined;
          };
        const allOtherBreaks = prefixBreaks(api, otherRequests);
        const otherMessage = JSON.stringify(allOtherBreaks, null, 2);
        const inOverflow = ({ at }: { at: number }) => at > overflowStartAt && at < overflowEndAt;
        const otherBreaks = prefixBreaks(api, otherRequests, isKnown("other"));
        const overflowCompactions = otherBreaks.filter(inOverflow);
        expect(overflowCompactions.length, otherMessage).toBe(1);
        expect(
          otherBreaks.map(({ at }) => at),
          otherMessage,
        ).toEqual([overflowCompactions[0]!.at, otherCompactionAt]);
        for (const { at } of otherBreaks) {
          expect(otherRequests[at]!.messages.slice(0, 2).join("\n"), otherMessage).toContain(
            "Compressed history from earlier turns",
          );
        }
        expect(unclassified).toEqual([]);
        expect(childRequests.length).toBeGreaterThan(1);
        const childBreaks = prefixBreaks(api, childRequests);
        expect(childBreaks, JSON.stringify(childBreaks, null, 2)).toEqual([]);
        const breaks = prefixBreaks(api, targetRequests, isKnown("target")).map(
          ({ at, change }) => ({
            at,
            step: targetSteps[at],
            change,
          }),
        );
        expect(
          breaks.map(({ at }) => at),
          JSON.stringify(breaks, null, 2),
        ).toEqual([compactionAt]);
        expect(
          KNOWN_BREAKS.filter((known) => known.api === api && !matched.has(known)).map(
            ({ chat, owner }) => `${chat}: ${owner}`,
          ),
        ).toEqual([]);
      } catch (error) {
        throw new Error(`${String(error)}\n${seen.join("\n")}`, { cause: error });
      }
    } finally {
      await fixture.close(gateway, server, true);
      transportEnv?.restore();
    }
  };
}
