// Randomized session journeys: a seeded sequence of every turn kind against one fake transport.
// Every provider request in the target session must extend the previous request of its lineage
// byte for byte (system, tools, messages; cache markers ignored), except at the allowed rebuild
// points: compaction and a model switch.
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../src/agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../src/agents/sessions/compaction/checkpoint.test-support.js";
import { connectGatewayClient, startGatewayWithClient } from "../src/gateway/test-helpers.e2e.js";
import { waitForGatewayActiveWork } from "../src/infra/gateway-active-work.js";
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
  withoutTools,
  writeReply,
  type FakeReply as Reply,
  type FakeTransport as Api,
  type WireRequest,
} from "./helpers/fake-model-transports.js";
import { listenProofProvider, useRuntimeProofFixture } from "./runtime-proof.test-support.js";

const TOKEN = "prefix-randomized-token";
// A 1x1 PNG.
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
// Allowed rebuild points: compaction and a model or provider switch. A deliberate tool-policy
// config change may change the tools and the system prompt that lists them (Hermes starts a new
// session for it), but the history must still only grow.
const REBUILD_KINDS = new Set<TurnKind>(["compaction", "modelSwitch"]);

/** First change of the history (messages only) of `current` against `previous`. */
export function historyChange(previous: WireRequest, current: WireRequest): string | undefined {
  return prefixChange(previous, { ...current, system: previous.system, tools: previous.tools });
}

/** Deterministic PRNG (mulberry32), so a failing seed reproduces exactly. */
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

/** A seeded journey of `length` turns that uses every turn kind at least once. */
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
  // A journey starts and ends with an ordinary turn so every rebuild is followed by a request.
  return ["user", ...kinds, "user"];
}

/** First change of `current` against `previous`, or undefined when it extends it. */
function prefixChange(previous: WireRequest, current: WireRequest): string | undefined {
  if (previous.system !== current.system) {
    let at = 0;
    while (previous.system[at] === current.system[at]) {
      at++;
    }
    return `system @${at}: ${previous.system.slice(Math.max(0, at - 80), at + 120)} -> ${current.system.slice(Math.max(0, at - 80), at + 120)}`;
  }
  if (previous.tools !== current.tools) {
    // Gemini groups its declarations under `functionDeclarations`.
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
  // Show the start of both messages (their kind) and the bytes around the first difference.
  const own = previous.messages[message]!;
  const theirs = current.messages[message] ?? "(removed)";
  let at = 0;
  while (own[at] === theirs[at]) {
    at++;
  }
  const around = (text: string) => text.slice(Math.max(0, at - 80), at + 120);
  return `message ${message}: ${own.slice(0, 120)} -> ${theirs.slice(0, 120)} @${at}: ${around(own)} -> ${around(theirs)}`;
}

// Tools added mid-session, per tool surface. The request must equal its predecessor once only these
// tools are taken out, so the known change cannot hide another one. The default surface (Tool
// Search on) lists the same tools from the first request and has no entry.
const KNOWN_TOOL_ADDITIONS: ReadonlyArray<{
  toolSearch: boolean;
  tools: readonly string[];
  owner: string;
}> = [
  // Designed exception: with Tool Search off, each turn lists the tools it builds (see
  // docs/reference/prompt-caching.md#stable-tools-between-turns). After a switch to a second
  // provider, turns started by a subagent completion or an inter-session message list two more
  // tools than user turns do.
  {
    toolSearch: false,
    tools: ["skills_read", "skills_search"],
    owner: "https://github.com/openclaw/openclaw/pull/201710",
  },
];

/** First change of `current` against `previous` that no known tool addition explains. */
export function unknownChange(
  previous: WireRequest,
  current: WireRequest,
  toolSearch: boolean,
  matched?: Set<string>,
): string | undefined {
  let change = prefixChange(previous, current);
  for (const known of KNOWN_TOOL_ADDITIONS.filter((entry) => entry.toolSearch === toolSearch)) {
    const rest = prefixChange(previous, withoutTools(current, known.tools));
    if (change?.startsWith("tools ") && !rest?.startsWith("tools ")) {
      // Only the known tools changed the list; any other change still fails.
      change = rest;
      matched?.add(known.owner);
    }
  }
  return change;
}

// A silent reply is dropped from replay, so the user turns around it merge into one message.
// Bedrock merges every adjacent user pair. This accepted gap has no production impact on our hosts.
const SILENT_MERGE_APIS = new Set<Api>(["bedrock-converse-stream"]);
// The known-break name for that merge.
const SILENT_MERGE = "silent-merge";

/**
 * True when `current` differs from `previous` only by that merge: the first changed message is a
 * user message whose content blocks start with the old ones, the extra blocks are the following
 * old user messages, and every later message is unchanged.
 */
function isSilentTurnMerge(previous: WireRequest, current: WireRequest): boolean {
  if (previous.system !== current.system || previous.tools !== current.tools) {
    return false;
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
    return false;
  }
  if (before.some((block, index) => after[index] !== block)) {
    return false;
  }
  let extra = after.slice(before.length);
  let next = at + 1;
  while (extra.length > 0) {
    const merged = blocks(previous.messages[next]);
    if (!merged || merged.some((block, index) => extra[index] !== block)) {
      // The rest of the extra blocks belong to the new turn; nothing older may follow.
      return next === previous.messages.length;
    }
    extra = extra.slice(merged.length);
    next++;
  }
  return previous.messages
    .slice(next)
    .every((entry, index) => current.messages[at + 1 + index] === entry);
}

// What each tool and image step must deliver to the provider, so a step that silently degrades
// (a failed read, a dropped image) fails even when the prefix stays append-only.
const readResult = (input: string) =>
  hasToolResult(input) && input.includes("alpha") && input.includes("beta");
const IMAGE_BLOCK = /"type":"image"|image_url|input_image|inlineData|"image":\{/;
const THINKING = "Reading the notes first.";
const STEP_EVIDENCE: Partial<Record<TurnKind, (requests: WireRequest[], api: Api) => boolean>> = {
  tool: (requests) => requests.some((r) => readResult(lastMessage(r))),
  // On Anthropic the signed thinking of the tool call must reach the continuation request, which
  // also proves that the request enabled thinking.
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

/** `defaultSeeds` run in CI; OPENCLAW_PREFIX_RANDOM_SEEDS replaces them. */
export function usePrefixRandomizedJourney(defaultSeeds: string) {
  const createFixture = useRuntimeProofFixture(afterEach);
  const seeds = (process.env.OPENCLAW_PREFIX_RANDOM_SEEDS ?? defaultSeeds).split(",").map(Number);
  const completed = new Set<number>();
  // Known breaks matched across this file's seeds. A known break that no seed hits any more has
  // landed: remove its entry.
  const matched = new Set<string>();
  let surface: { api: Api; toolSearch: boolean } | undefined;
  afterAll(() => {
    // Only a full default run proves an entry stale.
    const overridden =
      process.env.OPENCLAW_PREFIX_RANDOM_SEEDS || process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY;
    if (surface && !overridden && completed.size === seeds.length) {
      const known = [
        ...KNOWN_TOOL_ADDITIONS.filter((entry) => entry.toolSearch === surface!.toolSearch).map(
          (entry) => entry.owner,
        ),
        ...(SILENT_MERGE_APIS.has(surface.api) ? [SILENT_MERGE] : []),
      ];
      expect(known.filter((owner) => !matched.has(owner))).toEqual([]);
    }
  });
  let assertSetting: string | undefined;
  beforeEach(() => {
    // The wire check reports every break; the in-process assertion would stop at the first.
    assertSetting = process.env.OPENCLAW_PROMPT_CACHE_ASSERT;
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = "0";
  });
  afterEach(() => {
    process.env.OPENCLAW_PROMPT_CACHE_ASSERT = assertSetting;
  });
  /** `toolSearch: false` runs the opt-out surface; the default surface lists tools through it. */
  const runJourney = async (api: Api, seed: number, { toolSearch = true } = {}) => {
    surface = { api, toolSearch };
    const journey = process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY
      ? (process.env.OPENCLAW_PREFIX_RANDOM_JOURNEY.split(",") as TurnKind[])
      : randomJourney(seed);
    const fixture = await createFixture(`openclaw-prefix-random-${api}-${seed}-`, TOKEN, "1");
    // Seeds in one file share a process, and the subagent registry keeps runs in memory by
    // session key past the Gateway that wrote them. Shared keys made the next seed's first turn
    // load a retained child from the previous state dir and fail ("Retained subagent payload is
    // unavailable"), so each seed gets its own sessions.
    const TARGET = `agent:main:prefix-randomized-target-${seed}`;
    const SENDER = `agent:main:prefix-randomized-sender-${seed}`;
    // Target requests in order, each tagged with the step that sent it.
    const target: Array<{ step: number; kind: TurnKind; request: WireRequest; model: string }> = [];
    // Numbered so a rebuild excuse can require the newest summary, not an older one.
    let summaries = 0;
    // The model id a request names: in the body, or in the URL (Gemini, Bedrock).
    let requestModel = "";
    const seen: string[] = [];
    // Sessions the journey does not expect; every request must belong to a known lineage.
    const unclassified: string[] = [];
    let step = -1;
    let ordinal = 0;
    const script = (request: WireRequest, thinkingEnabled: boolean): Reply => {
      const model = requestModel;
      const latest = lastMessage(request);
      const toolResult = hasToolResult(latest);
      // Warm and cold checkpoint requests carry the session's own prompt; the one checkpoint
      // instruction, never replayed, marks them.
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
        // A spawned child answers its task once; the journey checks only that it settles back.
        if (!session.startsWith("agent:main:subagent:")) {
          unclassified.push(session);
        }
        return { text: "child-done" };
      }
      target.push({ step, kind: journey[step] ?? "user", request, model });
      if (toolResult) {
        return { text: `acknowledged ${target.length}` };
      }
      // The newest step marker: a silent reply is not replayed on main, so the turn after it
      // also carries the earlier turn's marker.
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
        // A model returns signed thinking only when the request enables it.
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
      // A second provider on the same transport for the provider-switch step.
      // Its own model id, so a request shows which provider served it.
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
      transportEnv = captureEnv(Object.keys(runtime.env));
      for (const [key, value] of Object.entries(runtime.env)) {
        setTestEnvValue(key, value);
      }
      // Bundled plugins load for the transport plugin.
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
            // The default surface leaves Tool Search on.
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
      // With Tool Search off the admin's automation management fields are intentionally absent
      // on internal turns. Compare ordinary chat turns; keep admin for fixture control only.
      if (!toolSearch) {
        chatClient = await connectGatewayClient({
          url: `ws://127.0.0.1:${gateway.port}`,
          token: TOKEN,
          scopes: ["operator.write"],
        });
      }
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
      const send = async (sessionKey: string, message: string, attachments?: unknown[]) => {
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
        seen.push(
          `send ${sessionKey} ${message}: ${JSON.stringify(started)} ${JSON.stringify(waited)}`,
        );
        await settle();
      };
      const until = async (predicate: () => boolean) => {
        const deadline = Date.now() + 60_000;
        while (!predicate()) {
          expect(Date.now(), seen.join("\n")).toBeLessThan(deadline);
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
        }
        await settle();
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
            case "execWake":
              await send(TARGET, `STEP-EXEC ${step}`);
              await until(() =>
                target.slice(before).some((r) => lastMessage(r.request).includes("exec-finished")),
              );
              break;
            case "subagent":
              await send(TARGET, `STEP-SPAWN ${step}`);
              await until(() =>
                target.slice(before).some((r) => lastMessage(r.request).includes("child-done")),
              );
              break;
            case "interSession":
              await send(SENDER, `forward a ping ${step}`);
              await until(() =>
                target.slice(before).some((r) => lastMessage(r.request).includes("INTER-SESSION")),
              );
              break;
            case "skillAdded": {
              const skillDir = path.join(fixture.workspaceDir, "skills", `probe-skill-${step}`);
              await fs.mkdir(skillDir, { recursive: true });
              await fs.writeFile(
                path.join(skillDir, "SKILL.md"),
                `---\nname: probe-skill-${step}\ndescription: Probe skill added mid-session.\n---\n\nReply probe.\n`,
              );
              await send(TARGET, `TARGET after skill ${step}`);
              break;
            }
            case "workspaceEdit":
              await fs.appendFile(
                path.join(fixture.workspaceDir, "AGENTS.md"),
                `- Rule added at step ${step}.\n`,
              );
              await send(TARGET, `TARGET after workspace edit ${step}`);
              break;
            case "toolsChanged":
              toolsWidened = !toolsWidened;
              // config.patch answers once the active Gateway has applied the change.
              await client.request("config.patch", {
                baseHash: (await client.request<{ hash: string }>("config.get", {})).hash,
                raw: JSON.stringify({ tools: { deny: toolsWidened ? [] : ["web_fetch"] } }),
                replacePaths: ["tools.deny"],
              });
              await send(TARGET, `TARGET after tools change ${step}`);
              // The new tool policy reaches the provider.
              expect(
                target
                  .slice(before)
                  // Tool Search lists a deferred tool in its directory; a later directory arrives
                  // as a prompt update, so the newest one counts.
                  .map(({ request }) => {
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
              // The rebuild excuse needs a real compaction: the next turn carries its new summary.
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
              // The rebuild excuse needs a real switch: the next turn comes from the selected model.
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
        // Each request is compared with the previous request of the same session; the first
        // request of each rebuild step may start a new prefix.
        const unexpected: Array<{ step: number; kind: TurnKind; change: string }> = [];
        for (let index = 1; index < target.length; index++) {
          const previous = target[index - 1]!;
          const current = target[index]!;
          const firstOfStep = target.findIndex((entry) => entry.step === current.step) === index;
          const change =
            // On the opt-out surface a policy change rewrites the tool list; with Tool Search on,
            // the change arrives as an appended directory and the prefix must still only grow.
            !toolSearch && current.kind === "toolsChanged" && firstOfStep
              ? historyChange(previous.request, current.request)
              : unknownChange(
                  previous.request,
                  current.request,
                  toolSearch,
                  REBUILD_KINDS.has(current.kind) && firstOfStep ? undefined : matched,
                );
          const rebuild = REBUILD_KINDS.has(current.kind) && firstOfStep;
          const silentMerge =
            SILENT_MERGE_APIS.has(api) &&
            journey.slice(0, current.step).includes("silent") &&
            isSilentTurnMerge(previous.request, current.request);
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
        await chatClient?.stopAndWait();
      } finally {
        await fixture.close(gateway, server, true);
      }
      transportEnv?.restore();
    }
  };
  return { seeds, runJourney };
}
