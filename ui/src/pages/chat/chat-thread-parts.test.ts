import { beforeAll, describe, expect, it, vi } from "vitest";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import { projectAutomationCreationCards } from "./chat-automation-creation-projection.ts";
import type { BuildChatItemsProps } from "./chat-thread-build.ts";
import * as incremental from "./chat-thread-incremental.ts";
import { createPrependCorpus } from "./chat-thread-prepend-corpus.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import {
  projectTranscriptChain,
  projectTranscriptIndex,
} from "./components/chat-transcript-message-index.ts";
import { loadNoticeContent } from "./system-notice-kinds.ts";

type Message = Record<string, unknown>;

const FULL = "full-builds";
const rebuilt = vi.fn();
const livePages = vi.fn();

beforeAll(async () => {
  await loadNoticeContent();
  const { updateChatItems } = incremental;
  vi.spyOn(incremental, "updateChatItems").mockImplementation((previous, input, ...rest) => {
    if (input.paneId === FULL) {
      return null;
    }
    const result = updateChatItems(previous, input, ...rest);
    rebuilt(Boolean(result));
    const added = input.messages.length - previous.input.messages.length;
    if (input.runActive && added > 0 && input.messages[added] === previous.input.messages[0]) {
      livePages(Boolean(result));
    }
    return result;
  });
});

const SESSION = "agent:main:dashboard:latest-turns";

const CORPUS_RUNS = Array.from({ length: 40 }, (_, turn) => `run-${turn}`);

function project(input: BuildChatItemsProps) {
  const items = buildCachedChatItems(input);
  const full = projectTranscriptChain(items, {
    ...input,
    runWorking: input.runWorking === true,
    searchActive: false,
    activeRunId: input.runActive ? input.runId : null,
    activeRunIds: input.runActive && input.messages.length % 4 === 0 ? CORPUS_RUNS : [],
    session: { key: input.sessionKey, lastRunId: "live-0", status: "done" } as never,
  });
  const { parts: _parts, ...chain } = full;
  return {
    items,
    chain,
    index: projectTranscriptIndex(full, new Map(), { assistantName: "Molty" } as never),
  };
}

const snapshot = (input: BuildChatItemsProps) =>
  JSON.stringify(project(input), (_key, value: unknown) =>
    value instanceof Map || value instanceof Set
      ? [...value].map((entry) => JSON.stringify(entry)).toSorted()
      : value,
  );

function random(seed: number) {
  let state = seed + 1;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

const collisions = [
  undefined,
  "id",
  "prompt",
  "reply",
  "canvas",
  "model",
  "person",
  "divider",
] as const;

const completion = (child: string) => ({
  phase: "commentary",
  content: [{ type: "subagent_completion" }],
  subagentCompletions: [
    { runId: child, sessionKey: "agent:main:subagent:worker", label: "Worker" },
  ],
});

const fallback = (toModel: string) => ({
  content: "",
  openclawDeliveryMirror: { kind: "model-fallback", runId: "f", fromModel: "gpt-c", toModel },
});

/** One long reply over a saved conversation, as the Gateway delivers it. */
function* conversation(seed: number, count: number): Generator<BuildChatItemsProps> {
  const next = random(seed);
  const collision = collisions[seed % collisions.length];
  const corpus = createPrependCorpus(count, {
    seed,
    solo: seed % 3 !== 0,
    edges: seed % 2 === 0,
    collision,
  });
  const hazards = new Set([12 + (seed % 14), 12 + (Math.floor(seed / 14) % 14)]);
  const at = (offset: number) => corpus[Math.floor(count / 2) + offset]!;
  for (const [offset, extra] of [completion("early"), fallback("gpt-b")].entries()) {
    if (!hazards.has(offset ? 15 : 17)) {
      continue;
    }
    Object.assign(at(offset * 5), {
      role: "assistant",
      toolCallId: undefined,
      toolName: undefined,
      ...extra,
    });
  }
  let from = Math.floor(count / 3);
  let seq = 1_000_000;
  let run = 0;
  let calls = 0;
  let saved: Message[] = [];
  let tools: Message[] = [];
  let queue: NonNullable<BuildChatItemsProps["queue"]> = [];
  let stream: string | null = null;
  let notices: NonNullable<BuildChatItemsProps["guardianNotices"]> = [];
  let segments: BuildChatItemsProps["streamSegments"] = [];
  let transcript: Message[] = [];
  const messages = () => {
    const current = [...corpus.slice(from), ...saved];
    const changed =
      current.length !== transcript.length ||
      current.some((message, index) => message !== transcript[index]);
    return (transcript = changed ? current : transcript);
  };
  const runId = () => `live-${run}`;
  const save = (
    role: string,
    content: unknown,
    { meta, ...extra }: Message & { meta?: Message } = {},
    owner = runId(),
  ) => {
    seq += 1;
    saved = [
      ...saved,
      {
        role,
        content,
        timestamp: seq,
        ...extra,
        __openclaw: {
          id: `s-${seq}`,
          seq,
          ...(role === "user" ? { idempotencyKey: `${runId()}:user` } : { runId: owner }),
          ...meta,
        },
      },
    ];
  };
  const input = (): BuildChatItemsProps => ({
    paneId: "latest-turns",
    sessionKey: SESSION,
    messages: messages(),
    toolMessages: tools,
    streamSegments: segments,
    stream,
    streamStartedAt: 1_000_000,
    runId: runId(),
    runWorking: true,
    runActive: true,
    showToolCalls: true,
    queue,
    guardianNotices: notices,
    projectAutomations: projectAutomationCreationCards,
  });
  const page = () => {
    from = Math.max(0, from - 1 - next(20));
  };
  for (let read = 0; read < 3; read += 1) {
    yield { ...input(), runId: null, runWorking: false, runActive: false };
    page();
  }
  save("user", "Start the work");
  yield input();
  for (let step = 0; step < 60; step += 1) {
    const drawn = next(26);
    const action = drawn < 12 || hazards.has(drawn) ? drawn : next(12);
    if (action < 3) {
      calls += 1;
      const id = `live-call-${calls}`;
      segments = segments.concat({
        text: `Step ${calls}.`,
        ts: seq,
        runId: runId(),
        toolCallId: id,
        itemId: `item-${calls}`,
      });
      tools = tools.concat({
        role: "assistant",
        runId: runId(),
        toolCallId: id,
        timestamp: ++seq,
        __openclawToolStreamLive: true,
        content: [{ type: "toolcall", id, name: "read", arguments: { path: `f-${calls}` } }],
      });
    } else if (action < 5 && tools.length > 0) {
      const index = next(tools.length);
      const tool = tools[index]!;
      const call = (tool.content as Message[])[0]!;
      tools = tools.with(index, {
        ...tool,
        __openclawToolStreamResultReceived: true,
        content: [call, { type: "toolresult", id: call.id, name: "read", text: `ok ${step}` }],
      });
    } else if (action < 7 && tools.length > 0) {
      const [tool, ...rest] = tools;
      const id = String(tool!.toolCallId);
      save(
        "assistant",
        [
          { type: "text", text: `Step ${id}.` },
          { type: "toolCall", id, name: "read", arguments: {} },
        ],
        { stopReason: "toolUse" },
      );
      save("toolResult", `ok ${step}`, { toolCallId: id, toolName: "read" });
      tools = rest;
      segments = segments.filter((segment) => segment.toolCallId !== id);
    } else if (action === 7) {
      stream = stream ? `${stream} more` : "Writing";
    } else if (action === 8) {
      queue = queue.length
        ? []
        : [
            {
              id: `queued-${step}`,
              text: "Follow-up",
              createdAt: seq,
              sendState: "waiting-reconnect",
              sendSubmittedAtMs: seq,
              sendAttempts: 1,
            },
          ];
    } else if (action === 9 && from > 0) {
      page();
    } else if (action === 10) {
      stream = null;
      tools = [];
      segments = [];
      save("assistant", `Answer ${run}`, { stopReason: "stop" });
      run += 1;
      yield { ...input(), runId: null, runWorking: false, runActive: false };
      save("user", `Next request ${run}`);
    } else if (action === 11) {
      stream = null;
    } else if (action === 12) {
      const earlier = next(run + 1);
      save("assistant", `Late output ${step}`, { stopReason: "stop" }, `live-${earlier}`);
    } else if (action === 13) {
      const id = `late-call-${step}`;
      const content = [{ type: "toolcall", id, name: "read", arguments: { path: id } }];
      const owner = next(2) ? `run-${next(40)}` : `live-${next(run + 1)}`;
      const timestamp = next(2) ? ++seq : next(4000);
      tools = tools.concat({
        role: "assistant",
        runId: owner,
        toolCallId: id,
        timestamp,
        content,
        __openclawToolStreamLive: true,
      });
    } else if (action === 14) {
      notices = notices.length
        ? []
        : [
            {
              key: `notice-${step}`,
              runId: `live-${next(run + 1)}`,
              timestamp: next(2) ? seq : next(4000),
              kind: "approved",
            },
          ];
    } else if (action === 15) {
      save("assistant", "", fallback(next(2) ? "gpt-a" : "gpt-b"));
    } else if (action === 16) {
      const provider = "openai";
      const model = next(2) ? "gpt-a" : "gpt-b";
      run += 1;
      save("user", `With ${model}`, { meta: { modelSelection: { provider, model } } });
    } else if (action === 17) {
      save("assistant", "", completion(next(2) ? "early" : `late-${step}`));
    } else if (action === 18) {
      run += 1;
      const sender = next(2) ? "bob" : "carol";
      save("user", "From someone else", { meta: { senderId: sender, senderName: sender } });
    } else if (action === 19) {
      save("system", "", { meta: { id: undefined, kind: next(2) ? "compaction" : "reset" } });
    } else if (action === 20) {
      const { __openclaw: source } = corpus[next(corpus.length)] as { __openclaw?: Message };
      save("assistant", "Seen before", { meta: { id: source?.id } });
    } else if (action === 21) {
      save("assistant", "Without an identity", { meta: { id: undefined, seq: undefined } });
    } else if (action === 22) {
      const type = next(2) ? "automation_creation_plan" : "automation_creation_result";
      const slot = { slotId: "weekly", name: "Weekly", status: "created", jobId: "job" };
      save("assistant", [{ type, planId: "plan", slots: [slot], ...slot }], {
        provider: "openclaw",
        model: "gateway-injected",
      });
    } else if (action === 25) {
      const index = from + next(corpus.length - from);
      if (next(2)) {
        corpus.splice(index, 1);
      } else {
        corpus[index] = { ...corpus[index], content: `Rewritten ${step}` };
      }
    } else if (action === 23) {
      notices = [
        { key: `notice-${step}`, runId: `run-${next(40)}`, timestamp: seq, kind: "approved" },
      ];
    } else {
      const viewId = `cv_${next(3) * 8 + 3}`;
      const preview = {
        kind: "canvas",
        view: {
          backend: "canvas",
          id: viewId,
          url: `/__openclaw__/canvas/documents/${viewId}/index.html`,
        },
        presentation: { target: "assistant_message" },
      };
      save("toolResult", JSON.stringify(preview), {
        toolCallId: `canvas-${step}`,
        toolName: "canvas_render",
      });
    }
    yield input();
  }
}

const message = (seq: number, role: string, content: unknown, extra: Message = {}) => ({
  role,
  content,
  timestamp: seq,
  ...extra,
  __openclaw: { id: `m-${seq}`, seq },
});

const canvas = JSON.stringify({
  kind: "canvas",
  view: { backend: "canvas", id: "cv_chart", url: "/__openclaw__/canvas/chart" },
  presentation: { target: "assistant_message" },
});

const installer = { provider: "openclaw", model: "gateway-injected" };
const slot = { slotId: "weekly", name: "Weekly" };
const plan = (seq: number) =>
  message(
    seq,
    "assistant",
    [{ type: "automation_creation_plan", planId: "plan", slots: [slot] }],
    installer,
  );
const created = (seq: number) =>
  message(
    seq,
    "assistant",
    [
      {
        type: "automation_creation_result",
        planId: "plan",
        slotId: slot.slotId,
        status: "created",
        jobId: "job",
      },
    ],
    installer,
  );

const turns = (extra: (turn: number) => Message[]): Message[] =>
  Array.from({ length: 8 }, (_, turn) => [
    message(turn * 10 + 2, "user", `Question ${turn}`),
    ...extra(turn),
    message(turn * 10 + 5, "assistant", `Answer ${turn}`),
  ]).flat();

function working(saved: Message[]): Message[][] {
  const asked = [...saved, message(101, "user", "Start the work")];
  const replied = [...asked, message(102, "assistant", "Working")];
  return [saved, asked, replied, [...replied, message(103, "assistant", "Still working")]];
}

/** The last event must reach a transcript that already reuses its settled turns. */
async function expectFullBuilds(
  events: Message[][],
  settings: (step: number) => Partial<BuildChatItemsProps> = () => ({}),
) {
  resetChatThreadState();
  for (const [step, messages] of events.entries()) {
    const input: BuildChatItemsProps = {
      paneId: "latest-turns",
      sessionKey: SESSION,
      messages,
      toolMessages: [],
      streamSegments: [],
      stream: null,
      streamStartedAt: 1_000_000,
      runId: "live-0",
      runWorking: true,
      runActive: true,
      showToolCalls: true,
      projectAutomations: projectAutomationCreationCards,
      ...settings(step),
    };
    if (step === events.length - 1) {
      expect(rebuilt).toHaveBeenLastCalledWith(true);
    }
    const actual = snapshot(input);
    const full = snapshot({ ...input, paneId: FULL, sessionKey: SESSION + FULL });
    expect(JSON.parse(actual)).toEqual(JSON.parse(full.replaceAll(SESSION + FULL, SESSION)));
    await vi.dynamicImportSettled();
  }
}

describe("latest turns", () => {
  it.each([24, 90, 200])("matches a full build at every event over %i messages", async (count) => {
    rebuilt.mockClear();
    livePages.mockClear();
    for (let seed = 0; seed < 12; seed += 1) {
      resetChatThreadState();
      let step = 0;
      for (const input of conversation(seed, count)) {
        const actual = snapshot({ ...input });
        const full = snapshot({ ...input, paneId: FULL, sessionKey: SESSION + FULL });
        const expected = full.replaceAll(SESSION + FULL, SESSION);
        if (actual !== expected) {
          expect(JSON.parse(actual), `seed ${seed}, event ${step}`).toEqual(JSON.parse(expected));
        }
        await vi.dynamicImportSettled();
        step += 1;
      }
    }
    expect(rebuilt.mock.calls.filter(([reused]) => reused).length).toBeGreaterThan(
      rebuilt.mock.calls.length / 2,
    );
    if (count > 24) {
      expect(livePages.mock.calls.filter(([reused]) => reused).length).toBeGreaterThan(0);
    }
  });

  it.each(["automation", "canvas"])("keeps a repeated %s where it first appeared", async (kind) => {
    const repeated = (seq: number, first: boolean) =>
      kind === "canvas"
        ? message(seq, "toolResult", canvas, { toolCallId: "chart", toolName: "canvas_render" })
        : first
          ? plan(seq)
          : created(seq);
    const saved = turns((turn) => (turn === 1 ? [repeated(turn * 10 + 3, true)] : []));
    const events = working(saved);
    await expectFullBuilds([...events, [...events.at(-1)!, repeated(104, false)]]);
  });

  it("adds the automations of settled turns once their projection has loaded", async () => {
    const saved = turns((turn) => (turn === 1 ? [plan(13), created(14)] : []));
    const events = working(saved);
    await expectFullBuilds([...events, events.at(-1)!], (step) =>
      step < events.length ? { projectAutomations: undefined } : {},
    );
  });

  it("keeps a permission request answered once its receipt has settled", async () => {
    const permissionMissing = readNodePermissionRequest({
      nodeId: "mac",
      command: "screen.capture",
      capabilities: ["screenRecording"],
      state: "denied",
    });
    const receipt = { toolCallId: "capture", toolName: "nodes", details: { permissionMissing } };
    const saved = turns((turn) => (turn === 1 ? [message(13, "toolResult", "No", receipt)] : []));
    const events = working(saved);
    const notice = { key: "ask", runId: "live-0", timestamp: 104, kind: "warning" as const };
    await expectFullBuilds([...events, events.at(-1)!], (step) =>
      step < events.length ? {} : { guardianNotices: [{ ...notice, permissionMissing }] },
    );
  });

  it("keeps a sent correction with the settled turn it answers", async () => {
    const saved = turns(() => []);
    const events = working(saved.with(2, { ...saved[2]!, idempotencyKey: "run-1:user" }));
    const correction: NonNullable<BuildChatItemsProps["queue"]>[number] = {
      id: "correction",
      text: "Use the other file",
      createdAt: 104,
      sendRunId: "correction",
      sendState: "sending",
      sendAttempts: 1,
      displayTargetRunId: "run-1",
      waitingForInjection: true,
    };
    await expectFullBuilds([...events, events.at(-1)!], (step) => ({
      runId: null,
      runWorking: false,
      queue: step < events.length ? [] : [correction],
    }));
  });

  it("resolves an automation declared in an older page while the agent works", async () => {
    const saved = turns((turn) => (turn === 7 ? [created(turn * 10 + 3)] : []));
    const events = working(saved);
    await expectFullBuilds([...events, [plan(1), ...events.at(-1)!]]);
  });
});
