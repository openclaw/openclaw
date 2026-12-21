import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { RUNTIME_CONTEXT_FOOTER, RUNTIME_CONTEXT_HEADER } from "@openclaw/llm-core/types";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../src/agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../src/agents/sessions/compaction/checkpoint.test-support.js";
import { connectGatewayClient, startGatewayWithClient } from "../src/gateway/test-helpers.e2e.js";
import { waitForGatewayActiveWork } from "../src/infra/gateway-active-work.js";
import { getSkillsSnapshotVersion } from "../src/skills/runtime/refresh-state.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../src/test-utils/env.js";
import {
  buildFakeProvider,
  requestSession,
  fakeTransportRuntime,
  hasToolResult,
  latestInput as lastMessage,
  readWireRequest,
  toolName,
  toolNames,
  writeReply,
  type FakeReply as Reply,
  type FakeTransport as Api,
  type WireRequest,
} from "./helpers/fake-model-transports.js";
import { listenProofProvider, useRuntimeProofFixture } from "./runtime-proof.test-support.js";

const TOKEN = "prefix-randomized-token";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const TURN_KINDS = [
  "user",
  "tool",
  "parallelTools",
  "thinkingTool",
  "imageInput",
  "imageToolResult",
  "execWake",
  "subagent",
  "interSession",
  "skillAdded",
  "workspaceEdit",
  "toolsChanged",
  "silent",
  "compaction",
  "modelSwitch",
] as const;
export type TurnKind = (typeof TURN_KINDS)[number];
const REBUILD_KINDS = new Set<TurnKind>(["compaction", "modelSwitch"]);

export function historyChange(previous: WireRequest, current: WireRequest): string | undefined {
  return prefixChange(previous, { ...current, system: previous.system, tools: previous.tools });
}

export function instructionChange(previous: WireRequest, current: WireRequest) {
  const request = { ...current, system: previous.system };
  return { request, change: prefixChange(previous, request) };
}

const AUTOMATIONS_GUIDANCE = [
  "- automations: Schedule/wake automations (call it automations, never cron)",
  "If `automations` exposes list/add/run/remove: on the 3rd request for the same job, do it, then list automations. If none covers it, offer a routine, confirm schedule and task, add it, and force one `run`; remove it if that fails.",
].map((line) => JSON.stringify(`${line}\n`).slice(1, -1));

export function hasAutomationsGuidance(request: WireRequest): boolean {
  return AUTOMATIONS_GUIDANCE.every((fragment) => request.system.split(fragment).length === 2);
}

function fixtureUserTexts(serialized: string | undefined): string[] {
  const message: {
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  } | null = JSON.parse(serialized || "null");
  if (message?.role !== "user") {
    return [];
  }
  return typeof message.content === "string"
    ? [message.content]
    : (message.content ?? []).flatMap((block) =>
        block.type === "text" && typeof block.text === "string" ? [block.text] : [],
      );
}

export function isHumanFixtureInput(request: WireRequest, message: string): boolean {
  const input = lastMessage(request)
    .split("\n")
    .flatMap(fixtureUserTexts)
    .findLast(
      (text) =>
        !(
          text.startsWith(RUNTIME_CONTEXT_HEADER + "\n") &&
          text.endsWith("\n" + RUNTIME_CONTEXT_FOOTER)
        ),
    );
  return input === message || (input?.endsWith(`\n${message}`) ?? false);
}

export function isAutomaticFixtureInput(request: WireRequest, kind: TurnKind): boolean {
  const input = lastMessage(request).split("\n").flatMap(fixtureUserTexts).join("\n");
  return (
    (kind === "execWake" && input.includes("exec-finished")) ||
    (kind === "subagent" && input.includes("child-done")) ||
    (kind === "interSession" && input.includes("INTER-SESSION ping"))
  );
}

export function automationsGuidanceChange(
  previous: WireRequest,
  current: WireRequest,
  direction: "drop" | "restore",
) {
  const withoutGuidance = (system: string) => {
    const counts = AUTOMATIONS_GUIDANCE.map((fragment) => system.split(fragment).length - 1);
    if (counts[0] !== counts[1] || (counts[0] !== 0 && counts[0] !== 1)) {
      return undefined;
    }
    return {
      system: AUTOMATIONS_GUIDANCE.reduce((value, fragment) => value.replace(fragment, ""), system),
      count: counts[0],
    };
  };
  const before = withoutGuidance(previous.system);
  const after = withoutGuidance(current.system);
  const expectedBefore = direction === "drop" ? 1 : 0;
  return before &&
    after &&
    before.count === expectedBefore &&
    after.count === 1 - expectedBefore &&
    before.system === after.system
    ? instructionChange(previous, current)
    : { request: current, change: prefixChange(previous, current) };
}

export function webFetchDirectoryChange(previous: WireRequest, current: WireRequest) {
  const withoutWebFetch = (system: string) => {
    const matches = [...system.matchAll(/Deferred tools: ([^\\"\r\n]+)/g)];
    if (matches.length !== 1) {
      return undefined;
    }
    const match = matches[0]!;
    const names = match[1]!.split(", ");
    const count = names.filter((name) => name === "web_fetch").length;
    if (count > 1) {
      return undefined;
    }
    const normalized = system.replace(
      match[0],
      `Deferred tools: ${names.filter((name) => name !== "web_fetch").join(", ")}`,
    );
    const documentationCheck =
      "A missing tool is this session's limit, not OpenClaw's. Before saying OpenClaw cannot do something, check `session_status` with `capabilities=true`, then ";
    return {
      directorySystem: normalized,
      system:
        count === 1
          ? normalized.replace(
              `${documentationCheck}the docs index https://docs.openclaw.ai/llms.txt.`,
              `${documentationCheck}the local docs.`,
            )
          : normalized,
      count,
    };
  };
  const before = withoutWebFetch(previous.system);
  const after = withoutWebFetch(current.system);
  return before &&
    after &&
    before.count !== after.count &&
    (before.directorySystem === after.directorySystem || before.system === after.system)
    ? instructionChange(previous, current)
    : { request: current, change: prefixChange(previous, current) };
}

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomJourney(seed: number, length = TURN_KINDS.length + 6): TurnKind[] {
  const random = prng(seed);
  const kinds: TurnKind[] = [...TURN_KINDS];
  while (kinds.length < length) {
    kinds.push(TURN_KINDS[Math.floor(random() * TURN_KINDS.length)]!);
  }
  for (let index = kinds.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [kinds[index], kinds[swap]] = [kinds[swap]!, kinds[index]!];
  }
  return ["user", ...kinds, "user"];
}

export function prefixChange(previous: WireRequest, current: WireRequest): string | undefined {
  if (previous.system !== current.system) {
    let at = 0;
    while (previous.system[at] === current.system[at]) {
      at++;
    }
    return `system @${at}: ${previous.system.slice(Math.max(0, at - 80), at + 120)} -> ${current.system.slice(Math.max(0, at - 80), at + 120)}`;
  }
  if (previous.tools !== current.tools) {
    const byName = (tools: string) =>
      new Map(
        (JSON.parse(tools) as Array<Record<string, unknown>>)
          .flatMap((tool) =>
            Array.isArray(tool.functionDeclarations)
              ? (tool.functionDeclarations as Array<Record<string, unknown>>)
              : [tool],
          )
          .map((tool) => [toolName(tool), JSON.stringify(tool)]),
      );
    const before = byName(previous.tools);
    const after = byName(current.tools);
    const added = [...after.keys()].filter((name) => !before.has(name));
    const removed = [...before.keys()].filter((name) => !after.has(name));
    const changed = [...after.keys()].filter(
      (name) => before.has(name) && before.get(name) !== after.get(name),
    );
    const order = added.length + removed.length + changed.length === 0 ? " (order)" : "";
    return `tools added=${added.join(",")} removed=${removed.join(",")} changed=${changed.join(",")}${order}`;
  }
  const message = previous.messages.findIndex(
    (entry, position) => current.messages[position] !== entry,
  );
  if (message < 0) {
    return undefined;
  }
  const own = previous.messages[message]!;
  const theirs = current.messages[message] ?? "(removed)";
  let at = 0;
  while (own[at] === theirs[at]) {
    at++;
  }
  const around = (text: string) => text.slice(Math.max(0, at - 80), at + 120);
  return `message ${message}: ${own.slice(0, 120)} -> ${theirs.slice(0, 120)} @${at}: ${around(own)} -> ${around(theirs)}`;
}

const SILENT_MERGE_APIS = new Set<Api>(["bedrock-converse-stream"]);
const SILENT_MERGE = "silent-merge";

export function silentTurnAdditions(
  previous: WireRequest,
  current: WireRequest,
): string[] | undefined {
  if (previous.system !== current.system || previous.tools !== current.tools) {
    return undefined;
  }
  const at = previous.messages.findIndex((entry, index) => current.messages[index] !== entry);
  const blocks = (message: string | undefined) => {
    const parsed = message ? (JSON.parse(message) as { role?: unknown; content?: unknown }) : {};
    return parsed.role === "user" && Array.isArray(parsed.content)
      ? parsed.content.map((block) => JSON.stringify(block))
      : undefined;
  };
  const before = blocks(previous.messages[at]);
  const after = blocks(current.messages[at]);
  if (!before || !after || after.length <= before.length) {
    return undefined;
  }
  if (before.some((block, index) => after[index] !== block)) {
    return undefined;
  }
  let extra = after.slice(before.length);
  let next = at + 1;
  while (extra.length > 0) {
    const merged = blocks(previous.messages[next]);
    if (!merged || merged.some((block, index) => extra[index] !== block)) {
      return next === previous.messages.length
        ? [...extra, ...current.messages.slice(at + 1)]
        : undefined;
    }
    extra = extra.slice(merged.length);
    next++;
  }
  const tail = previous.messages.slice(next);
  return tail.every((entry, index) => current.messages[at + 1 + index] === entry)
    ? current.messages.slice(at + 1 + tail.length)
    : undefined;
}

const readResult = (input: string) =>
  hasToolResult(input) && input.includes("alpha") && input.includes("beta");
const IMAGE_BLOCK = /"type":"image"|image_url|input_image|inlineData|"image":\{/;
const THINKING = "Reading the notes first.";
const STEP_EVIDENCE: Partial<Record<TurnKind, (requests: WireRequest[], api: Api) => boolean>> = {
  tool: (requests) => requests.some((r) => readResult(lastMessage(r))),
  thinkingTool: (requests, api) =>
    requests.some(
      (r) =>
        readResult(lastMessage(r)) &&
        (api !== "anthropic-messages" ||
          r.messages.some(
            (m) => m.includes(`"thinking":"${THINKING}"`) && /"signature":"sig_\d+"/.test(m),
          )),
    ),
  parallelTools: (requests) =>
    requests.some((r) => readResult(lastMessage(r)) && lastMessage(r).includes("parallel")),
  imageInput: (requests) => requests.some((r) => IMAGE_BLOCK.test(lastMessage(r))),
  imageToolResult: (requests) => requests.some((r) => IMAGE_BLOCK.test(lastMessage(r))),
};

export function usePrefixRandomizedJourney(defaultSeeds: string) {
  const createFixture = useRuntimeProofFixture(afterEach);
  const seeds = (process.env.OPENCLAW_PREFIX_RANDOM_SEEDS ?? defaultSeeds).split(",").map(Number);
  const completed = new Set<number>();
  const matched = new Set<string>();
  let surface: Api | undefined;
  afterAll(() => {
    const overridden =
      process.env.OPENCLAW_PREFIX_RANDOM_SEEDS || process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY;
    if (surface && !overridden && completed.size === seeds.length) {
      const known = SILENT_MERGE_APIS.has(surface) ? [SILENT_MERGE] : [];
      expect(known.filter((owner) => !matched.has(owner))).toEqual([]);
    }
  });
  let assertSetting: string | undefined;
  beforeEach(() => {
    assertSetting = process.env.OPENCLAW_PROMPT_CACHE_ASSERT;
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = "0";
  });
  afterEach(() => {
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = assertSetting;
  });
  const runJourney = async (api: Api, seed: number, { toolSearch = true } = {}) => {
    surface = api;
    const journey = process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY
      ? (process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY.split(",") as TurnKind[])
      : randomJourney(seed);
    const fixture = await createFixture(`openclaw-prefix-random-${api}-${seed}-`, TOKEN, "1");
    const TARGET = `agent:main:prefix-randomized-target-${seed}`;
    const SENDER = `agent:main:prefix-randomized-sender-${seed}`;
    const target: Array<{ step: number; kind: TurnKind; request: WireRequest; model: string }> = [];
    const humanRequests = new Set<WireRequest>();
    let summaries = 0;
    let requestModel = "";
    const seen: string[] = [];
    const unclassified: string[] = [];
    let step = -1;
    let ordinal = 0;
    const script = (request: WireRequest, thinkingEnabled: boolean): Reply => {
      const model = requestModel;
      const latest = lastMessage(request);
      const toolResult = hasToolResult(latest);
      if (latest.includes(CHECKPOINT_INSTRUCTION_MARKER)) {
        return {
          text: checkpointText({
            Done: `- Summary ${++summaries}: the session ran a randomized journey.`,
          }),
        };
      }
      const session = requestSession(request);
      if (!session) {
        unclassified.push("(no session)");
        return { text: "unclassified" };
      }
      if (session === SENDER) {
        return toolResult || !latest.includes("forward a ping")
          ? { text: "REPLY_SKIP" }
          : {
              tool: "sessions_send",
              args: { sessionKey: TARGET, message: "INTER-SESSION ping", timeoutSeconds: 0 },
            };
      }
      if (session !== TARGET) {
        if (!session.startsWith("agent:main:subagent:")) {
          unclassified.push(session);
        }
        return { text: "child-done" };
      }
      target.push({ step, kind: journey[step] ?? "user", request, model });
      if (toolResult) {
        return { text: `acknowledged ${target.length}` };
      }
      const marker = [...latest.matchAll(/STEP-[A-Z-]+/g)].at(-1)?.[0];
      if (marker === "STEP-PARALLEL") {
        return {
          calls: [
            { tool: "read", args: { path: "notes.txt" } },
            { tool: "exec", args: { command: "echo parallel" } },
          ],
        };
      }
      if (marker === "STEP-THINKING-TOOL") {
        return {
          ...(thinkingEnabled ? { thinking: THINKING } : {}),
          calls: [{ tool: "read", args: { path: "notes.txt" } }],
        };
      }
      if (marker === "STEP-TOOL") {
        return { tool: "read", args: { path: "notes.txt" } };
      }
      if (marker === "STEP-IMAGE-TOOL") {
        return { tool: "read", args: { path: "pixel.png" } };
      }
      if (marker === "STEP-EXEC") {
        return { tool: "exec", args: { command: "sleep 1; echo exec-finished", background: true } };
      }
      if (marker === "STEP-SILENT") {
        return { text: "NO_REPLY" };
      }
      if (marker === "STEP-SPAWN") {
        return {
          tool: "sessions_spawn",
          args: { task: "CHILD-TASK reply child-done", expectsCompletionMessage: true },
        };
      }
      return { text: `ok ${target.length}` };
    };
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        requestModel =
          typeof parsed.model === "string"
            ? parsed.model
            : (/\/models?\/([^/:]+)/.exec(decodeURIComponent(request.url ?? ""))?.[1] ?? "");
        const wire = readWireRequest(api, parsed);
        const thinking = parsed.thinking as { type?: string } | undefined;
        const reply = script(wire, Boolean(thinking?.type && thinking.type !== "disabled"));
        const session = /session=(\S+)/.exec(wire.text)?.[1] ?? "?";
        seen.push(`${session} last=${lastMessage(wire).slice(-200)} -> ${JSON.stringify(reply)}`);
        writeReply(api, response, reply, ++ordinal, { listed: toolNames(wire.tools) });
      });
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let chatClient: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    let transportEnv: ReturnType<typeof captureEnv> | undefined;
    try {
      const origin = await listenProofProvider(server);
      const provider = buildFakeProvider(api, origin, { reasoning: true });
      const baseModel = provider.modelRef.split("/").slice(1).join("/");
      const alternateModel = `${baseModel}-alt`;
      const alternate = {
        ...provider,
        providerId: `${provider.providerId}-alt`,
        config: {
          ...provider.config,
          models: [{ ...provider.config.models[0]!, id: alternateModel }],
        },
      };
      const alternateRef = `${alternate.providerId}/${alternateModel}`;
      const runtime = fakeTransportRuntime(api);
      transportEnv = captureEnv([...Object.keys(runtime.env), "OPENCLAW_TEST_FAST"]);
      for (const [key, value] of Object.entries(runtime.env)) {
        setTestEnvValue(key, value);
      }
      setTestEnvValue("OPENCLAW_TEST_FAST", "0");
      deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
      deleteTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR");
      await fs.writeFile(path.join(fixture.workspaceDir, "AGENTS.md"), "# Rules\n- Be brief.\n");
      await fs.writeFile(path.join(fixture.workspaceDir, "notes.txt"), "alpha\nbeta\n");
      await fs.writeFile(
        path.join(fixture.workspaceDir, "pixel.png"),
        Buffer.from(PNG_BASE64, "base64"),
      );
      const cfg = fixture.config(
        provider,
        {
          thinkingDefault: "low",
          compaction: {
            keepRecentTokens: 1,
            memoryFlush: { enabled: false },
          },
        },
        {
          plugins: {
            allow: runtime.pluginId ? [runtime.pluginId] : [],
            entries: runtime.pluginId ? { [runtime.pluginId]: { enabled: true } } : {},
            slots: { memory: "none" },
          },
          tools: {
            codeMode: { enabled: false },
            ...(toolSearch ? {} : { toolSearch: false }),
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
            deny: ["web_fetch"],
          },
        },
      );
      cfg.models!.providers![alternate.providerId] = alternate.config;
      gateway = await startGatewayWithClient({
        cfg,
        configPath: fixture.configPath,
        token: TOKEN,
        clientDisplayName: "prefix-randomized",
      });
      const client = gateway.client;
      if (!toolSearch) {
        chatClient = await connectGatewayClient({
          url: `ws://127.0.0.1:${gateway.port}`,
          token: TOKEN,
          scopes: ["operator.write"],
        });
      }
      const settle = async () => {
        const { drained } = await waitForGatewayActiveWork(20_000);
        let count = -1;
        for (let rounds = 0; count !== seen.length && rounds < 20; rounds++) {
          count = seen.length;
          await new Promise((resolve) => {
            setTimeout(resolve, 1_500);
          });
        }
        return { drained, stable: count === seen.length, seenCount: seen.length };
      };
      const send = async (sessionKey: string, message: string, attachments?: unknown[]) => {
        const before = target.length;
        const started = await (chatClient ?? client).request<{ runId?: string }>("chat.send", {
          sessionKey,
          message,
          deliver: false,
          idempotencyKey: `prefix-random-${api}-${seed}-${++ordinal}`,
          ...(attachments ? { attachments } : {}),
        });
        const waited = await client.request(
          "agent.wait",
          { runId: started.runId, timeoutMs: 60_000 },
          { timeoutMs: 65_000 },
        );
        if (!toolSearch && sessionKey === TARGET) {
          const human = target
            .slice(before)
            .find(({ request }) => isHumanFixtureInput(request, message));
          expect(human, `step ${step} did not reach the provider as a human input`).toBeDefined();
          expect(
            hasAutomationsGuidance(human!.request),
            `step ${step} human input is missing automation guidance`,
          ).toBe(true);
          humanRequests.add(human!.request);
        }
        seen.push(
          `send ${sessionKey} ${message}: ${JSON.stringify(started)} ${JSON.stringify(waited)}`,
        );
        return settle();
      };
      const reached = async (predicate: () => boolean) => {
        const deadline = Date.now() + 60_000;
        while (!predicate()) {
          expect(Date.now(), seen.join("\n")).toBeLessThan(deadline);
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
        }
      };
      const until = async (
        predicate: () => boolean,
        settled: Awaited<ReturnType<typeof settle>>,
      ) => {
        if (settled.drained && settled.stable && settled.seenCount === seen.length && predicate()) {
          const { drained } = await waitForGatewayActiveWork(0);
          if (drained && settled.seenCount === seen.length && predicate()) {
            return;
          }
        }

        await reached(predicate);
        await settle();
      };
      const mergedAdditions = (turn: number, previous: WireRequest, current: WireRequest) =>
        SILENT_MERGE_APIS.has(api) && journey.slice(0, turn).includes("silent")
          ? silentTurnAdditions(previous, current)
          : undefined;
      // This release rebuilds the system prompt on authority changes. Undo only the
      // fixture insertion for this comparison; the next request must pin the new bytes.
      const beforeRefresh = new Map<WireRequest, WireRequest>();
      const expectSystemRefresh = (index: number, marker: string) => {
        const previous = target[index - 1]?.request;
        const { request: current, kind } = target[index]!;
        const entry = kind === "skillAdded" ? JSON.stringify(marker) : marker;
        const line = JSON.stringify(`- ${entry}\n`).slice(1, -1);
        expect(current.system).toContain(line);
        expect(current.text.split(marker)).toHaveLength(2);
        if (previous) {
          expect(previous.text).not.toContain(marker);
          beforeRefresh.set(current, { ...current, system: current.system.replace(line, "") });
        }
      };
      let toolsWidened = false;
      let switched = false;
      try {
        for (step = 0; step < journey.length; step++) {
          const kind = journey[step]!;
          const before = target.length;
          const summariesBefore = summaries;
          switch (kind) {
            case "user":
              await send(TARGET, `TARGET turn ${step}`);
              break;
            case "tool":
              await send(TARGET, `STEP-TOOL ${step}`);
              break;
            case "parallelTools":
              await send(TARGET, `STEP-PARALLEL ${step}`);
              break;
            case "thinkingTool":
              await send(TARGET, `STEP-THINKING-TOOL ${step}`);
              break;
            case "imageInput":
              await send(TARGET, `TARGET image ${step}`, [
                { type: "image", mimeType: "image/png", content: PNG_BASE64 },
              ]);
              break;
            case "imageToolResult":
              await send(TARGET, `STEP-IMAGE-TOOL ${step}`);
              break;
            case "execWake": {
              const settled = await send(TARGET, `STEP-EXEC ${step}`);
              await until(
                () =>
                  target
                    .slice(before)
                    .some((r) => lastMessage(r.request).includes("exec-finished")),
                settled,
              );
              break;
            }
            case "subagent": {
              const settled = await send(TARGET, `STEP-SPAWN ${step}`);
              await until(
                () =>
                  target.slice(before).some((r) => lastMessage(r.request).includes("child-done")),
                settled,
              );
              break;
            }
            case "interSession": {
              const settled = await send(SENDER, `forward a ping ${step}`);
              await until(
                () =>
                  target
                    .slice(before)
                    .some((r) => lastMessage(r.request).includes("INTER-SESSION")),
                settled,
              );
              break;
            }
            case "skillAdded": {
              const skillDir = path.join(fixture.workspaceDir, "skills", `probe-skill-${step}`);
              await fs.mkdir(skillDir, { recursive: true });
              const skillVersion =
                before > 0 ? getSkillsSnapshotVersion(fixture.workspaceDir) : undefined;
              await fs.writeFile(
                path.join(skillDir, "SKILL.md"),
                `---\nname: probe-skill-${step}\ndescription: Probe skill added mid-session.\n---\n\nReply probe.\n`,
              );
              if (skillVersion !== undefined) {
                await reached(() => getSkillsSnapshotVersion(fixture.workspaceDir) > skillVersion);
              }
              await send(TARGET, `TARGET after skill ${step}`);
              expectSystemRefresh(before, `probe-skill-${step}`);
              break;
            }
            case "workspaceEdit":
              await fs.appendFile(
                path.join(fixture.workspaceDir, "AGENTS.md"),
                `- Rule added at step ${step}.\n`,
              );
              await send(TARGET, `TARGET after workspace edit ${step}`);
              expectSystemRefresh(before, `Rule added at step ${step}.`);
              break;
            case "toolsChanged":
              toolsWidened = !toolsWidened;
              await client.request("config.patch", {
                baseHash: (await client.request<{ hash: string }>("config.get", {})).hash,
                raw: JSON.stringify({ tools: { deny: toolsWidened ? [] : ["web_fetch"] } }),
                replacePaths: ["tools.deny"],
              });
              await send(TARGET, `TARGET after tools change ${step}`);
              expect(
                target.slice(before).map(({ request }) => {
                  const names = [...request.text.matchAll(/Deferred tools: ([^\\"]+)/g)].at(
                    -1,
                  )?.[1];
                  return (
                    toolNames(request.tools).includes("web_fetch") ||
                    (names?.split(", ").includes("web_fetch") ?? false)
                  );
                }),
                `step ${step} toolsChanged`,
              ).toEqual([toolsWidened]);
              break;
            case "silent":
              await send(TARGET, `STEP-SILENT ${step}`);
              break;
            case "compaction":
              await client.request("sessions.compact", { key: TARGET }, { timeoutMs: 65_000 });
              await settle();
              await send(TARGET, `TARGET after compaction ${step}`);
              expect(
                target
                  .slice(before)
                  .some(({ request }) => request.text.includes(`Summary ${summaries}:`)) &&
                  summaries > summariesBefore,
                `step ${step} compaction left no new summary`,
              ).toBe(true);
              break;
            case "modelSwitch":
              switched = !switched;
              await client.request("sessions.patch", {
                key: TARGET,
                model: switched ? alternateRef : provider.modelRef,
              });
              await send(TARGET, `TARGET after model switch ${step}`);
              {
                const models = target.slice(before).map(({ model }) => model);
                expect(models.length, `step ${step} modelSwitch sent nothing`).toBeGreaterThan(0);
                expect(new Set(models), `step ${step} modelSwitch`).toEqual(
                  new Set([switched ? alternateModel : baseModel]),
                );
              }
              break;
          }
          const evidence = STEP_EVIDENCE[kind];
          if (evidence) {
            expect(
              evidence(
                target.slice(before).map((entry) => entry.request),
                api,
              ),
              `step ${step} ${kind} did not reach the provider\n${seen.join("\n")}`,
            ).toBe(true);
          }
        }
        const unexpected: Array<{ step: number; kind: TurnKind; change: string }> = [];
        for (let index = 1; index < target.length; index++) {
          const previous = target[index - 1]!;
          const current = target[index]!;
          const firstOfStep = target.findIndex((entry) => entry.step === current.step) === index;
          const automaticInput =
            !toolSearch &&
            !humanRequests.has(current.request) &&
            isAutomaticFixtureInput(current.request, current.kind);
          const humanRestoration =
            humanRequests.has(current.request) &&
            !humanRequests.has(previous.request) &&
            isAutomaticFixtureInput(previous.request, previous.kind);
          const comparable = beforeRefresh.get(current.request) ?? current.request;
          const comparison =
            toolSearch && current.kind === "toolsChanged" && firstOfStep
              ? webFetchDirectoryChange(previous.request, comparable)
              : !toolSearch && (automaticInput || humanRestoration)
                ? automationsGuidanceChange(
                    previous.request,
                    comparable,
                    automaticInput ? "drop" : "restore",
                  )
                : {
                    request: comparable,
                    change: prefixChange(previous.request, comparable),
                  };
          const change =
            !toolSearch && current.kind === "toolsChanged" && firstOfStep
              ? historyChange(previous.request, current.request)
              : comparison.change;
          const rebuild = REBUILD_KINDS.has(current.kind) && firstOfStep;
          const silentMerge = mergedAdditions(current.step, previous.request, comparison.request);
          if (change && !rebuild && silentMerge) {
            matched.add(SILENT_MERGE);
          }
          if (change && !rebuild && !silentMerge) {
            unexpected.push({ step: current.step, kind: current.kind, change });
          }
        }
        process.stdout.write(
          `[prefix-random] ${api} seed=${seed} requests=${target.length} matched=${[...matched].join(",")}\n`,
        );
        expect(unclassified).toEqual([]);
        expect(
          JSON.stringify(unexpected, null, 1),
          `seed=${seed} journey=${journey.join(",")} breaks=${JSON.stringify(unexpected)}`,
        ).toBe("[]");
        completed.add(seed);
      } catch (error) {
        throw new Error(`${String(error)}\n${seen.join("\n")}`, { cause: error });
      }
    } finally {
      try {
        try {
          await chatClient?.stopAndWait();
        } finally {
          await fixture.close(gateway, server, true);
        }
      } finally {
        transportEnv?.restore();
      }
    }
  };
  return { seeds, runJourney };
}
