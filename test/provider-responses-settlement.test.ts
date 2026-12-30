import { setImmediate as nextTurn } from "node:timers/promises";
import { providerRequestObservation, providerSnapshotText } from "@openclaw/ai/internal/shared";
import type { AssistantHistoryMessage, AssistantMessageEvent, ToolCall } from "@openclaw/llm-core";
import {
  copyAssistantEventTimes,
  createAssistantMessageEventStream,
  getAssistantEventTimes,
  recordAssistantEventSnapshot,
  setStreamTimingInterest,
} from "@openclaw/llm-core/event-stream";
import { APIConnectionError, APIError, APIUserAbortError } from "openai/core/error";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  bedrockModel,
  mockStream,
  startEvent,
  streamBedrockForTest,
} from "../extensions/amazon-bedrock/test-api.js";
import {
  installRealOtelSdkTestHarness,
  startOtelService,
} from "../extensions/diagnostics-otel/test-api.js";
import { streamAgentResponse } from "../packages/agent-core/src/agent-stream-response.js";
import { configureAiTransportHost, getAiTransportHost } from "../packages/ai/src/host.js";
import { anthropicModel } from "../packages/ai/src/provider-transport-parity.test-support.js";
import { streamAnthropic } from "../packages/ai/src/providers/anthropic.js";
import { streamGoogleInteractions } from "../packages/ai/src/providers/google-interactions.js";
import { consumeGoogleGenerateContentStream } from "../packages/ai/src/providers/google-stream.js";
import { streamMistral } from "../packages/ai/src/providers/mistral.js";
import { finalizeOpenAICompletionsToolCalls } from "../packages/ai/src/providers/openai-completions-tool-calls.js";
import { createAnthropicMessagesTransportStreamFn } from "../packages/ai/src/transports/anthropic-transport-stream.js";
import { processCompletionsStream } from "../packages/ai/src/transports/openai-completions-stream.js";
import { createOpenAICompletionsTransportStreamFn } from "../packages/ai/src/transports/openai-completions-transport.js";
import {
  createAssistantOutput,
  makeCompletionsChunk,
  makeCompletionsModel,
  createDeepSeekCompletionsModel,
  makeCompletionsToolDelta,
  openRouterModel,
} from "../packages/ai/src/transports/openai-completions.test-support.js";
import { processResponsesStream } from "../packages/ai/src/transports/openai-responses-stream-internal.js";
import {
  failTransportStream,
  finalizeTransportStream,
} from "../packages/ai/src/transports/transport-stream-shared.js";
import { onLlmRequestActivity } from "../packages/ai/src/utils/llm-request-activity.js";
import { wrapStreamFnTrimToolCallNames } from "../src/agents/embedded-agent-runner/run/attempt-tool-call-stream-normalization.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "../src/agents/embedded-agent-runner/run/attempt-tool-call-text-promotion.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../src/agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { wrapStreamFnTextTransforms } from "../src/agents/plugin-text-transforms.js";
import { buildGuardedModelFetch } from "../src/agents/provider-transport-fetch.js";
import type { StreamFn } from "../src/agents/runtime/index.js";
import { makeAssistantMessageFixture } from "../src/agents/test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../src/agents/test-helpers/provider-model-fixture.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../src/infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../src/infra/diagnostic-trace-context.js";
import { createOpenCodeResponsesStreamWrapper } from "../src/llm/providers/stream-wrappers/opencode-responses.js";
import { createPlainTextToolCallCompatWrapper } from "../src/plugin-sdk/provider-stream-shared.js";

const start = 1_800_000_000_000;

function producerClock() {
  return vi.spyOn(Date, "now").mockReturnValue(start);
}

function callContext(
  model: Pick<Parameters<StreamFn>[0], "provider" | "id" | "api">,
  runId: string,
  callId = runId,
) {
  return {
    runId,
    provider: model.provider,
    model: model.id,
    api: model.api,
    trace: createDiagnosticTraceContext(),
    nextCallId: () => callId,
  };
}

const sdk = installRealOtelSdkTestHarness();
let enabled: boolean;
beforeEach(async () => {
  enabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  await startOtelService({ traces: true, captureModelServerAddress: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  setDiagnosticsEnabledForProcess(enabled);
});

const shared = [
  { outcome: "retained", raw: "draft", id: "m", bound: 20 },
  { outcome: "replaced same ID", raw: "final", id: "m", bound: 100 },
  { outcome: "replaced different ID", raw: "draft", id: "other", bound: 100 },
  { outcome: "omitted", raw: "", id: "m", live: true },
  { outcome: "omitted without live output", raw: "", id: "m" },
  { outcome: "later part retained", raw: "later", id: "m", later: true, bound: 70 },
  { outcome: "later part replaced", raw: "final", id: "m", later: true, bound: 100 },
] as const;
const erase = { from: "draft", to: "" };
const recreate = { from: "placeholder", to: "draft" };
const textCases = [
  ...[
    { name: "whole block", to: "  ", live: true },
    { name: "blank only", to: "\t\n", live: false },
    { name: "before visible suffix", to: "  ", live: true, suffix: "answer" },
    { name: "before later snapshot", to: "  ", live: false, suffix: "answer", bound: 100 },
    { name: "visible inside padding", to: "  x  ", live: true, bound: 20 },
    { name: "raw whitespace", initial: "  ", to: "  ", live: true },
    { name: "whitespace becomes visible", initial: "  ", to: "x", live: true, bound: 20 },
  ].map(({ name, to, live, suffix = "", bound, initial = "draft" }) => ({
    outcome: "snapshot visibility / " + name,
    initial,
    raw: initial + suffix,
    visible: to + suffix,
    id: "m",
    transforms: initial === to ? [] : [{ from: initial, to }],
    live,
    bound,
  })),
  ...["Draft: ", "Draft: obsolete"].map((initial) => ({
    outcome: "same-index revision after " + initial.trim(),
    initial,
    revision: "Draft: answer",
    later: true,
    raw: "answer",
    id: "m",
    bound: 70,
    transforms: [{ from: "Draft: ", to: "" }],
  })),
  ...["$&", "$1", "$<seed>"].flatMap((token) =>
    [true, false].map((leading) => ({
      outcome: "prefix copy " + (leading ? "before " : "after ") + token,
      raw: "xdraft",
      id: "m",
      bound: 20,
      live: true,
      visible: leading ? "xxdraft" : "xdraftx",
      transforms: [{ from: /(?<seed>draft)/, to: leading ? "$`" + token : token + "$`" }],
      measure: true,
    })),
  ),
  ...[
    { kind: "whole", from: /draft/, to: "$&$'" },
    { kind: "numbered", from: /(draft)/, to: "$1$'" },
    { kind: "named", from: /(?<seed>draft)/, to: "$<seed>$'" },
  ].map(({ kind, from, to }) => ({
    outcome: "mixed substitution retains " + kind + " match before copied suffix",
    raw: "draftanswer",
    id: "m",
    bound: 20,
    live: true,
    visible: "draftansweranswer",
    transforms: [{ from, to }],
    measure: true,
  })),
  {
    outcome: "substitution copies later suffix instead of the seed",
    raw: "draftanswer",
    id: "m",
    bound: 100,
    visible: "answeranswer",
    transforms: [{ from: /draft/, to: "$'" }],
    measure: true,
  },
  {
    outcome: "insertion at the source end survives later deletion",
    raw: "draft",
    id: "m",
    bound: 20,
    visible: "!",
    live: true,
    transforms: [{ from: /(?<=draft)$/, to: "!" }, erase],
    measure: true,
  },
  {
    outcome: "erased replacement clears ambiguous source",
    raw: "draftdraftanswer",
    id: "m",
    visible: "answer",
    live: true,
    transforms: [
      { from: /draftdraft/, to: "X" },
      { from: /X/, to: "" },
    ],
    measure: true,
  },
  ...[
    { outcome: "whole match suffix", from: /answer/, to: "$&!", visible: "draftdraftanswer!" },
    { outcome: "captured suffix", from: /(answer)/, to: "[$1]", visible: "draftdraft[answer]" },
    {
      outcome: "named suffix",
      from: /(?<word>answer)/,
      to: "$<word>.",
      visible: "draftdraftanswer.",
    },
    { outcome: "escaped dollar", from: /answer/, to: "$$", visible: "draftdraft$" },
  ].map(({ outcome, from, to, visible }) => ({
    outcome: "substitution before live reasoning: " + outcome,
    raw: "draftdraftanswer",
    id: "m",
    bound: 20,
    visible,
    live: true,
    transforms: [{ from, to }],
    measure: true,
  })),
  {
    outcome: "reordered captures spanning seed and suffix bound live reasoning",
    raw: "draftdraftanswer",
    id: "m",
    bound: 60,
    live: true,
    visible: "answerdraft",
    transforms: [{ from: /(draft)draft(answer)/, to: "$2$1" }],
    measure: true,
  },
  {
    outcome: "captured suffix after hidden copies leaves live reasoning first",
    raw: "draftdraftanswer",
    id: "m",
    live: true,
    visible: "answer!",
    transforms: [
      { from: /draft/g, to: "" },
      { from: /answer/, to: "$&!" },
    ],
  },
  ...[16, 2048].map((copies) => ({
    outcome: `removed repeated seed (${copies} copies)`,
    raw: "x".repeat(copies) + "answer",
    initial: "x",
    id: "m",
    bound: 100,
    visible: "answer",
    transforms: [{ from: /x/g, to: "" }],
    measure: true,
  })),
  ...[3, 2048].map((copies) => ({
    outcome: `later copy after ${copies} hidden copies`,
    raw: "draft:".repeat(copies) + "draft answer" + (copies > 3 ? "draft:".repeat(copies) : ""),
    id: "m",
    bound: 100,
    visible: "draft answer",
    transforms: [{ from: /draft:/g, to: "" }],
    measure: true,
  })),
  {
    outcome: "repeated seed survives unmatched capture after deletion",
    raw: "draft draft!",
    id: "m",
    bound: 20,
    visible: "draft draft",
    transforms: [
      { from: "!", to: "" },
      { from: /other(.*)/, to: "$1" },
    ],
  },
  {
    outcome: "repeated seed survives suffix insertion",
    raw: "draft draft",
    id: "m",
    bound: 20,
    visible: "draft draft.",
    transforms: [{ from: /$/, to: "." }],
  },
  {
    outcome: "second seed occurrence first appears at settlement",
    raw: "draftdraftanswer",
    id: "m",
    bound: 100,
    visible: "draftanswer",
    transforms: [{ from: /draft/, to: "" }],
  },
  ...[false, true].flatMap((removeFirst) =>
    [false, true].map((live) => ({
      outcome:
        "cumulative duplicate " +
        (removeFirst ? "remove seed" : "keep seed") +
        " live=" +
        String(live),
      initial: "A",
      raw: "AA",
      id: "m",
      live,
      bound: removeFirst ? (live ? undefined : 100) : 20,
      visible: "A",
      transforms: [{ from: removeFirst ? "A" : /A$/u, to: "" }],
      measure: true,
    })),
  ),
  {
    outcome: "retained prefix with suffix",
    raw: "draft answer",
    id: "m",
    bound: 20,
    initial: "<tag>draft",
    transforms: [{ from: "<tag>", to: "" }],
  },
  {
    outcome: "unmapped conditional removal",
    raw: "draftfinal",
    id: "m",
    bound: 100,
    visible: "final",
    legacy: true,
    transforms: [{ from: /draft(?=final)/, to: "" }],
  },
  {
    outcome: "prefix inserted after deletion",
    raw: "draftfinal",
    id: "m",
    bound: 100,
    visible: "Kept.final",
    transforms: [erase, { from: /^/, to: "Kept." }],
  },
  {
    outcome: "discarded part matches another part",
    raw: "otherdraft",
    id: "m",
    bound: 100,
    parts: ["other", "draft"],
  },
  {
    outcome: "part kind replaced with refusal",
    raw: "draft",
    id: "m",
    bound: 100,
    refusal: true,
  },
  {
    outcome: "replacement recreates seed",
    raw: "placeholder",
    id: "m",
    bound: 100,
    visible: "draft",
    transforms: [recreate],
  },
  {
    outcome: "surviving seed is hidden",
    raw: "draftfinal",
    id: "m",
    bound: 100,
    visible: "final",
    transforms: [erase],
  },
  {
    outcome: "visibility recreated elsewhere",
    raw: "draftplaceholder",
    id: "m",
    bound: 100,
    visible: "draft",
    transforms: [erase, recreate],
  },
  {
    outcome: "conditional removal",
    raw: "draftfinal",
    id: "m",
    bound: 100,
    visible: "final",
    transforms: [{ from: /draft(?=final)/, to: "" }],
  },
  {
    outcome: "retained raw text is translated",
    raw: "draft",
    id: "m",
    bound: 20,
    visible: "answer",
    transforms: [{ from: "draft", to: "answer" }],
  },
] as const;
const matrix = (["text", "reasoning"] as const).flatMap((kind) =>
  ["output_item.added", kind === "text" ? "output_text.done" : "reasoning_text.done"].flatMap(
    (seed) =>
      ["output_item.done", "response.completed"].flatMap((boundary) => {
        const rows = [
          ...shared,
          ...(kind === "text"
            ? [true, false].map((citation) => ({
                outcome: citation
                  ? "deferred message with citation"
                  : "deferred message without citation",
                raw: "draft",
                id: "m",
                prior: "intro",
                citation,
                bound: citation ? 20 : undefined,
                visible: citation ? "draft\n\n[Ref](https://example.test/ref)" : "",
                transforms: [
                  { from: /^intro$/, to: "" },
                  { from: /^draft$/, to: "" },
                ],
              }))
            : []),
          ...(seed === "output_text.done"
            ? [16, 256].flatMap((count) =>
                ["timing", "disabled", "retained"].map((mode) => {
                  const sequential = Array.from({ length: count }, (_, i) =>
                    mode === "retained" && i === count - 1 ? "y" : "x",
                  );
                  return {
                    outcome: "sequential completions / " + count + " / " + mode,
                    raw: sequential.join("") + "answer",
                    id: "m",
                    sequential,
                    disabled: mode === "disabled",
                    parts: [...sequential, "answer"],
                    bound: mode === "retained" ? 20 : 100,
                    visible: mode === "retained" ? "yanswer" : "answer",
                    transforms: [{ from: /x/g, to: "" }],
                  };
                }),
              )
            : []),
          ...(kind === "text" && seed === "output_item.added"
            ? [
                ...["snapshot", "end", "earlier live"].map((order) => ({
                  outcome: "slot ordering before live reasoning / " + order,
                  prior: "draft",
                  order,
                  closed: true,
                  initial: order === "end" ? "" : "ready",
                  raw: "ready",
                  id: "m",
                  live: true,
                  bound: order === "earlier live" ? undefined : 60,
                  transforms: [erase],
                })),
                ...[false, true].map((closed) => ({
                  outcome: closed
                    ? "visible slot after closed hidden slot"
                    : "visible slot alongside hidden slot",
                  prior: "draft",
                  closed,
                  initial: "ready",
                  raw: "ready!",
                  id: "m",
                  bound: 60,
                  preview: 60,
                  transforms: [erase],
                })),
                ...[16, 256].map((count) => {
                  const prefix = Array.from({ length: count - 1 }, () => "part");
                  return {
                    outcome: "literal before live delta / " + count,
                    literal: "~last~",
                    initialParts: [...prefix, "~last~"],
                    parts: [...prefix, "~last~!"],
                    raw: prefix.join("") + "~last~!",
                    visible: prefix.join("") + "!",
                    id: "m",
                    preview: 20,
                    bound: 20,
                    transforms: [{ from: "~last~", to: "" }],
                  };
                }),
                {
                  outcome: "trimmed revision spanning unchanged neighbor",
                  initialParts: ["Draft:", " obsolete"],
                  later: true,
                  revision: " answer",
                  revisionIndex: 1,
                  parts: ["", "answer"],
                  raw: "answer",
                  id: "m",
                  bound: 70,
                  transforms: [{ from: "Draft: ", to: "" }],
                },
                {
                  outcome: "shortened revision before delta preview",
                  initial: "Draft: obsolete",
                  frame: { type: "response.output_text.done", text: "Draft: " },
                  preview: 60,
                  raw: "Draft: answer!",
                  parts: ["Draft: ", "answer!"],
                  visible: "answer!",
                  id: "m",
                  bound: 60,
                  transforms: [{ from: "Draft: ", to: "" }],
                },
                ...["x", "kept"].map((initial) => ({
                  outcome: "delta preview after " + initial,
                  initial,
                  preview: initial === "x" ? 60 : 20,
                  raw: initial + "answer!",
                  parts: [initial, "answer!"],
                  id: "m",
                  bound: initial === "x" ? 60 : 20,
                  visible: initial === "x" ? "answer!" : "keptanswer!",
                  transforms: [{ from: "x", to: "" }],
                })),
                ...[16, 256].flatMap((count) =>
                  ["hidden", "retained", "live"].map((mode) => {
                    const initialParts = Array.from({ length: count }, (_, index) =>
                      mode === "retained" && index === count - 1 ? "y" : "x",
                    );
                    return {
                      outcome: "multipart projection: " + mode + " / " + count,
                      raw: initialParts.join("") + "answer",
                      initialParts,
                      parts: [...initialParts, "answer"],
                      id: "m",
                      bound: mode === "live" ? undefined : mode === "retained" ? 20 : 100,
                      visible: mode === "retained" ? "yanswer" : "answer",
                      live: mode === "live",
                      transforms: [{ from: /x/g, to: "" }],
                      measure: true,
                    };
                  }),
                ),
                {
                  outcome: "missing content part",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  bound: 100,
                  frame: { type: "response.content_part.done" },
                },
                {
                  outcome: "null content part",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  bound: 100,
                  frame: { type: "response.content_part.done", part: null },
                },
                {
                  outcome: "non-string completed text",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  bound: 100,
                  frame: { type: "response.output_text.done", text: { value: "answer" } },
                },
                {
                  outcome: "non-string refusal",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  bound: 100,
                  frame: { type: "response.refusal.done", refusal: 123 },
                },
              ]
            : []),
          ...(kind === "text" && boundary === "output_item.done"
            ? [
                {
                  outcome: "reader returns after filtered prefix and visible end",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  prior: "hidden",
                  interrupt: true,
                  bound: 100,
                  transforms: [{ from: "hidden", to: "" }],
                },
                {
                  outcome: "reader returns after hidden end",
                  raw: "draft",
                  id: "m",
                  initial: "",
                  interrupt: true,
                  visible: "",
                  transforms: [erase],
                },
                {
                  outcome: "reader returns after hidden seeded end",
                  raw: "draft",
                  id: "m",
                  interrupt: true,
                  visible: "",
                  transforms: [{ from: /draft/, to: "" }],
                },
                {
                  outcome: "reader returns after hidden seed with live reasoning",
                  raw: "draft",
                  id: "m",
                  interrupt: true,
                  visible: "",
                  live: true,
                  transforms: [{ from: /draft/, to: "" }],
                },
                {
                  outcome: "reader returns after visible live prefix",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  prior: "shown",
                  interrupt: true,
                  transforms: [{ from: "hidden", to: "" }],
                },
                {
                  outcome: "filtered live prefix before first retained end",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  prior: "hidden",
                  terminal: "answer",
                  visible: "answer",
                  bound: 100,
                  transforms: [{ from: "hidden", to: "" }],
                },
                {
                  outcome: "visible live prefix before retained end",
                  raw: "answer",
                  id: "m",
                  initial: "",
                  prior: "shown",
                  terminal: "answer",
                  visible: "answer",
                  transforms: [{ from: "hidden", to: "" }],
                },
                {
                  outcome: "terminal suffix hides completed draft",
                  raw: "draft",
                  id: "m",
                  terminal: "draftfinal",
                  visible: "final",
                  bound: 160,
                  transforms: [{ from: /draft(?=final)/, to: "" }],
                },
                {
                  outcome: "terminal suffix reveals earlier live reasoning",
                  raw: "draft",
                  id: "m",
                  terminal: "draftfinal",
                  visible: "final",
                  live: true,
                  transforms: [{ from: /draft(?=final)/, to: "" }],
                },
                {
                  outcome: "terminal suffix keeps completed draft",
                  raw: "draft",
                  id: "m",
                  terminal: "draftfinal",
                  visible: "draftfinal",
                  bound: 20,
                },
                {
                  outcome: "terminal suffix hides entire reply",
                  raw: "draft",
                  id: "m",
                  terminal: "draftfinal",
                  visible: "",
                  transforms: [{ from: /draftfinal/, to: "" }],
                },
                {
                  outcome: "terminal suffix removes item-only text",
                  raw: "draft",
                  id: "m",
                  initial: "",
                  terminal: "draftfinal",
                  visible: "final",
                  bound: 160,
                  transforms: [{ from: /draft(?=final)/, to: "" }],
                },
              ]
            : []),
          ...(seed === "output_text.done"
            ? [
                {
                  outcome: "omitted index reused as substring",
                  raw: "final draft",
                  id: "m",
                  bound: 70,
                  later: true,
                  otherIndex: true,
                },
              ]
            : []),
          ...(kind === "text" ? textCases : []),
          ...(seed.endsWith(".done")
            ? [{ outcome: "part belongs to another ID", raw: "draft", id: "m", bound: 100 }]
            : []),
        ];
        const signatureOnly = kind === "reasoning" && boundary === "response.completed";
        return rows.map((row) => ({
          kind,
          seed,
          boundary,
          outcome: row.outcome,
          raw: row.raw,
          initial: "initial" in row ? (row.initial ?? "draft") : "draft",
          initialParts: "initialParts" in row ? row.initialParts : undefined,
          frame: "frame" in row ? row.frame : undefined,
          terminal: "terminal" in row ? row.terminal : undefined,
          prior: "prior" in row ? row.prior : undefined,
          citation: "citation" in row && row.citation,
          sequential: "sequential" in row ? row.sequential : undefined,
          preview: "preview" in row ? row.preview : undefined,
          literal: "literal" in row ? row.literal : undefined,
          closed: "closed" in row && row.closed,
          order: "order" in row ? row.order : undefined,
          revision: "revision" in row ? row.revision : undefined,
          revisionIndex: "revisionIndex" in row ? row.revisionIndex : 0,
          disabled: "disabled" in row && row.disabled,
          interrupt: "interrupt" in row,
          measure: "measure" in row,
          legacy: "legacy" in row,
          otherIndex: "otherIndex" in row,
          finalId: row.id,
          partId: row.outcome === "part belongs to another ID" ? "other" : "m",
          parts: "parts" in row ? row.parts : undefined,
          refusal: "refusal" in row,
          later: "later" in row,
          live: "live" in row && row.live,
          transforms: "transforms" in row ? [...(row.transforms ?? [])] : [],
          delivered: signatureOnly ? "" : "visible" in row ? (row.visible ?? row.raw) : row.raw,
          bound: !signatureOnly && "bound" in row ? row.bound : undefined,
        }));
      }),
  ),
);

async function exportedTimings() {
  await waitForDiagnosticEventsDrained();
  await sdk.provider.forceFlush();
  return sdk.exporter
    .getFinishedSpans()
    .filter((span) => span.name === "openclaw.model.call")
    .map(({ attributes }) => ({
      bound: attributes["openclaw.model_call.time_to_first_token_upper_bound_ms"],
      first: attributes["openclaw.model_call.time_to_first_token_ms"],
      generation: attributes["openclaw.model_call.generation_duration_ms"],
    }));
}

async function exportedTiming(disabled = false) {
  const timings = await exportedTimings();
  expect(timings).toHaveLength(disabled ? 0 : 1);
  return timings[0];
}

const crossSlotOrders = (["text", "reasoning", "tool"] as const).flatMap((seed) =>
  (["text", "reasoning", "tool"] as const).flatMap((live) =>
    [true, false].flatMap((seedFirst) =>
      [true, false].map((tied) => ({ seed, live, seedFirst, tied, toolCase: undefined })),
    ),
  ),
);

const toolSettlement = (["item", "terminal"] as const).flatMap((boundary) =>
  (
    [
      "retained",
      "replaced",
      "revised",
      "partial",
      "no live",
      "structured",
      "structured retained",
      "reformatted",
      "reordered",
      "preview retained",
      "preview replaced",
      "preview replaced only",
      "preview replaced after whitespace",
      "preview revised",
      "preview incomplete",
      "preview after live",
      "live replaced",
      "live retained",
      "live restored",
      "live restored after second group",
      "live reformatted",
      "live fragmented reformatted",
      "live fragmented completed",
      "live whitespace resumed",
      "live resumed",
      "live completed",
      "live extended",
      "live extended with revised suffix",
      "live replaced after text",
    ] as const
  )
    .filter((mode) => !mode.startsWith("structured") || boundary === "terminal")
    .map((mode) => ({
      seed: "tool" as const,
      live: "text" as const,
      seedFirst: true,
      tied: false,
      toolCase: { boundary, mode },
    })),
);

it.each([...crossSlotOrders, ...toolSettlement])(
  "independent live $live with $seed seed (seed first=$seedFirst, tied=$tied) $toolCase",
  async ({ seed, live, seedFirst, tied, toolCase }) => {
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const model = makeProviderModelFixture({
      provider: "synthetic",
      baseUrl: "https://example.test/v1",
      id: "test",
      api: "openai-responses",
    });
    function item(kind: typeof seed, id: string, value: string) {
      if (kind === "tool") {
        return {
          type: "function_call",
          id,
          call_id: "call_" + id,
          name: "read",
          arguments: value ? JSON.stringify({ value }) : "",
        };
      }
      if (kind === "reasoning") {
        return {
          type: "reasoning",
          id,
          summary: value ? [{ type: "summary_text", text: value }] : [],
        };
      }
      return {
        type: "message",
        id,
        role: "assistant",
        content: value ? [{ type: "output_text", text: value, annotations: [] }] : [],
      };
    }
    const hidden = item("text", "hidden", "draft");
    const seeded = item(seed, "seed", "seed");
    const streamed = item(live, "live", "ready");
    const seedIndex = seedFirst ? 1 : 2;
    const liveIndex = seedFirst ? 2 : 1;
    const finished = [hidden, ...(seedFirst ? [seeded, streamed] : [streamed, seeded])];
    const replay = toolCase?.mode.startsWith("preview") === true;
    const liveArgs = toolCase?.mode.startsWith("live ") === true;
    const noLive = toolCase?.mode === "no live" || toolCase?.mode === "preview replaced only";
    const draft = '{"q":"draft"}';
    const preview = toolCase?.mode === "preview incomplete" ? '{"q":"obsolete' : draft;
    async function* events() {
      if (toolCase) {
        const tool = { type: "function_call", id: "seed", call_id: "call_seed", name: "read" };
        const opening =
          replay || liveArgs
            ? ""
            : toolCase.mode === "partial"
              ? '{"q":"fi'
              : toolCase.mode === "reordered"
                ? '{"q":"draft","n":1}'
                : '{"q": "draft"}';
        const completed = {
          ...tool,
          arguments:
            toolCase.mode === "preview retained" ||
            toolCase.mode === "preview after live" ||
            toolCase.mode === "live retained" ||
            toolCase.mode.startsWith("live restored") ||
            toolCase.mode === "live reformatted" ||
            toolCase.mode.startsWith("live fragmented")
              ? draft
              : toolCase.mode === "retained"
                ? opening
                : toolCase.mode === "structured retained"
                  ? { q: "draft" }
                  : toolCase.mode === "reformatted"
                    ? '{"q":"draft"}'
                    : toolCase.mode === "reordered"
                      ? '{"n":1,"q":"draft"}'
                      : toolCase.mode === "structured"
                        ? { q: "final" }
                        : '{"q":"final"}',
        };
        now = start + 20;
        yield {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...tool, arguments: opening },
        };
        const revision = (args: string) => ({
          type: "response.function_call_arguments.done",
          output_index: 0,
          item_id: "seed",
          arguments: args,
        });
        const fragment = (delta: string) => ({
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "seed",
          delta,
        });
        if (liveArgs) {
          if (toolCase.mode === "live whitespace resumed") {
            now = start + 25;
            yield fragment(" ");
          }
          now = start + 30;
          if (toolCase.mode.startsWith("live fragmented")) {
            yield fragment('{"q": ');
            now = start + 35;
            yield fragment('"draft"}');
          } else {
            yield fragment(toolCase.mode.startsWith("live extended") ? '{"q":"fi' : draft);
          }
          now = start + 50;
          if (toolCase.mode === "live extended with revised suffix") {
            yield revision('{"q":"first"}');
          } else if (toolCase.mode === "live restored") {
            yield revision('{"q":"other"}');
          } else if (
            toolCase.mode.endsWith("resumed") ||
            toolCase.mode === "live restored after second group"
          ) {
            yield revision(" ");
            now = start + 55;
            yield fragment('{"q":"final"}');
          } else if (
            !toolCase.mode.endsWith("completed") &&
            toolCase.mode !== "live replaced after text"
          ) {
            yield revision(
              toolCase.mode === "live reformatted"
                ? '{"q": "draft"}'
                : typeof completed.arguments === "string"
                  ? completed.arguments
                  : JSON.stringify(completed.arguments),
            );
          }
        }
        if (replay && toolCase.mode !== "preview after live") {
          const whitespace = toolCase.mode === "preview replaced after whitespace";
          if (whitespace) {
            now = start + 30;
            yield {
              type: "response.function_call_arguments.delta",
              output_index: 0,
              item_id: "seed",
              delta: " ",
            };
          }
          now = start + 40;
          yield {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: "seed",
            arguments: whitespace ? " " + preview : preview,
          };
        }
        if (toolCase.mode === "revised" || toolCase.mode === "preview revised") {
          now = start + (replay ? 50 : 40);
          yield {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: "seed",
            arguments: completed.arguments,
          };
        }
        if (!noLive) {
          now = start + 60;
          yield {
            type: "response.output_item.added",
            output_index: 1,
            item: item("text", "live", ""),
          };
          yield {
            type: "response.output_text.delta",
            output_index: 1,
            content_index: 0,
            item_id: "live",
            delta: "ready",
          };
          yield { type: "response.output_item.done", output_index: 1, item: streamed };
        }
        if (toolCase.mode === "preview after live") {
          now = start + 80;
          yield {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: "seed",
            arguments: preview,
          };
        }
        if (toolCase.mode === "live replaced after text") {
          now = start + 80;
          yield revision('{"q":"final"}');
        }
        if (toolCase.boundary === "item") {
          now = start + 90;
          yield { type: "response.output_item.done", output_index: 0, item: completed };
        }
        now = start + 100;
        yield {
          type: "response.completed",
          response: {
            id: "resp",
            status: "completed",
            output: noLive ? [completed] : [completed, streamed],
          },
        };
        return;
      }
      now = start + 20;
      yield {
        type: "response.output_item.added",
        output_index: 0,
        item: item("text", "hidden", ""),
      };
      now = start + 30;
      yield {
        type: "response.output_text.delta",
        output_index: 0,
        item_id: "hidden",
        content_index: 0,
        delta: "draft",
      };
      yield { type: "response.output_item.done", output_index: 0, item: hidden };
      for (const index of [1, 2]) {
        now = start + (index === 1 || tied ? 60 : 80);
        yield {
          type: "response.output_item.added",
          output_index: index,
          item: index === seedIndex ? seeded : item(live, "live", ""),
        };
        if (index === liveIndex) {
          yield {
            type:
              live === "text"
                ? "response.output_text.delta"
                : live === "reasoning"
                  ? "response.reasoning_text.delta"
                  : "response.function_call_arguments.delta",
            output_index: index,
            item_id: "live",
            content_index: 0,
            delta: live === "tool" ? JSON.stringify({ value: "ready" }) : "ready",
          };
        }
      }
      now = start + 90;
      yield { type: "response.output_item.done", output_index: seedIndex, item: seeded };
      yield { type: "response.output_item.done", output_index: liveIndex, item: streamed };
      now = start + 100;
      yield {
        type: "response.completed",
        response: { id: "resp", status: "completed", output: finished },
      };
    }
    const source = createAssistantMessageEventStream();
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const produce: StreamFn = async (_model, _context, request) => {
      const { terminalAt } = await processResponsesStream(events(), message, source, model, {
        requestObservation: providerRequestObservation.get(request),
        projectSnapshotText: providerSnapshotText.get(request),
      });
      source.push(
        { type: "done", reason: seed === "tool" || live === "tool" ? "toolUse" : "stop", message },
        terminalAt,
      );
      source.end(message);
      return source;
    };
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({ streamFn: produce, output: toolCase ? [] : [erase] }),
      callContext(model, "slots", "model-call"),
    );
    const stream = await invoke(model, { messages: [] });
    const accepted = [];
    const previews = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta" && event.buffered) {
        previews.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    const reply = await stream.result();
    if (toolCase) {
      if (liveArgs) {
        const keepsDraft =
          toolCase.mode === "live retained" ||
          (toolCase.mode.startsWith("live restored") && toolCase.boundary === "terminal") ||
          toolCase.mode === "live reformatted" ||
          toolCase.mode.startsWith("live fragmented") ||
          (toolCase.mode === "live completed" && toolCase.boundary === "item");
        const args = {
          q:
            toolCase.mode === "live restored" && toolCase.boundary === "item"
              ? "other"
              : keepsDraft
                ? "draft"
                : toolCase.mode === "live extended with revised suffix" &&
                    toolCase.boundary === "item"
                  ? "first"
                  : "final",
        };
        expect(accepted).toEqual([args]);
        expect(reply.stopReason).toBe("toolUse");
        expect(reply.content).toMatchObject([
          { type: "toolCall", arguments: args },
          { type: "text", text: "ready" },
        ]);
        const first =
          keepsDraft || toolCase.mode.startsWith("live extended")
            ? 30
            : toolCase.mode.endsWith("resumed") ||
                toolCase.mode === "live restored after second group"
              ? 55
              : toolCase.mode === "live replaced" || toolCase.mode === "live restored"
                ? undefined
                : 60;
        expect(await exportedTiming()).toEqual({
          first,
          generation: first === undefined ? undefined : 100 - first,
          bound: first === undefined ? 50 : undefined,
        });
        return;
      }
      const keepsPreview =
        toolCase.mode === "preview retained" ||
        toolCase.mode === "preview after live" ||
        (toolCase.boundary === "item" && toolCase.mode.startsWith("preview replaced"));
      if (replay) {
        expect(previews).toEqual([preview]);
      }
      const args =
        toolCase.mode === "reordered"
          ? { q: "draft", n: 1 }
          : {
              q:
                keepsPreview ||
                ["retained", "structured retained", "reformatted"].includes(toolCase.mode)
                  ? "draft"
                  : "final",
            };
      expect(accepted).toEqual([args]);
      expect(reply.stopReason).toBe("toolUse");
      expect(reply.content).toMatchObject([
        { type: "toolCall", name: "read", arguments: args },
        ...(noLive ? [] : [{ type: "text", text: "ready" }]),
      ]);
      const bound = keepsPreview
        ? 40
        : toolCase.mode === "preview revised"
          ? 50
          : noLive
            ? toolCase.boundary === "item"
              ? 90
              : 100
            : toolCase.mode === "revised"
              ? 40
              : 20;
      expect(await exportedTiming()).toEqual(
        toolCase.mode === "replaced" ||
          toolCase.mode === "structured" ||
          toolCase.mode === "preview after live" ||
          toolCase.mode === "preview incomplete" ||
          ((toolCase.mode === "preview replaced" ||
            toolCase.mode === "preview replaced after whitespace") &&
            !keepsPreview)
          ? { first: 60, generation: 40, bound: undefined }
          : { first: undefined, generation: undefined, bound },
      );
      return;
    }
    const rendered = (kind: typeof seed, value: string) =>
      kind === "text"
        ? { type: "text", text: value }
        : kind === "reasoning"
          ? { type: "thinking", thinking: value }
          : { type: "toolCall", name: "read", arguments: { value } };
    const kept = rendered(seed, "seed");
    const emitted = rendered(live, "ready");
    expect(reply.content).toMatchObject([
      { type: "text", text: "" },
      ...(seedFirst ? [kept, emitted] : [emitted, kept]),
    ]);
    expect(await exportedTiming()).toEqual(
      seedFirst
        ? { bound: 60, first: undefined, generation: undefined }
        : { bound: undefined, first: 60, generation: 40 },
    );
  },
);

it.each(
  [
    "append",
    "append explicit",
    "echo",
    "empty initial",
    "kind change",
    "kind change indexed",
  ].flatMap((mode) => [false, true].map((projected) => ({ mode, projected }))),
)("Responses rendered part identity: $mode projected=$projected", async ({ mode, projected }) => {
  const clock = producerClock();
  const { model, source, stream, requestObservation, projectSnapshotText } =
    await observeInterruptedResponses(projected ? "unused" : undefined);
  const block = (text: string) => ({ type: "output_text", text, annotations: [] });
  const item = { id: "msg", type: "message", role: "assistant" };
  const append = mode.startsWith("append");
  const empty = mode === "empty initial";
  const echo = mode === "echo" || empty;
  const initial = empty
    ? []
    : append
      ? [block("Hello ")]
      : echo
        ? [block("discard"), block("answer")]
        : [block("answer")];
  const final = {
    ...item,
    content: append
      ? [block("Hello "), block("world")]
      : echo
        ? [block("answer")]
        : [block("answer"), { type: "refusal", refusal: "refused" }],
  };
  async function* wire() {
    clock.mockReturnValue(start + 20);
    yield {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, content: initial },
    };
    clock.mockReturnValue(start + 40);
    if (append || echo) {
      yield {
        type: "response.content_part.added",
        output_index: 0,
        item_id: "msg",
        content_index: echo ? 1 : 0,
        part: block(append ? "world" : ""),
      };
    }
    if (!append) {
      yield { type: "response.output_text.done", output_index: 0, item_id: "msg", text: "answer" };
    }
    if (empty) {
      clock.mockReturnValue(start + 60);
      yield {
        type: "response.output_text.done",
        output_index: 0,
        item_id: "msg",
        content_index: 0,
        text: "discard",
      };
    }
    if (mode.startsWith("kind change")) {
      clock.mockReturnValue(start + 60);
      yield {
        type: "response.refusal.delta",
        output_index: 0,
        item_id: "msg",
        delta: "refused",
        ...(mode.endsWith("indexed") ? { content_index: 0 } : {}),
      };
    }
    clock.mockReturnValue(start + 100);
    yield {
      type: "response.output_item.done",
      output_index: 0,
      item: mode === "append" ? item : final,
    };
    yield {
      type: "response.completed",
      response: { id: "resp", status: "completed", output: [final] },
    };
  }
  const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
  const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
    requestObservation,
    projectSnapshotText,
  });
  source.push({ type: "done", reason: "stop", message }, terminalAt);
  source.end(message);
  const delivered = [];
  for await (const event of stream) {
    if (event.type === "text_end") {
      delivered.push(event.content);
    }
  }
  const expected = append ? "Hello world" : echo ? "answer" : "answerrefused";
  expect(delivered).toEqual([expected]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual({
    bound: empty ? 40 : 20,
    first: undefined,
    generation: undefined,
  });
});

it.each(
  ["echo", "echo growing", "crossed", "revisions", "live copy"].flatMap((mode) =>
    [false, true].map((projected) => ({ mode, projected })),
  ),
)("Responses repeated index: $mode projected=$projected", async ({ mode, projected }) => {
  const clock = producerClock();
  const { model, source, stream, requestObservation, projectSnapshotText } =
    await observeInterruptedResponses(projected ? "unused" : undefined);
  const block = (text: string) => ({ type: "output_text", text, annotations: [] });
  const item = { id: "msg", type: "message", role: "assistant" };
  const echo = mode.startsWith("echo");
  const copy = mode === "live copy";
  const crossed = mode === "crossed";
  const texts = copy
    ? ["Status ready"]
    : echo
      ? ["Hello world"]
      : crossed
        ? ["header", "status ready", "footer"]
        : ["go now"];
  const final = { ...item, content: texts.map(block) };
  const add = (index: number, text: string) => ({
    type: "response.content_part.added",
    item_id: "msg",
    output_index: 0,
    content_index: index,
    part: block(text),
  });
  const done = (text: string) => ({
    type: "response.output_text.done",
    item_id: "msg",
    output_index: 0,
    content_index: 1,
    text,
  });
  async function* wire() {
    clock.mockReturnValue(start + 20);
    yield {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...item,
        content: echo ? [block(mode === "echo" ? "Hello" : "Hel")] : copy ? [block("")] : [],
      },
    };
    if (!echo) {
      yield add(1, crossed || copy ? "ready" : "go");
    }
    clock.mockReturnValue(start + 40);
    yield copy
      ? {
          type: "response.output_text.delta",
          item_id: "msg",
          output_index: 0,
          content_index: 1,
          delta: "Status ready",
        }
      : echo
        ? add(0, "Hello")
        : crossed
          ? add(0, "header")
          : done("go now");
    clock.mockReturnValue(start + 60);
    yield copy
      ? done("Status ready")
      : echo
        ? {
            type: "response.output_text.delta",
            item_id: "msg",
            output_index: 0,
            content_index: 0,
            delta: " world",
          }
        : crossed
          ? add(0, "status ready")
          : done("go? go now");
    clock.mockReturnValue(start + 100);
    yield { type: "response.output_item.done", output_index: 0, item: final };
    yield {
      type: "response.completed",
      response: { id: "resp", status: "completed", output: [final] },
    };
  }
  const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
  const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
    requestObservation,
    projectSnapshotText,
  });
  source.push({ type: "done", reason: "stop", message }, terminalAt);
  source.end(message);
  const rendered = [];
  for await (const event of stream) {
    if (event.type === "text_end") {
      rendered.push(event.content);
    }
  }
  expect(rendered).toEqual([texts.join("")]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: texts.join("") }]);
  expect(await exportedTiming()).toEqual({
    bound: copy ? undefined : crossed ? 40 : 20,
    first: copy ? 40 : undefined,
    generation: copy ? 60 : undefined,
  });
});

it.each(
  [
    "omitted",
    "null",
    "omitted cleared",
    "null cleared",
    "reasoning cleared",
    "repeated",
    "suffix",
    "suffix compacted",
    "suffix punctuation",
    "suffix compacted punctuation",
    "split",
    "split empty",
    "split leading empty",
  ].flatMap((mode) =>
    (mode === "repeated" ? [false] : [false, true]).map((projected) => ({ mode, projected })),
  ),
)("Responses rendered source: $mode projected=$projected", async ({ mode, projected }) => {
  const clock = producerClock();
  const reasoning = mode === "reasoning cleared";
  const hideDraft = reasoning && projected;
  const thought = {
    type: "reasoning",
    id: "r",
    summary: [{ type: "summary_text", text: "considering" }],
  };
  const { model, source, stream, requestObservation, projectSnapshotText } =
    await observeInterruptedResponses(hideDraft ? "Draft" : projected ? "unused" : undefined);
  const block = (text: string) => ({ type: "output_text", text, annotations: [] });
  const item = { id: "msg", type: "message", role: "assistant" };
  const suffix = mode.startsWith("suffix");
  const compacted = mode.startsWith("suffix compacted");
  const split = mode.startsWith("split");
  const repeated = mode === "repeated";
  const ending = mode.endsWith("punctuation") ? "." : "";
  const live = "Status: ready";
  const final = {
    ...item,
    content: split
      ? [...(mode === "split leading empty" ? [block("")] : []), block("Hello "), block("world")]
      : suffix
        ? [block(live + ending), ...(compacted ? [block("footer")] : [])]
        : [block(repeated ? "result: ready / ready." : "Draft")],
  };
  async function* wire() {
    clock.mockReturnValue(start + 20);
    yield {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...item,
        content: split
          ? [block("Hello world"), ...(mode === "split empty" ? [block(""), block("")] : [])]
          : [block(suffix || repeated ? "ready" : "Draft")],
      },
    };
    clock.mockReturnValue(start + 40);
    if (suffix) {
      yield {
        type: "response.output_text.delta",
        output_index: 0,
        item_id: "msg",
        content_index: 0,
        delta: live,
      };
      if (compacted) {
        clock.mockReturnValue(start + 60);
        for (const [i, text] of ["footer", "discard"].entries()) {
          yield {
            type: "response.content_part.added",
            output_index: 0,
            item_id: "msg",
            content_index: i + 1,
            part: block(text),
          };
        }
      }
    } else if (!split && !repeated) {
      yield {
        type: "response.output_text.done",
        output_index: 0,
        item_id: "msg",
        content_index: 0,
        text: mode.endsWith("cleared") ? "" : "Edited",
      };
    }
    if (reasoning) {
      clock.mockReturnValue(start + 60);
      yield { type: "response.output_item.added", output_index: 1, item: thought };
      clock.mockReturnValue(start + 70);
      yield { type: "response.output_item.done", output_index: 1, item: thought };
    }
    clock.mockReturnValue(start + 100);
    yield {
      type: "response.output_item.done",
      output_index: 0,
      item:
        suffix || split || repeated
          ? final
          : mode.startsWith("null")
            ? { ...item, content: null }
            : item,
    };
    yield {
      type: "response.completed",
      response: { id: "resp", status: "completed", output: reasoning ? [final, thought] : [final] },
    };
  }
  const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
  const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
    requestObservation,
    projectSnapshotText,
  });
  source.push({ type: "done", reason: "stop", message }, terminalAt);
  source.end(message);
  const seen = [];
  for await (const event of stream) {
    if (event.type === "text_end") {
      seen.push(event.content);
    }
  }
  const expected = split
    ? "Hello world"
    : suffix
      ? live + ending + (compacted ? "footer" : "")
      : repeated
        ? "result: ready / ready."
        : hideDraft
          ? ""
          : "Draft";
  expect(seen).toEqual([expected]);
  expect((await stream.result()).content).toMatchObject([
    { type: "text", text: expected },
    ...(reasoning ? [{ type: "thinking", thinking: "considering" }] : []),
  ]);
  if (hideDraft) {
    expect(requestObservation?.snapshot?.timestamp).toBe(start + 60);
  }
  expect(await exportedTiming()).toEqual({
    bound: suffix ? undefined : hideDraft ? 60 : 20,
    first: suffix ? 40 : undefined,
    generation: suffix ? 60 : undefined,
  });
});

const partFrames = ["content_part.added", "content_part.done", "output_text.done"] as const;
it.each(
  ["item", "response"].flatMap((boundary) =>
    [[], ["footer"], ["extra", "footer"]].flatMap((added) =>
      partFrames.flatMap((first) =>
        partFrames.flatMap((second) => {
          const histories = added.length ? ["original"] : ["original", "empty", "reversed"];
          if (!added.length && first === "content_part.added" && second === first) {
            histories.push(
              "interleaved",
              "populated",
              "populated echo",
              "populated echo projected",
              "populated changed",
              "populated changed projected",
              "readded",
              "readded cleared",
              "readded cleared projected",
              "readded done",
              "readded done confirmed",
              "readded done projected",
              "readded done confirmed projected",
              "filled",
              "filled projected",
              "unindexed",
              "unindexed projected",
            );
          }
          if (!added.length) {
            histories.push("repeated", "repeated done", "competing", "competing projected");
            if (first !== "content_part.added" && second !== "content_part.added") {
              histories.push("omitted", "null");
            }
          }
          return histories.map((history) => ({ boundary, added, first, second, history }));
        }),
      ),
    ),
  ),
)(
  "unprojected compacted Responses: $boundary added=$added $first then $second $history",
  async ({ boundary, added, first, second, history }) => {
    const clock = producerClock();
    const projected = history.endsWith("projected");
    const competing = history.startsWith("competing");
    const cleared = history.startsWith("readded cleared");
    const revised = history.startsWith("readded done");
    const unindexed = history.startsWith("unindexed");
    const filled = history.startsWith("filled") || unindexed;
    const { model, source, stream, requestObservation, projectSnapshotText } =
      await observeInterruptedResponses(projected ? "Status: " : undefined);
    const block = (text: string) => ({ type: "output_text", text, annotations: [] });
    const interleaved = history === "interleaved";
    const liveText = "A answer, B answer";
    const repeated = history.startsWith("repeated");
    const populated = history.startsWith("populated");
    const readded = history.startsWith("readded");
    const item = {
      id: "text",
      type: "message",
      role: "assistant",
      content: filled
        ? [block("Status: ready!")]
        : competing
          ? [block("Status: ready")]
          : repeated
            ? [block("Status: ready / ready."), block("footer")]
            : [...(interleaved ? [block(liveText)] : []), block("answer"), ...added.map(block)],
    };
    const thought = {
      id: "reason",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "live" }],
    };
    async function* wire() {
      clock.mockReturnValue(start + 20);
      const initial = { id: item.id, type: item.type, role: item.role };
      yield {
        type: "response.output_item.added",
        output_index: 0,
        item:
          history === "omitted"
            ? initial
            : {
                ...initial,
                content:
                  history === "null"
                    ? null
                    : filled
                      ? [block("ready"), block("")]
                      : populated
                        ? [block("old answer x"), block("answer"), block("end")]
                        : readded
                          ? [block(cleared || revised ? "draft" : "draft answer")]
                          : [],
              },
      };
      if (populated && history !== "populated") {
        clock.mockReturnValue(start + 40);
        const sibling = history.startsWith("populated echo") ? "end" : "revised";
        yield {
          output_index: 0,
          item_id: "text",
          content_index: 2,
          ...(projected
            ? { type: "response.output_text.done", text: sibling }
            : { type: "response.content_part.done", part: block(sibling) }),
        };
      }
      if (unindexed) {
        clock.mockReturnValue(start + 30);
        yield {
          type: "response.output_text.delta",
          item_id: "text",
          output_index: 0,
          delta: "Status: ready!",
        };
      } else if (filled) {
        clock.mockReturnValue(start + 30);
        yield {
          type: "response.output_text.delta",
          item_id: "text",
          content_index: 0,
          output_index: 0,
          delta: "!",
        };
        clock.mockReturnValue(start + 40);
        yield {
          type: "response.content_part.added",
          item_id: "text",
          content_index: 1,
          output_index: 0,
          part: block("Status: ready!"),
        };
      }
      if (cleared || revised) {
        clock.mockReturnValue(start + 30);
        yield {
          type: "response.output_text.done",
          output_index: 0,
          item_id: "text",
          content_index: 0,
          text: revised ? "draft" : "",
        };
      }
      if (readded) {
        clock.mockReturnValue(start + 40);
        yield {
          type: "response.content_part.added",
          item_id: "text",
          output_index: 0,
          content_index: 0,
          part: block("answer"),
        };
      }
      if (cleared || history.includes("confirmed")) {
        clock.mockReturnValue(start + 50);
        yield {
          type: "response.output_text.done",
          output_index: 0,
          item_id: "text",
          content_index: 0,
          text: "answer",
        };
      }
      const order = populated || readded || filled ? [] : history === "reversed" ? [1, 0] : [0, 1];
      for (const [arrival, index] of order.entries()) {
        const text = competing
          ? index === 0
            ? "ready"
            : "Status: ready"
          : repeated
            ? index === 0
              ? "ready"
              : "footer"
            : index === 1
              ? "answer"
              : history === "empty" || interleaved
                ? ""
                : "discard";
        clock.mockReturnValue(start + 20 + arrival * 20);
        const frame = index === 0 ? first : second;
        yield {
          type: "response." + frame,
          output_index: 0,
          item_id: "text",
          content_index: index,
          ...(frame === "output_text.done" ? { text } : { part: block(text) }),
        };
      }
      if (history === "repeated done") {
        clock.mockReturnValue(start + 50);
        yield {
          type: "response.output_text.done",
          item_id: "text",
          output_index: 0,
          content_index: 0,
          text: "Status: ready / ready.",
        };
      }
      if (interleaved) {
        clock.mockReturnValue(start + 55);
        yield {
          type: "response.output_text.delta",
          item_id: "text",
          output_index: 0,
          content_index: 0,
          delta: liveText,
        };
      }
      clock.mockReturnValue(start + 60);
      yield {
        type: "response.output_item.added",
        output_index: 1,
        item: { ...thought, summary: [] },
      };
      yield {
        type: "response.reasoning_text.delta",
        output_index: 1,
        item_id: "reason",
        content_index: 0,
        delta: "live",
      };
      clock.mockReturnValue(start + 100);
      if (boundary === "item") {
        yield { type: "response.output_item.done", output_index: 0, item };
      }
      yield { type: "response.output_item.done", output_index: 1, item: thought };
      yield {
        type: "response.completed",
        response: { id: "resp", status: "completed", output: [item, thought] },
      };
    }
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
      requestObservation,
      projectSnapshotText,
    });
    source.push({ type: "done", reason: "stop", message }, terminalAt);
    source.end(message);
    const deltas = [];
    const textDeltas: string[] = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        textDeltas.push(event.delta);
      }
      if (event.type === "thinking_delta") {
        deltas.push(event.delta);
      }
    }
    expect(deltas).toEqual(["live"]);
    if (interleaved) {
      expect(textDeltas).toContain(liveText);
    }
    if (unindexed) {
      expect(textDeltas).toEqual([projected ? "ready!" : "Status: ready!"]);
    }
    expect((await stream.result()).content).toMatchObject([
      {
        type: "text",
        text: filled
          ? projected
            ? "ready!"
            : "Status: ready!"
          : competing
            ? projected
              ? "ready"
              : "Status: ready"
            : repeated
              ? "Status: ready / ready.footer"
              : (interleaved ? liveText : "") + "answer" + added.join(""),
      },
      { type: "thinking", thinking: "live" },
    ]);
    expect(await exportedTiming()).toEqual({
      bound: filled ? undefined : history === "reversed" || repeated || populated ? 20 : 40,
      first: filled ? 30 : undefined,
      generation: filled ? 70 : undefined,
    });
  },
);

it.each(
  (["thinking_delta", "toolcall_delta"] as const).flatMap((type) =>
    [false, true].flatMap((bufferedFirst) =>
      [false, true].flatMap((visibleFirst) =>
        [false, true].map((tracing) => ({ type, bufferedFirst, visibleFirst, tracing })),
      ),
    ),
  ),
)(
  "raw queued $type delivery: bufferedFirst=$bufferedFirst visibleFirst=$visibleFirst tracing=$tracing",
  async ({ type, bufferedFirst, visibleFirst, tracing }) => {
    const clock = producerClock();
    const marker = "<function=read><parameter=path>pending";
    const tool = type === "toolcall_delta";
    const prefix = visibleFirst ? (tool ? "{" : "a") : "  ";
    const suffix = tool ? (visibleFirst ? "}" : "{}") : "b";
    const reason = tool ? "toolUse" : "stop";
    const content =
      type === "thinking_delta"
        ? { type: "thinking" as const, thinking: prefix + suffix }
        : { type: "toolCall" as const, id: "tool", name: "read", arguments: {} };
    const message = makeAssistantMessageFixture({
      stopReason: reason,
      content: [{ type: "text", text: marker }, content],
    });
    const source = createAssistantMessageEventStream();
    source.end(message);
    source[Symbol.asyncIterator] = async function* (): AsyncGenerator<AssistantMessageEvent> {
      yield { type: "text_delta", contentIndex: 0, delta: marker };
      for (const [index, delta] of [prefix, suffix].entries()) {
        clock.mockReturnValue(start + (index === 0 ? 20 : 40));
        yield {
          type,
          contentIndex: 1,
          partial: message,
          delta,
          ...(bufferedFirst === (index === 0) ? { buffered: true as const } : {}),
        };
      }
      clock.mockReturnValue(start + 60);
      yield { type: "done", reason, message };
    };
    const wrapped = wrapStreamFnPromoteStandaloneTextToolCalls(() => source, new Set(["read"]));
    const stream = tracing
      ? await wrapStreamFnWithDiagnosticModelCallEvents(
          wrapped,
          callContext(openRouterModel, "raw-queue"),
        )(openRouterModel, { messages: [] })
      : await wrapped(
          openRouterModel,
          { messages: [] },
          providerRequestObservation.attach({}, { observeOutputTiming: false }),
        );
    const received = [];
    for await (const event of stream) {
      if (event.type === type) {
        clock.mockReturnValue(start + 100);
        received.push([
          event.delta,
          Boolean(event.buffered),
          Object.prototype.propertyIsEnumerable.call(event, "buffered"),
        ]);
      }
    }
    const buffered = visibleFirst ? bufferedFirst : !bufferedFirst;
    expect(received).toEqual([[prefix + suffix, buffered, false]]);
    expect((await stream.result()).content).toMatchObject([content]);
    if (tracing) {
      expect(await exportedTiming()).toEqual({
        first: buffered ? undefined : 60,
        bound: buffered ? 60 : undefined,
        generation: buffered ? undefined : 40,
      });
    }
  },
);

it.each([
  { reader: "original", chunks: ["check", "ing"], first: 20, last: 60 },
  { reader: "late", chunks: ["  ", "checking"], first: 60, last: 60 },
  { reader: "passive", chunks: ["  ", "check", "ing"], first: 60, last: 90 },
  { reader: "missing prefix", chunks: ["  ", "check", "ing"], gap: 0, first: 60, last: 90 },
  {
    reader: "missing output",
    chunks: ["  ", "check", "ing"],
    gap: 1,
    first: undefined,
    last: undefined,
  },
  { reader: "missing suffix", chunks: ["  ", "check", "ing"], gap: 2, first: 60, last: 60 },
  { reader: "passive outer", chunks: ["  ", "checking"], first: 60, last: 90 },
  { reader: "observed outer", chunks: ["  ", "checking"], first: 60, last: 90 },
  { reader: "empty tail", chunks: ["", "checking", ""], first: 60, last: 90 },
])(
  "retains both producer times for queued reasoning: reader=$reader",
  async ({ reader, chunks, gap, first, last }) => {
    const source = createAssistantMessageEventStream();
    const events = source[Symbol.asyncIterator].bind(source);
    if (gap !== undefined) {
      source[Symbol.asyncIterator] = async function* () {
        let index = 0;
        for await (const event of { [Symbol.asyncIterator]: events }) {
          yield event.type === "thinking_delta" && index++ === gap ? { ...event } : event;
        }
      };
    }
    const wrap = (input: typeof source) =>
      wrapStreamFnPromoteStandaloneTextToolCalls(() => input, new Set(["read"]))(openRouterModel, {
        messages: [],
      });
    let stream = await wrap(source);
    if (reader === "late") {
      setStreamTimingInterest(stream, true);
    }
    const marker = "<function=read><parameter=path>pending";
    const text = chunks.join("");
    const message = makeAssistantMessageFixture({
      stopReason: "stop",
      content: [
        { type: "text", text: marker },
        { type: "thinking", thinking: text },
      ],
    });
    source.push({ type: "text_delta", contentIndex: 0, delta: marker }, 10);
    for (const [index, delta] of chunks.entries()) {
      source.push(
        { type: "thinking_delta", contentIndex: 1, partial: message, delta },
        [20, 60, 90][index],
      );
    }
    source.push({ type: "done", reason: "stop", message }, 100);
    if (reader.endsWith(" outer")) {
      const outer = createAssistantMessageEventStream();
      if (reader === "observed outer") {
        setStreamTimingInterest(outer, true);
      }
      outer.push({ type: "text_delta", contentIndex: 0, delta: marker }, 10);
      for await (const event of stream) {
        if (event.type === "thinking_delta") {
          const copy = { ...event, contentIndex: 1, partial: message };
          copyAssistantEventTimes(event, copy);
          outer.push(copy);
        }
      }
      outer.push({ type: "thinking_delta", contentIndex: 1, partial: message, delta: "" }, 90);
      outer.push({ type: "done", reason: "stop", message }, 100);
      stream = await wrap(outer);
    }
    const seen = [];
    const search = vi.spyOn(String.prototype, "search");
    try {
      for await (const event of stream) {
        if (event.type === "thinking_delta") {
          if (gap !== undefined) {
            expect(search.mock.contexts.filter((value) => String(value) === text)).toHaveLength(0);
          }
          const times = getAssistantEventTimes(event);
          seen.push([event.delta, times?.first, times?.last]);
        }
      }
    } finally {
      search.mockRestore();
    }
    expect(seen).toEqual([[text, first, last]]);
    expect((await stream.result()).content).toMatchObject([{ type: "thinking", thinking: text }]);
  },
);

it.each(
  ["sdk", "runner"].flatMap((wrapper) =>
    [false, true].flatMap((timingEnabled) =>
      ([false, true, "late", "unset", "prequeued"] as const).flatMap((reader) =>
        (reader === "unset" && timingEnabled
          ? ["plain", "layered"]
          : reader || timingEnabled
            ? ["plain"]
            : ["plain", "held first", "held last", "live first", "buffered first"]
        ).map((delivery) => ({ wrapper, timingEnabled, reader, delivery })),
      ),
    ),
  ),
)(
  "queued tool timing interest: $wrapper timingEnabled=$timingEnabled reader=$reader $delivery",
  async ({ wrapper, timingEnabled, reader, delivery }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    if (typeof reader === "boolean") {
      setStreamTimingInterest(source, reader);
    }
    const base: StreamFn = () => source;
    const invoke =
      wrapper === "sdk"
        ? createPlainTextToolCallCompatWrapper(base)
        : wrapStreamFnPromoteStandaloneTextToolCalls(base, new Set(["read"]));
    const onEndpoint = vi.fn();
    const options = providerRequestObservation.attach(
      {},
      { observeOutputTiming: timingEnabled, onEndpoint },
    );
    const open = () =>
      invoke(
        openRouterModel,
        {
          messages: [],
          tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
        },
        options,
      );
    const prepared = reader === "prequeued" ? undefined : await open();
    if (prepared && reader === "late") {
      setStreamTimingInterest(prepared, true);
    }
    const marker = "<function=read><parameter=path>pending";
    const tool: ToolCall = {
      type: "toolCall",
      id: "actual",
      name: "read",
      arguments: { path: "here" },
    };
    const message = makeAssistantMessageFixture({
      stopReason: "toolUse",
      content: [{ type: "text", text: marker }, tool],
    });
    source.push({ type: "text_delta", contentIndex: 0, delta: marker });
    const observed = timingEnabled || reader === true || reader === "late";
    const independent = observed && !timingEnabled;
    const layered = delivery === "layered";
    const mixed = delivery !== "plain" && !layered;
    const whitespace = independent || reader === "prequeued" || delivery.startsWith("held");
    const bufferedFirst = delivery === "held first" || delivery === "buffered first";
    const fragments = whitespace ? ["  ", '{"path":"here"}'] : ['{"path":', '"here"}'];
    for (const [i, delta] of fragments.entries()) {
      if (layered && !i) {
        const raw = createAssistantMessageEventStream();
        const inner = await wrapStreamFnPromoteStandaloneTextToolCalls(
          () => raw,
          new Set(["read"]),
        )(openRouterModel, { messages: [] });
        raw.push({ type: "text_delta", contentIndex: 0, delta: marker }, start + 10);
        raw.push(
          { type: "toolcall_delta", contentIndex: 1, partial: message, delta: "  " },
          start + 20,
        );
        raw.push({ type: "toolcall_delta", contentIndex: 1, partial: message, delta }, start + 40);
        raw.push({ type: "done", reason: "toolUse", message }, start + 50);
        for await (const event of inner) {
          if (event.type === "toolcall_delta") {
            const copy = { ...event, contentIndex: 1, partial: message };
            copyAssistantEventTimes(event, copy);
            source.push(copy);
          }
        }
        continue;
      }
      clock.mockReturnValue(start + (i === 0 ? 40 : 70));
      source.push(
        {
          type: "toolcall_delta",
          contentIndex: 1,
          partial: message,
          delta,
          ...(mixed && bufferedFirst === (i === 0) ? { buffered: true as const } : {}),
        },
        { toolAcceptance: { confirmed: true } },
      );
    }
    source.push({ type: "done", reason: "toolUse", message });
    source.end(message);
    const stream = prepared ?? (await open());
    const received = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        const times = getAssistantEventTimes(event);
        received.push({
          delta: event.delta,
          buffered: Boolean(event.buffered),
          first: times && times.first - start,
          timed: times !== undefined,
          arrivals: times?.toolArrivals?.map((part) => [part.timing.first - start, part.visible]),
        });
      }
    }
    expect((await stream.result()).content).toEqual([tool]);
    expect(received).toEqual([
      {
        delta: whitespace || layered ? '  {"path":"here"}' : '{"path":"here"}',
        buffered: delivery === "held last" || delivery === "buffered first",
        first: observed ? (whitespace ? 70 : 40) : undefined,
        timed: observed,
        arrivals: observed
          ? [
              [40, !whitespace],
              [70, true],
            ]
          : undefined,
      },
    ]);
  },
);

async function observeInterruptedResponses(remove?: string) {
  const model = makeProviderModelFixture({
    provider: "synthetic",
    baseUrl: "https://example.test/v1",
    id: "test",
    api: "openai-responses",
  });
  const source = createAssistantMessageEventStream();
  let options: Parameters<StreamFn>[2];
  const produce: StreamFn = (_model, _context, request) => {
    options = request;
    return source;
  };
  const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
    remove
      ? wrapStreamFnTextTransforms({ streamFn: produce, output: [{ from: remove, to: "" }] })
      : produce,
    callContext(model, "preview", "model-call"),
  );
  const stream = await invoke(model, { messages: [] });
  return {
    model,
    source,
    stream,
    requestObservation: providerRequestObservation.get(options),
    projectSnapshotText: providerSnapshotText.get(options),
  };
}

it.each(
  ["text", "reasoning", "text part", "reasoning part"].flatMap((seed) =>
    [
      "failed",
      "error",
      "eof",
      "return",
      "live",
      "confirmed",
      "sibling",
      "confirmed return",
      "tied seed first",
      "tied live first",
    ].map((ending) => ({
      seed,
      ending,
    })),
  ),
)("interrupted Responses snapshot: $seed / $ending", async ({ seed, ending }) => {
  const clock = producerClock();
  const { model, source, stream, requestObservation } = await observeInterruptedResponses();
  const returning = ending.endsWith("return");
  const tied = ending.startsWith("tied");
  const reasoning = seed.startsWith("reasoning");
  const part = seed.endsWith("part");
  const item = (id: string, text: string) =>
    reasoning
      ? { type: "reasoning", id, summary: text ? [{ type: "summary_text", text }] : [] }
      : {
          type: "message",
          id,
          role: "assistant",
          content: text ? [{ type: "output_text", text, annotations: [] }] : [],
        };
  const delivered: string[] = [];
  const consume = async () => {
    for await (const event of stream) {
      if (event.type === "thinking_delta" || event.type === "text_delta") {
        delivered.push(event.delta);
      } else if (event.type === "thinking_end" || event.type === "text_end") {
        delivered.push(event.content);
      } else if (returning && (event.type === "text_start" || event.type === "thinking_start")) {
        break;
      }
    }
  };
  function* otherLive() {
    yield { type: "response.output_item.added", output_index: 1, item: item("other", "") };
    yield {
      type: reasoning ? "response.reasoning_text.delta" : "response.output_text.delta",
      output_index: 1,
      item_id: "other",
      content_index: 0,
      delta: "live",
    };
  }
  async function* wire() {
    clock.mockReturnValue(start + 40);
    if (ending === "tied live first") {
      yield* otherLive();
    }
    yield {
      type: "response.output_item.added",
      output_index: 0,
      item: item("seed", part ? "" : "draft"),
    };
    if (part) {
      yield {
        type: reasoning ? "response.reasoning_text.done" : "response.output_text.done",
        output_index: 0,
        item_id: "seed",
        content_index: 0,
        text: "draft",
      };
    }
    if (ending === "return") {
      await consume();
    }
    if (ending === "tied seed first") {
      yield* otherLive();
    }
    clock.mockReturnValue(start + 60);
    if (ending === "live") {
      yield {
        type: reasoning ? "response.reasoning_text.delta" : "response.output_text.delta",
        output_index: 0,
        item_id: "seed",
        content_index: 0,
        delta: "live",
      };
    } else if (ending.startsWith("confirmed") || tied) {
      yield { type: "response.output_item.done", output_index: 0, item: item("seed", "draft") };
      if (returning) {
        await consume();
      }
    } else if (ending === "sibling") {
      yield { type: "response.output_item.added", output_index: 1, item: item("other", "kept") };
      clock.mockReturnValue(start + 80);
      yield { type: "response.output_item.done", output_index: 1, item: item("other", "kept") };
    }
    clock.mockReturnValue(start + 100);
    if (ending === "error") {
      yield { type: "error", message: "interrupted" };
    } else if (ending !== "eof") {
      yield {
        type: "response.failed",
        response: {
          id: "resp",
          status: "failed",
          error: { code: "server_error", message: "interrupted" },
        },
      };
    }
  }
  const message = makeAssistantMessageFixture({
    content: [],
    stopReason: "stop",
    errorMessage: undefined,
  });
  const failure = await processResponsesStream(wire(), message, source, model, {
    requestObservation,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain(
    ending === "eof" ? "before a terminal response" : "interrupted",
  );
  failTransportStream({ stream: source, output: message, error: failure });
  if (!returning) {
    await consume();
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    if (!delivered.length) {
      expect(result.content).toMatchObject([
        reasoning ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
      ]);
    }
  }
  expect(delivered).toEqual(
    tied
      ? ["live", "draft"]
      : ending === "live"
        ? ["live"]
        : ending === "confirmed"
          ? ["draft"]
          : ending === "sibling"
            ? ["kept"]
            : [],
  );
  expect(await exportedTiming()).toEqual({
    first: ending === "live" ? 60 : ending === "tied live first" ? 40 : undefined,
    bound:
      ending.startsWith("confirmed") || ending === "tied seed first"
        ? 40
        : ending === "sibling"
          ? 60
          : undefined,
    generation: undefined,
  });
});

it.each(
  ["failed", "eof", "abort", "disconnect"].flatMap((ending) =>
    [false, true].flatMap((projected) =>
      [false, true].flatMap((admitted) =>
        [false, true].map((live) => ({ ending, projected, admitted, live })),
      ),
    ),
  ),
)(
  "interrupted deferred Responses tool: $ending projected=$projected admitted=$admitted live=$live",
  async ({ ending, projected, admitted, live }) => {
    const controller = new AbortController();
    const clock = producerClock();
    const { model, source, stream, requestObservation } = await observeInterruptedResponses();
    if (!requestObservation) {
      throw new Error("missing request observer");
    }
    requestObservation.allowsToolTiming = (index) => admitted && index === 2;
    const pending = { type: "reasoning", id: "reasoning", summary: [] };
    const tool = { type: "function_call", id: "tool", name: "read", call_id: "call", async: true };
    async function* wire() {
      clock.mockReturnValue(start + 40);
      yield { type: "response.output_item.added", output_index: 0, item: pending };
      yield {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          type: "message",
          id: "seed",
          role: "assistant",
          content: [{ type: "output_text", text: "draft", annotations: [] }],
        },
      };
      yield {
        type: "response.output_item.added",
        output_index: 2,
        item: { ...tool, arguments: "" },
      };
      clock.mockReturnValue(start + 60);
      yield {
        type: "response.output_item.done",
        output_index: 2,
        item: { ...tool, status: "completed", arguments: '{"q":"read"}' },
      };
      clock.mockReturnValue(start + 80);
      yield { type: "response.output_item.done", output_index: 0, item: pending };
      if (live) {
        yield {
          type: "response.output_text.delta",
          output_index: 1,
          item_id: "seed",
          content_index: 0,
          delta: "live",
        };
      }
      clock.mockReturnValue(start + 100);
      if (ending === "abort") {
        controller.abort();
        return;
      }
      if (ending === "eof") {
        return;
      }
      if (ending === "disconnect") {
        throw new Error("interrupted");
      }
      yield {
        type: "response.failed",
        response: {
          id: "resp",
          status: "failed",
          error: { code: "server_error", message: "interrupted" },
        },
      };
    }
    const message = makeAssistantMessageFixture({
      content: [],
      stopReason: "stop",
      errorMessage: undefined,
    });
    const failure = await processResponsesStream(wire(), message, source, model, {
      requestObservation,
      signal: controller.signal,
      asyncToolExecution: true,
      projectSnapshotText: projected ? (text) => text : undefined,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(
      ending === "eof"
        ? /before a terminal response/
        : ending === "abort"
          ? /abort/i
          : /interrupted/,
    );
    failTransportStream({
      stream: source,
      output: message,
      error: failure,
      signal: controller.signal,
    });
    const delivered = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        delivered.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        delivered.push([event.contentIndex, event.toolCall.arguments]);
      }
      if (event.type === "text_end" || event.type === "thinking_end") {
        delivered.push(event.content);
      }
    }
    expect(delivered).toEqual(["", ...(live ? ["live"] : []), [2, { q: "read" }]]);
    expect((await stream.result()).stopReason).toBe(ending === "abort" ? "aborted" : "error");
    expect(await exportedTiming()).toEqual({
      bound: admitted ? 60 : undefined,
      first: live && !admitted ? 80 : undefined,
      generation: undefined,
    });
  },
);

it.each(
  ["completed", "failed", "length"].flatMap((producer) =>
    ["before", "queued", "drain"].flatMap((reader) =>
      ["none", "admitted", "denied"].flatMap((tool) =>
        [false, true].flatMap((projected) =>
          [false, true].map((raw) => ({ producer, reader, tool, projected, raw })),
        ),
      ),
    ),
  ),
)(
  "Responses reader settlement: $producer / $reader / $tool / projected=$projected / raw=$raw",
  async ({ producer, reader, tool, projected, raw }) => {
    const clock = producerClock();
    const { model, source, stream, requestObservation } = await observeInterruptedResponses();
    if (!requestObservation) {
      throw new Error("missing request observer");
    }
    requestObservation.allowsToolTiming = (index, pendingId) =>
      (tool === "admitted" && index === 1) || pendingId === "call|tool";
    const deferred = tool !== "none";
    const pending = { type: "reasoning", id: "thought", summary: [] };
    const call = {
      type: "function_call",
      id: "tool",
      call_id: "call",
      name: "read",
      async: true,
      arguments: '{"q":"read"}',
      status: "completed",
    };
    const text = {
      type: "message",
      id: "text",
      role: "assistant",
      content: [{ type: "output_text", text: "visible", annotations: [] }],
    };
    const reasoning = { ...pending, summary: raw ? [{ type: "summary_text", text: "kept" }] : [] };
    const closeAfterStart = async () => {
      const iterator = stream[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({
        type: "thinking_start",
        contentIndex: 0,
      });
      await iterator.return?.();
    };
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield { type: "response.output_item.added", output_index: 0, item: pending };
      if (deferred) {
        clock.mockReturnValue(start + 40);
        yield {
          type: "response.output_item.added",
          output_index: 1,
          item: { ...call, arguments: "", status: "in_progress" },
        };
        yield { type: "response.output_item.done", output_index: 1, item: call };
      }
      if (projected) {
        clock.mockReturnValue(start + 50);
        const output_index = deferred ? 2 : 1;
        yield { type: "response.output_item.added", output_index, item: text };
        yield { type: "response.output_item.done", output_index, item: text };
      }
      clock.mockReturnValue(start + 60);
      if (raw) {
        yield {
          type: "response.reasoning_text.done",
          output_index: 0,
          item_id: "thought",
          text: "kept",
        };
      }
      yield { type: "response.output_item.done", output_index: 0, item: reasoning };
      if (reader === "before") {
        await closeAfterStart();
      }
      clock.mockReturnValue(start + 100);
      if (producer === "failed") {
        yield {
          type: "response.failed",
          response: {
            id: "resp",
            status: "failed",
            error: { code: "server_error", message: "interrupted" },
          },
        };
        return;
      }
      const output = [reasoning, ...(deferred ? [call] : []), ...(projected ? [text] : [])];
      yield producer === "length"
        ? {
            type: "response.incomplete",
            response: {
              id: "resp",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output,
            },
          }
        : { type: "response.completed", response: { id: "resp", status: "completed", output } };
    }
    const message = makeAssistantMessageFixture({
      content: [],
      stopReason: "stop",
      errorMessage: undefined,
    });
    const parsing = processResponsesStream(wire(), message, source, model, {
      requestObservation,
      asyncToolExecution: true,
      projectSnapshotText: (value) => value,
    });
    if (producer === "failed") {
      const error = await parsing.catch((reason: unknown) => reason);
      expect(String(error)).toContain("interrupted");
      failTransportStream({ stream: source, output: message, error });
    } else {
      const { terminalAt } = await parsing;
      finalizeTransportStream({ stream: source, output: message, terminalAt });
    }
    if (reader === "queued") {
      await closeAfterStart();
    }
    if (reader === "drain") {
      const ends = [];
      for await (const event of stream) {
        if (event.type === "toolcall_end") {
          expect(event.toolCall.id).toBe("call|tool");
          ends.push(event.toolCall.arguments);
        } else if (event.type === "text_end" || event.type === "thinking_end") {
          ends.push(event.content);
        }
      }
      expect(ends).toEqual([
        ...(projected ? ["visible"] : []),
        raw ? "kept" : "",
        ...(deferred ? [{ q: "read" }] : []),
      ]);
      expect((await stream.result()).stopReason).toBe(
        producer === "failed"
          ? "error"
          : producer === "length"
            ? "length"
            : deferred
              ? "toolUse"
              : "stop",
      );
    }
    const bound =
      tool === "admitted" ? 40 : reader === "drain" && projected ? 50 : raw ? 60 : undefined;
    expect(await exportedTiming()).toEqual({ bound, first: undefined, generation: undefined });
  },
);

it.each(
  [
    "return",
    "error",
    "live return",
    "live eof",
    "live suffix eof",
    "buffered eof",
    "live failed",
    "live provider error",
    "buffered provider error",
    "live connection loss",
    "buffered connection loss",
    "live incomplete",
    "live rejected",
    "live suffix return",
    "live suffix incomplete",
    "buffered incomplete",
    "projected return",
  ].flatMap((ending) =>
    ["before preview", "preview only", "preview then live", "live then preview"].map((order) => ({
      ending,
      order,
    })),
  ),
)("interrupted argument delivery: $ending / $order", async ({ ending, order }) => {
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { model, source, stream, requestObservation } = await observeInterruptedResponses();
  const argumentDelta = ending.startsWith("live ");
  const readerReturn = ending.endsWith("return");
  const projected = ending === "projected return";
  const eof = ending.endsWith("eof");
  const failed = ending === "live failed";
  const providerError = ending === "error" || ending.endsWith("provider error");
  const rejected =
    failed || providerError || ending.endsWith("incomplete") || ending.endsWith("rejected");
  const suffix = ending.includes("suffix") ? '"draft"}' : undefined;
  const preview = argumentDelta ? '{"q":' : '{"q":"draft"}';
  const tool = {
    type: "function_call",
    id: "seed",
    call_id: "call_seed",
    name: "read",
    arguments: "",
  };
  const delivered: string[] = [];
  const inputs =
    order === "before preview"
      ? []
      : order === "preview only"
        ? [preview]
        : order === "live then preview"
          ? ["ready", preview]
          : [preview, "ready"];
  const expected = inputs.flatMap((part) => (part === preview && suffix ? [part, suffix] : [part]));
  const read = async () => {
    for await (const event of stream) {
      if (projected && event.type === "text_end") {
        delivered.push(event.content);
      } else if (event.type === "toolcall_delta" || event.type === "text_delta") {
        if (event.type === "toolcall_delta") {
          expect(Boolean(event.buffered)).toBe(!argumentDelta || event.delta === suffix);
        }
        delivered.push(event.delta);
      }
      if (readerReturn && delivered.length === expected.length) {
        break;
      }
    }
  };
  async function* wire() {
    now = start + 20;
    yield { type: "response.output_item.added", output_index: 0, item: tool };
    for (const [index, value] of inputs.entries()) {
      now = start + 40 + index * 20;
      if (value === preview) {
        yield {
          type: argumentDelta
            ? "response.function_call_arguments.delta"
            : "response.function_call_arguments.done",
          output_index: 0,
          item_id: "seed",
          ...(argumentDelta ? { delta: preview } : { arguments: preview }),
        };
        if (suffix) {
          now += 10;
          yield {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: "seed",
            arguments: preview + suffix,
          };
        }
      } else {
        yield {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "message", id: "live", role: "assistant", content: [] },
        };
        if (projected) {
          yield {
            type: "response.output_item.done",
            output_index: 1,
            item: {
              type: "message",
              id: "live",
              role: "assistant",
              content: [{ type: "output_text", text: "ready", annotations: [] }],
            },
          };
          continue;
        }
        yield {
          type: "response.output_text.delta",
          output_index: 1,
          content_index: 0,
          item_id: "live",
          delta: "ready",
        };
      }
    }
    if (readerReturn) {
      await read();
    }
    now = start + 100;
    if (providerError) {
      yield ending === "error"
        ? { type: "error", message: "interrupted" }
        : { type: "error", code: "server_error", message: "explicit rejection" };
      return;
    }
    if (ending.endsWith("connection loss")) {
      throw new Error("interrupted");
    }
    if (eof) {
      return;
    }
    if (failed) {
      yield {
        type: "response.failed",
        response: {
          id: "resp",
          status: "failed",
          error: { code: "server_error", message: "rejected response" },
        },
      };
      return;
    }
    if (rejected) {
      if (ending === "live rejected") {
        yield {
          type: "response.output_item.done",
          output_index: 0,
          item: { ...tool, status: "incomplete", arguments: preview },
        };
      }
      yield {
        type: "response.incomplete",
        response: {
          id: "resp",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [],
        },
      };
      return;
    }
    throw new Error("interrupted");
  }
  const message = makeAssistantMessageFixture({
    content: [],
    stopReason: "stop",
    errorMessage: undefined,
  });
  await expect(
    processResponsesStream(wire(), message, source, model, {
      requestObservation,
      projectSnapshotText: projected ? (text) => text : undefined,
    }),
  ).rejects.toThrow(
    ending === "error"
      ? "interrupted"
      : providerError
        ? "explicit rejection"
        : eof
          ? "unresolved tool calls"
          : failed
            ? "rejected response"
            : rejected
              ? /tool call/i
              : "interrupted",
  );
  const error = makeAssistantMessageFixture({ stopReason: "error", errorMessage: "interrupted" });
  source.push({ type: "error", reason: "error", error });
  source.end(error);
  if (!readerReturn) {
    await read();
  }
  expect(delivered).toEqual(expected);
  expect(await exportedTiming()).toEqual({
    bound:
      (projected && expected.length) || (!rejected && expected[0] === preview) ? 40 : undefined,
    first:
      !projected && expected[0] === "ready"
        ? 40
        : rejected && expected.includes("ready")
          ? 60
          : undefined,
    generation: undefined,
  });
});

it.each([
  { order: "before", first: 40 },
  { order: "same", first: 60 },
  { order: "after", first: 80 },
  { order: "retained", finish: "stop", bound: 60 },
  { order: "length", stop: "length" },
  { order: "native", first: 60 },
  { order: "native promoted", finish: "stop", first: 60 },
  { order: "native truncated", stop: "length" },
  { order: "native replay", buffered: true, bound: 60 },
  { order: "native replay truncated", buffered: true, stop: "length" },
  { order: "native invalid set", finish: "tool_calls", stop: "error" },
  { order: "native invalid replay", finish: "tool_calls", stop: "error", buffered: true },
  { order: "native null at finish", finish: "tool_calls", stop: "error" },
  { order: "native null at EOF", stop: "error" },
  { order: "native interrupted", stop: "error", bound: 60 },
  { order: "native provider error", stop: "error" },
  { order: "native direct provider error", stop: "error" },
  { order: "native provider error replay", stop: "error", buffered: true },
  { order: "native provider error after text", stop: "error", first: 40 },
  { order: "recovered provider error", stop: "error" },
  { order: "native SDK connection", stop: "error", bound: 60 },
  { order: "native SDK abort", stop: "error", bound: 60 },
  { order: "native length interrupted", finish: "length", stop: "error" },
  { order: "recovered length interrupted", finish: "length", stop: "error" },
  { order: "native rejection interrupted", finish: "content_filter", stop: "error" },
  { order: "recovered before name only", finish: "tool_calls", stop: "error" },
  { order: "recovered before null", finish: "tool_calls", stop: "error" },
  { order: "recovered interrupted", stop: "error", bound: 60 },
  { order: "native after text", stop: "length", first: 40 },
  { order: "native before text", stop: "stop", bound: 100 },
  { order: "native with text", first: 60 },
] as const)(
  "settles Completions argument timing against the accepted reply: $order",
  async (row) => {
    const { order, stop = "toolUse", finish = stop === "toolUse" ? "tool_calls" : stop } = row;
    const nativeOnly = order.startsWith("native");
    const interrupted = order.endsWith("interrupted");
    const failure = order.includes("provider error")
      ? new APIError(undefined, { message: "provider rejected" }, undefined, new Headers())
      : order.endsWith("SDK connection")
        ? new APIConnectionError({})
        : order.endsWith("SDK abort")
          ? new APIUserAbortError()
          : undefined;
    const malformed = order.includes("null");
    const text = { content: "Answer" };
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const content =
      '<|DSML|tool_calls><|DSML|invoke name="read">{"path":"recovered.md"}</|DSML|invoke></|DSML|tool_calls>';
    const native = makeCompletionsToolDelta("call_native", "read", '{"path":"native.md"}');
    async function* wire() {
      if (order === "before" || order.endsWith("after text")) {
        now = start + 40;
        yield makeCompletionsChunk(order === "before" ? native : text);
      }
      now = start + 60;
      yield makeCompletionsChunk(
        nativeOnly ? native : order === "same" ? { content, ...native } : { content },
      );
      if (order === "after" || order === "native before text" || order === "native with text") {
        now = start + 80;
        yield makeCompletionsChunk(order === "after" ? native : text);
      }
      if (stop === "error") {
        now = start + 80;
        if (failure) {
          throw failure;
        }
        if (interrupted) {
          if (finish === "length" || finish === "content_filter") {
            yield makeCompletionsChunk({}, finish);
          }
          throw new Error("wire interrupted");
        }
        const invalid = malformed
          ? { name: "read", arguments: null }
          : order.endsWith("name only")
            ? { name: "read" }
            : { name: "", arguments: "{}" };
        yield makeCompletionsChunk({
          tool_calls: [{ index: 1, id: "second", type: "function", function: invalid }],
        });
      }
      now = start + 100;
      if (!order.endsWith("EOF")) {
        yield makeCompletionsChunk({}, finish);
      }
    }
    const source = createAssistantMessageEventStream();
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      async () => {
        const message = createAssistantOutput(openRouterModel);
        try {
          const terminalAt = await processCompletionsStream(
            wire(),
            message,
            openRouterModel,
            source,
            {
              ...(order === "native direct provider error"
                ? { mode: "direct" as const, beforeContentBlock: () => {} }
                : { mode: "managed" as const }),
              bufferedChunkCount: "buffered" in row ? 1 : 0,
            },
          );
          finalizeTransportStream({ stream: source, output: message, terminalAt });
        } catch (error) {
          failTransportStream({
            stream: source,
            output: message,
            error,
            cleanup: () =>
              finalizeOpenAICompletionsToolCalls(message, { allowSilentToolCallPromotion: false }),
          });
        }
        return source;
      },
      callContext(openRouterModel, "recovery", "model-call"),
    );
    const stream = await invoke(openRouterModel, { messages: [] });
    const accepted = [];
    const previews = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta" && event.buffered) {
        previews.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        accepted.push(event.toolCall);
      }
    }
    const result = await stream.result();
    const expected =
      stop !== "toolUse"
        ? []
        : [
            {
              type: "toolCall",
              name: "read",
              arguments: { path: order === "retained" ? "recovered.md" : "native.md" },
            },
          ];
    expect(accepted).toMatchObject(expected);
    expect(result.content).toMatchObject([
      ...expected,
      ...(order.endsWith(" text") ? [{ type: "text", text: text.content }] : []),
    ]);
    expect(result.stopReason).toBe(stop);
    if (stop === "error") {
      expect(result.errorMessage).toContain(
        failure
          ? failure.message
          : interrupted
            ? "wire interrupted"
            : malformed
              ? "malformed JSON arguments"
              : "incomplete or malformed tool call",
      );
    }
    if (nativeOnly) {
      expect(previews).toEqual("buffered" in row ? ['{"path":"native.md"}'] : []);
    }
    if (order === "after" || order === "retained" || order.startsWith("recovered ")) {
      expect(previews).toEqual(['{"path":"recovered.md"}']);
    }
    const first = "first" in row ? row.first : undefined;
    expect(await exportedTiming()).toEqual({
      bound: "bound" in row ? row.bound : undefined,
      first,
      generation: first === undefined || stop === "error" ? undefined : 100 - first,
    });
  },
);

it.each([
  "seed",
  "replaced",
  "live",
  "invalid",
  "drop",
  "seed drop",
  "eof",
  "seed eof",
  "open eof",
  "disabled",
  "seed disabled",
] as const)("Anthropic settles seed and live tool arguments: %s", async (mode) => {
  const disabled = mode.endsWith("disabled");
  if (disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const host = getAiTransportHost();
  const encoder = new TextEncoder();
  let input: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      input = controller;
    },
  });
  const send = (type: string, fields: Record<string, unknown> = {}) =>
    input.enqueue(
      encoder.encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n"),
    );
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  const eof = mode.endsWith("eof");
  const model = {
    ...anthropicModel,
    reasoning: false,
    ...(eof ? { provider: "synthetic", baseUrl: "https://example.test" } : {}),
  };
  const seed = mode.startsWith("seed") || mode === "replaced" || mode === "invalid";
  const dropped = mode.endsWith("drop") || eof;
  const invalid = mode === "invalid";
  const args = { query: mode === "seed" ? "draft" : "final" };
  const finish = () => {
    now = start + 100;
    if (eof) {
      if (mode !== "open eof") {
        send("content_block_stop", { index: 0 });
      }
      input.close();
      return;
    }
    if (dropped) {
      input.error(new Error("wire interrupted"));
      return;
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } });
    send("message_stop");
    input.close();
  };
  try {
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      createAnthropicMessagesTransportStreamFn(),
      callContext(model, "messages", "model-call"),
    );
    const stream = await invoke(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      { apiKey: "synthetic" },
    );
    const accepted = [];
    const delivered = [];
    const preview = invalid ? '{"query":"incomplete' : JSON.stringify(args);
    send("message_start", { message: { id: "message", usage: { input_tokens: 1 } } });
    for await (const event of stream) {
      if (disabled && (event.type === "toolcall_start" || event.type === "toolcall_delta")) {
        expect.soft(getAssistantEventTimes(event)).toBeUndefined();
        expect.soft(Boolean(event.buffered)).toBe(event.type === "toolcall_start" && seed);
      }
      if (event.type === "start") {
        now = start + 30;
        send("content_block_start", {
          index: 0,
          content_block: {
            type: "tool_use",
            id: "call",
            name: "read",
            input: seed ? { query: "draft" } : {},
          },
        });
      } else if (event.type === "toolcall_start") {
        if (mode === "seed") {
          finish();
        } else {
          now = start + 60;
          send("content_block_delta", {
            index: 0,
            delta: { type: "input_json_delta", partial_json: preview },
          });
        }
      } else if (event.type === "toolcall_delta") {
        delivered.push(event.delta);
        finish();
      } else if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    const reply = await stream.result();
    expect(delivered).toEqual(mode === "seed" ? [] : [preview]);
    expect(reply.stopReason, reply.errorMessage).toBe(invalid || dropped ? "error" : "toolUse");
    expect(accepted).toEqual(invalid || dropped ? [] : [args]);
    expect(reply.content).toMatchObject(
      invalid || dropped ? [] : [{ type: "toolCall", arguments: args }],
    );
    if (disabled) {
      await exportedTiming(true);
      return;
    }
    const exact = mode === "live" || mode === "replaced";
    expect(await exportedTiming()).toEqual({
      first: exact ? 60 : undefined,
      generation: exact ? 40 : undefined,
      bound: dropped ? (seed ? 30 : 60) : mode === "seed" ? 30 : undefined,
    });
  } finally {
    configureAiTransportHost(host);
  }
});

it.each([
  "accepted",
  "invalid",
  "return",
  "seeded",
  "invalid seed",
  "drop",
  "seed drop",
  "eof",
  "seed eof",
  "disabled",
  "seed disabled",
] as const)("Google Interactions settles tool timing at validation: %s", async (outcome) => {
  const disabled = outcome.endsWith("disabled");
  if (disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const model = makeProviderModelFixture<"google-interactions">({
    api: "google-interactions",
    provider: "google",
    id: "test",
    baseUrl: "https://example.test/v1beta",
  });
  const host = getAiTransportHost();
  const encoder = new TextEncoder();
  let input: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      input = controller;
    },
  });
  const send = (event: unknown) =>
    input.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  const seeded = outcome.includes("seed");
  const seedOnly = outcome === "seeded" || outcome === "seed disabled";
  const invalid = outcome.startsWith("invalid");
  const eof = outcome.endsWith("eof");
  const dropped = outcome.endsWith("drop") || eof;
  const finish = () => {
    now = start + 100;
    if (eof) {
      input.close();
      return;
    }
    if (dropped) {
      input.error(new Error("wire interrupted"));
      return;
    }
    send({ event_type: "step.stop" });
    send({
      event_type: "interaction.completed",
      interaction: { id: "response", status: "requires_action" },
    });
    input.close();
  };
  try {
    const call = wrapStreamFnWithDiagnosticModelCallEvents(
      () =>
        streamGoogleInteractions(
          model,
          { messages: [{ role: "user", content: "test", timestamp: 1 }] },
          { apiKey: "synthetic" },
        ),
      callContext(model, "interactions", "model-call"),
    );
    const stream = await call(model, { messages: [] });
    const args = { q: "ready" };
    const preview = invalid || eof ? '{"q":"unfinished' : JSON.stringify(args);
    const seen = [];
    const accepted = [];
    for await (const event of stream) {
      if (disabled && event.type.startsWith("toolcall_")) {
        expect.soft(getAssistantEventTimes(event)).toBeUndefined();
      }
      if (event.type === "start") {
        now = start + 40;
        send({
          event_type: "step.start",
          step: {
            type: "function_call",
            name: "read",
            id: "call",
            arguments: seeded ? args : {},
          },
        });
      } else if (event.type === "toolcall_start") {
        if (seedOnly) {
          finish();
        } else {
          now = start + 60;
          send({
            event_type: "step.delta",
            delta: { type: "arguments_delta", arguments: preview },
          });
        }
      } else if (event.type === "toolcall_delta") {
        seen.push(event.delta);
        if (outcome === "return") {
          break;
        }
        finish();
      } else if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    const interrupted = outcome === "return";
    if (interrupted) {
      finish();
    }
    const result = await stream.result();
    expect(seen).toEqual(seedOnly ? [] : [preview]);
    expect(result.stopReason, result.errorMessage).toBe(invalid || dropped ? "error" : "toolUse");
    if (invalid) {
      expect(result.errorCode).toBe("malformed_tool_call_arguments");
    } else if (eof) {
      expect(result.errorMessage).toMatch(/malformed JSON arguments|before a terminal event/);
    } else if (dropped) {
      expect(result.errorMessage).toContain("wire interrupted");
    } else {
      expect(result.content).toMatchObject([{ type: "toolCall", arguments: args }]);
    }
    expect(accepted).toEqual(invalid || interrupted || dropped ? [] : [args]);
    if (disabled) {
      await exportedTiming(true);
      return;
    }
    expect(await exportedTiming()).toEqual({
      bound: interrupted || dropped ? (seeded ? 40 : 60) : outcome === "seeded" ? 40 : undefined,
      first: outcome === "accepted" ? 60 : undefined,
      generation: outcome === "accepted" ? 40 : undefined,
    });
  } finally {
    configureAiTransportHost(host);
  }
});

it.each([
  { finish: "tool_calls", stop: "toolUse", disabled: true },
  { finish: "tool_calls", stop: "toolUse", disabled: true, buffered: true },
  { finish: "model_length", stop: "length" },
  { finish: "length", stop: "length", buffered: true },
  { finish: "stop", stop: "stop" },
  { finish: "tool_calls", stop: "toolUse", first: 60 },
  { finish: "tool_calls", stop: "toolUse", buffered: true, bound: 60 },
  { finish: "tool_calls", stop: "error", invalid: true },
  { finish: "model_length", stop: "length", text: true, first: 80 },
  { finish: "tool_calls", stop: "toolUse", text: true, first: 60 },
  { finish: "tool_calls", stop: "toolUse", early: true, bound: 60 },
  { finish: "tool_calls", stop: "toolUse", early: true, buffered: true, bound: 60 },
] as const)("Mistral settles arguments: $finish $stop $buffered $text $disabled", async (row) => {
  if (row.disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const model = makeProviderModelFixture<"mistral-conversations">({
    api: "mistral-conversations",
    provider: "mistral",
    id: "mistral-large-latest",
    baseUrl: "https://example.test",
  });
  const encoder = new TextEncoder();
  const response = new TransformStream<Uint8Array, Uint8Array>();
  const writer = response.writable.getWriter();
  const host = getAiTransportHost();
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async () =>
      new Response(response.readable, { headers: { "content-type": "text/event-stream" } }),
  });
  const send = (delta: unknown, finish_reason: string | null = null) =>
    writer.write(
      encoder.encode(
        "data: " +
          JSON.stringify({
            id: "mistral",
            object: "chat.completion.chunk",
            created: 1,
            model: model.id,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      ),
    );
  try {
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      () => streamMistral(model, { messages: [] }, { apiKey: "synthetic" }),
      callContext(model, "mistral", "model-call"),
    );
    const stream = await invoke(model, { messages: [] });
    const args = { path: "example.md" };
    const wireArgs = row.invalid ? "[]" : row.buffered ? args : JSON.stringify(args);
    const delivered = [];
    const accepted = [];
    const finish = async () => {
      now = start + 100;
      await send(row.early ? { content: "terminal" } : {}, row.finish);
      if (row.early) {
        return;
      }
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
    };
    for await (const event of stream) {
      if (event.type === "start") {
        now = start + 60;
        await send({
          tool_calls: [
            {
              id: "call00001",
              type: "function",
              index: 0,
              function: { name: "read", arguments: wireArgs },
            },
          ],
        });
      } else if (event.type === "toolcall_delta") {
        delivered.push(event.delta);
        if (row.disabled) {
          expect.soft(getAssistantEventTimes(event)).toBeUndefined();
          expect.soft(Boolean(event.buffered)).toBe(Boolean(row.buffered));
        }
        if (row.text) {
          now = start + 80;
          await send({ content: "ready" });
        } else {
          await finish();
        }
      } else if (event.type === "text_delta") {
        delivered.push(event.delta);
        if (row.early) {
          break;
        }
        await finish();
      } else if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    if (row.early) {
      expect(delivered).toEqual([JSON.stringify(args), "terminal"]);
      const timing = await exportedTiming();
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
      expect((await stream.result()).stopReason).toBe("toolUse");
      expect(timing).toEqual({ bound: 60, first: undefined, generation: undefined });
      return;
    }
    const result = await stream.result();
    expect(result.stopReason, result.errorMessage).toBe(row.stop);
    expect(delivered).toEqual([
      row.invalid ? "[]" : JSON.stringify(args),
      ...(row.text ? ["ready"] : []),
    ]);
    expect(accepted).toEqual(row.stop === "toolUse" ? [args] : []);
    expect(result.content).toMatchObject([
      ...(row.stop === "toolUse" ? [{ type: "toolCall", arguments: args }] : []),
      ...(row.text ? [{ type: "text", text: "ready" }] : []),
    ]);
    if (row.disabled) {
      await exportedTiming(true);
      return;
    }
    expect(await exportedTiming()).toEqual({
      first: row.first,
      bound: row.bound,
      generation: row.first === undefined ? undefined : 100 - row.first,
    });
  } finally {
    configureAiTransportHost(host);
  }
});

it.each(
  ["immediate", "queued"].flatMap((schedule) => [
    { schedule, buffered: 0, keep: false },
    { schedule, buffered: 1, keep: false },
    { schedule, buffered: 1, keep: true },
    { schedule, buffered: 2, keep: true },
    { schedule, buffered: 2, keep: false },
    { schedule, buffered: 2, keep: false, partial: true },
    { schedule, buffered: 1, keep: false, copied: true },
  ]),
)(
  "managed Completions retains the first surviving append: $schedule / buffered=$buffered / keep=$keep",
  async (row) => {
    const { schedule, buffered, keep } = row;
    const partial = "partial" in row && row.partial;
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const source = createAssistantMessageEventStream();
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: [{ from: keep ? "absent" : /DRAFT/g, to: "" }],
      }),
      callContext(openRouterModel, "append", "model-call"),
    );
    const stream = await invoke(openRouterModel, { messages: [] });
    const reader = stream[Symbol.asyncIterator]();
    const delivered: string[] = [];
    async function readDelta() {
      for (;;) {
        const next = await reader.next();
        if (next.done) {
          return false;
        }
        if (next.value.type === "text_delta") {
          delivered.push(next.value.delta);
          return true;
        }
      }
    }
    async function* wire() {
      for (const [at, content] of [
        ...(buffered === 2
          ? ([
              [55, "DRAFT"],
              [60, partial ? "Keep" : "DRAFT"],
            ] as const)
          : ([[60, "DRAFT"]] as const)),
        [70, "Ready"],
        [80, "!"],
      ] as const) {
        now = start + at;
        yield makeCompletionsChunk({ content });
        if (schedule === "immediate") {
          expect(await readDelta()).toBe(true);
        }
      }
      now = start + 100;
      yield makeCompletionsChunk({}, "stop");
    }
    const message = createAssistantOutput(openRouterModel);
    const sink: Parameters<typeof processCompletionsStream>[3] =
      "copied" in row
        ? {
            push(event) {
              if (event.type === "text_delta" && event.buffered) {
                const copy = { ...event };
                copyAssistantEventTimes(event, copy, true);
                source.push(copy);
              } else {
                source.push(event);
              }
            },
          }
        : source;
    const terminalAt = await processCompletionsStream(wire(), message, openRouterModel, sink, {
      mode: "managed",
      bufferedChunkCount: buffered,
    });
    finalizeTransportStream({ stream: source, output: message, terminalAt });
    while (await readDelta()) {}
    const drafts = partial
      ? ["", "Keep"]
      : Array.from({ length: buffered === 2 ? 2 : 1 }, () => (keep ? "DRAFT" : ""));
    const text = drafts.join("") + "Ready!";
    expect(delivered).toEqual(schedule === "queued" ? [text] : [...drafts, "Ready", "!"]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
    expect(await exportedTiming()).toEqual(
      keep || partial
        ? { first: undefined, generation: undefined, bound: buffered === 2 && !partial ? 55 : 60 }
        : { first: 70, generation: 30, bound: undefined },
    );
  },
);

it.each([
  "open eof",
  "sealed eof",
  "transport error",
  "invalid",
  "unsealed",
  "accepted",
  "content_filtered",
  "guardrail_intervened",
  "refusal",
] as const)("native Bedrock resolves tool previews at validation: %s", async (mode) => {
  const clock = producerClock();
  const { signal } = new AbortController();
  const times = [20, 30, 60, 80, 100];
  const stopClock = onLlmRequestActivity(signal, () =>
    clock.mockReturnValue(start + (times.shift() ?? 100)),
  );
  const model = bedrockModel();
  const input = mode === "invalid" || mode === "open eof" ? '{"q":"unfinished' : '{"q":"ready"}';
  const interrupted = mode.endsWith("eof") || mode === "transport error";
  const valid = mode === "accepted";
  mockStream([
    startEvent,
    {
      contentBlockStart: {
        contentBlockIndex: 0,
        start: { toolUse: { toolUseId: "call", name: "read" } },
      },
    },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input } } } },
    ...(mode === "unsealed" || mode === "open eof"
      ? []
      : [{ contentBlockStop: { contentBlockIndex: 0 } }]),
    ...(mode === "transport error"
      ? [{ modelStreamErrorException: new Error("wire interrupted") }]
      : interrupted
        ? []
        : [
            {
              messageStop: {
                stopReason:
                  mode === "content_filtered" ||
                  mode === "guardrail_intervened" ||
                  mode === "refusal"
                    ? mode
                    : "tool_use",
              },
            },
          ]),
  ]);
  try {
    const call = wrapStreamFnWithDiagnosticModelCallEvents(
      (_model, context, options) =>
        streamBedrockForTest(model, context, { ...options, region: "us-east-1" }),
      callContext(model, "bedrock", "model-call"),
    );
    const stream = await call(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      { signal },
    );
    const previews = [];
    const accepted = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        previews.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    const reply = await stream.result();
    expect(previews).toEqual([input]);
    expect(accepted).toEqual(valid ? [{ q: "ready" }] : []);
    expect(reply.stopReason, reply.errorMessage).toBe(valid ? "toolUse" : "error");
    expect(reply.content).toMatchObject(
      valid ? [{ type: "toolCall", arguments: { q: "ready" } }] : [],
    );
    if (mode.endsWith("eof")) {
      expect(reply.errorMessage).toContain("before messageStop");
    }
    if (mode === "invalid") {
      expect(reply.errorCode).toBe("malformed_tool_call_arguments");
    }
    expect(await exportedTiming()).toEqual({
      first: valid ? 60 : undefined,
      generation: valid ? 40 : undefined,
      bound: interrupted ? 60 : undefined,
    });
  } finally {
    stopClock();
  }
});

it.each(
  [true, false].flatMap((seed) =>
    [true, false].flatMap((accepted) =>
      [true, false].flatMap((raw) =>
        [false, true].map((resultOnly) => ({ seed, accepted, raw, resultOnly })),
      ),
    ),
  ),
)(
  "unmarked SDK tool preview: seed=$seed accepted=$accepted raw=$raw result=$resultOnly",
  async ({ seed, accepted, raw, resultOnly }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const call = wrapStreamFnWithDiagnosticModelCallEvents(
      () => source,
      callContext(openRouterModel, "sdk", "model-call"),
    );
    const stream = await call(openRouterModel, { messages: [] });
    const args = { q: "ready" };
    const tool = { type: "toolCall" as const, id: "call", name: "read", arguments: args };
    const partial = makeAssistantMessageFixture({
      content: [raw ? { ...tool, partialJson: JSON.stringify(args) } : tool],
    });
    clock.mockReturnValue(start + 60);
    source.push({
      type: "toolcall_start",
      contentIndex: 0,
      partial,
      ...(seed ? { buffered: true as const } : {}),
    });
    if (!seed) {
      source.push({
        type: "toolcall_delta",
        contentIndex: 0,
        partial,
        delta: JSON.stringify(args),
      });
    }
    const textOnly = !raw && !accepted;
    if (textOnly) {
      clock.mockReturnValue(start + 80);
      source.push({ type: "text_delta", contentIndex: 1, delta: "ready" });
    }
    clock.mockReturnValue(start + 100);
    if (textOnly) {
      const message = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "ready" }],
      });
      if (resultOnly) {
        source.end(message);
      } else {
        source.push({ type: "done", reason: "stop", message });
      }
    } else if (accepted) {
      const message = makeAssistantMessageFixture({ stopReason: "toolUse", content: [tool] });
      if (resultOnly) {
        source.end(message);
      } else {
        source.push({ type: "toolcall_end", toolCall: tool, partial: message, contentIndex: 0 });
        source.push({ type: "done", reason: "toolUse", message });
      }
    } else {
      const error = makeAssistantMessageFixture({
        stopReason: "error",
        content: [],
        errorMessage: "invalid arguments",
      });
      if (resultOnly) {
        source.end(error);
      } else {
        source.push({ type: "error", reason: "error", error });
      }
    }
    if (!resultOnly) {
      source.end();
    }
    const confirmed = [];
    for await (const event of stream) {
      if (event.type === "toolcall_end") {
        confirmed.push(event.toolCall);
      }
    }
    expect(confirmed).toEqual(accepted && !resultOnly ? [tool] : []);
    expect((await stream.result()).content).toEqual(
      textOnly ? [{ type: "text", text: "ready" }] : accepted ? [tool] : [],
    );
    expect(await exportedTiming()).toEqual({
      first: textOnly ? 80 : accepted && !seed ? 60 : undefined,
      generation: textOnly ? 20 : accepted && !seed ? 40 : undefined,
      bound: accepted && seed ? 60 : undefined,
    });
  },
);

it.each([
  "dropped",
  "retained",
  "interrupted",
  "admitted stop",
  "explicit admitted",
  "explicit rejected",
  "explicit mismatch",
  "explicit mutated",
  "explicit shared",
  "explicit shared mutation",
  "mixed interrupted",
  "admitted error",
  "rejected error",
  "mismatched error",
  "text bound",
])("tool reply authority: %s", async (mode) => {
  const clock = producerClock();
  const tool: ToolCall = {
    type: "toolCall",
    id: "call",
    name: "read",
    async: true,
    arguments: { q: "draft" },
  };
  const partial = makeAssistantMessageFixture({ stopReason: "toolUse", content: [tool] });
  const error = mode.endsWith("error");
  const explicit = mode.startsWith("explicit ");
  const mixed = mode === "mixed interrupted";
  const interrupted = mode === "interrupted" || mixed;
  const result =
    mode === "retained"
      ? partial
      : makeAssistantMessageFixture({
          stopReason: error ? "error" : explicit ? "length" : "stop",
          content: [],
        });
  const readResult = vi.fn(async () => result);
  const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
    (_model, _ctx, options) => {
      const observation = providerRequestObservation.get(options);
      if (observation && (mode.startsWith("admitted") || error || explicit)) {
        observation.allowsToolTiming = () => true;
        observation.admittedToolAt = () =>
          mode === "explicit mismatch"
            ? { ...tool, id: "other" }
            : mode === "mismatched error"
              ? { ...tool, arguments: { q: "other" } }
              : tool;
      }
      const source = createAssistantMessageEventStream();
      clock.mockReturnValue(start + 40);
      const sharedDecision = { confirmed: true };
      if (mode === "explicit shared") {
        source.push(
          {
            type: "toolcall_start",
            contentIndex: 0,
            partial: makeAssistantMessageFixture({ content: [{ ...tool, name: "" }] }),
            buffered: true,
          },
          { toolAcceptance: sharedDecision },
        );
      } else if (mode === "explicit mutated" || mode === "explicit shared mutation") {
        partial.content[0] = { ...tool, id: "before" };
        source.push(
          {
            type: "toolcall_delta",
            contentIndex: 0,
            partial,
            delta: JSON.stringify(tool.arguments),
          },
          { toolAcceptance: sharedDecision },
        );
        partial.content[0] = tool;
      } else if (mixed) {
        source.push(
          { type: "toolcall_start", contentIndex: 0, partial, buffered: true },
          { toolAcceptance: { confirmed: true } },
        );
      } else {
        source.push(
          {
            type: "toolcall_delta",
            contentIndex: 0,
            partial,
            delta: JSON.stringify(tool.arguments),
          },
          explicit
            ? { toolAcceptance: { confirmed: mode !== "explicit rejected" } }
            : mode === "rejected error"
              ? { toolAcceptance: { confirmed: false } }
              : undefined,
        );
      }
      clock.mockReturnValue(start + 60);
      source.push(
        { type: "toolcall_end", contentIndex: 0, partial, toolCall: tool },
        mode.startsWith("explicit shared")
          ? { toolAcceptance: sharedDecision }
          : explicit
            ? { toolAcceptance: { confirmed: mode !== "explicit rejected" } }
            : mode === "rejected error"
              ? { toolAcceptance: { confirmed: false } }
              : undefined,
      );
      if (mode === "text bound") {
        clock.mockReturnValue(start + 70);
        source.push({ type: "text_delta", contentIndex: 1, delta: "live", buffered: true });
      }
      clock.mockReturnValue(start + 100);
      if (error) {
        source.push({ type: "error", reason: "error", error: result });
      } else {
        source.push({ type: "done", reason: "toolUse", message: partial });
      }
      source.end(result);
      return { result: readResult, [Symbol.asyncIterator]: () => source[Symbol.asyncIterator]() };
    },
    callContext(openRouterModel, "authority", "model"),
  );
  const stream = await invoke(openRouterModel, { messages: [] });
  const ends = [];
  for await (const event of stream) {
    if (event.type === "toolcall_end") {
      ends.push(event.toolCall);
    }
    if (event.type === "done" && interrupted) {
      break;
    }
  }
  expect(ends).toEqual([tool]);
  if (interrupted) {
    expect(readResult).not.toHaveBeenCalled();
  }
  expect(await stream.result()).toBe(result);
  const accepted = mode === "retained" || mode === "admitted stop" || mode === "explicit admitted";
  expect(await exportedTiming()).toEqual({
    first: accepted ? 40 : undefined,
    bound:
      mode.startsWith("explicit shared") || mode === "explicit mutated"
        ? 60
        : mode === "text bound"
          ? 70
          : interrupted || mode === "admitted error"
            ? 40
            : undefined,
    generation: accepted ? 60 : undefined,
  });
});

it.each([
  "eager mutation",
  "prebuilt mutation",
  "delayed mutation",
  "bound mutation",
  "empty name",
  "producer rejection",
  "restart",
  "override",
  "override retained",
])("implicit tool observation: %s", async (mode) => {
  const clock = producerClock();
  const draft: ToolCall = {
    type: "toolCall",
    id: "call",
    name: mode === "empty name" ? "" : "read",
    arguments: { q: "draft" },
    async: true,
  };
  const final = { ...draft, arguments: { q: "final" } };
  const partial = makeAssistantMessageFixture({ content: [draft] });
  const error = mode === "producer rejection";
  const override = mode.startsWith("override");
  const message = makeAssistantMessageFixture({
    stopReason: error ? "error" : mode === "empty name" ? "stop" : "toolUse",
    content: error || mode === "empty name" ? [] : [final, { type: "text", text: "live" }],
  });
  const before = createAssistantMessageEventStream();
  function emit(source: ReturnType<typeof createAssistantMessageEventStream>) {
    clock.mockReturnValue(start + 40);
    if (mode.endsWith("mutation") || mode === "empty name") {
      source.push(
        { type: "toolcall_start", contentIndex: 0, partial, buffered: true },
        { snapshotAt: start + 40 },
      );
      draft.arguments.q = "final";
    } else if (error) {
      source.push(
        { type: "toolcall_end", contentIndex: 0, partial, toolCall: draft },
        { toolAcceptance: { confirmed: false } },
      );
    } else {
      source.push({
        type: "toolcall_delta",
        contentIndex: 0,
        partial,
        delta: JSON.stringify(draft.arguments),
      });
      if (mode === "restart") {
        clock.mockReturnValue(start + 50);
        source.push({ type: "start", partial: message });
        clock.mockReturnValue(start + 60);
        source.push({
          type: "toolcall_delta",
          contentIndex: 0,
          partial: message,
          delta: JSON.stringify(final.arguments),
        });
      }
    }
    if (!error && mode !== "empty name") {
      clock.mockReturnValue(start + 80);
      source.push({ type: "text_delta", contentIndex: 1, delta: "live" });
    }
    clock.mockReturnValue(start + 100);
    if (error) {
      source.push({ type: "error", reason: "error", error: message });
    } else {
      const completed =
        mode === "override"
          ? makeAssistantMessageFixture({
              stopReason: "toolUse",
              content: [draft, { type: "text", text: "live" }],
            })
          : message;
      source.push({
        type: "done",
        reason: completed.stopReason === "stop" ? "stop" : "toolUse",
        message: completed,
      });
    }
    source.end(message);
  }
  const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
    async (_model, _context, options) => {
      const observation = providerRequestObservation.get(options);
      if (error && observation) {
        observation.requireToolAdmission = true;
        observation.allowsToolTiming = () => true;
      }
      if (mode === "delayed mutation") {
        await Promise.resolve();
      }
      const source =
        mode === "bound mutation" || mode === "prebuilt mutation"
          ? before
          : createAssistantMessageEventStream();
      if (mode !== "bound mutation") {
        emit(source);
      }
      return override
        ? {
            result: async () => message,
            [Symbol.asyncIterator]: () => source[Symbol.asyncIterator](),
          }
        : source;
    },
    callContext(openRouterModel, "tool-observation", "model"),
  );
  const stream = await invoke(openRouterModel, { messages: [] });
  if (mode === "bound mutation") {
    emit(before);
  }
  const seen = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      seen.push(event.delta);
    }
  }
  expect(seen).toEqual(error || mode === "empty name" ? [] : ["live"]);
  expect(await stream.result()).toBe(message);
  const first = error || mode === "empty name" ? undefined : mode === "restart" ? 60 : 80;
  expect(await exportedTiming()).toEqual({
    first,
    bound: undefined,
    generation: first === undefined ? undefined : 100 - first,
  });
});

it.each(
  ["live", "seed", "end"].flatMap((source) =>
    [
      "accepted",
      "revised",
      "other",
      "dropped",
      "error",
      "interrupted",
      "result",
      "result revised",
      "async",
      "length",
      "stop",
    ].map((ending) => ({ source, ending })),
  ),
)("read-only tool timing: $source / $ending", async ({ source, ending }) => {
  const clock = producerClock();
  const tool: ToolCall = {
    type: "toolCall",
    id: "read-id",
    name: "read",
    arguments: { q: "draft" },
  };
  const accepted = ending === "accepted" || ending === "result" || ending === "async";
  const rejected = ending === "error";
  const interrupted = ending === "interrupted";
  const retained: ToolCall = {
    ...tool,
    id: ending === "other" ? "new-id" : tool.id,
    arguments: ending.endsWith("revised") ? { q: "final" } : tool.arguments,
    ...(ending === "async" ? { async: true } : {}),
  };
  const reason =
    ending === "length" || ending === "async"
      ? "length"
      : ending === "stop" || ending === "dropped"
        ? "stop"
        : "toolUse";
  const partial = makeAssistantMessageFixture({ content: [tool] });
  const message = makeAssistantMessageFixture({
    stopReason: rejected ? "error" : reason,
    content: rejected
      ? []
      : [...(ending === "dropped" ? [] : [retained]), { type: "text", text: "live" }],
  });
  const readResult = vi.fn(async () => message);
  const readonly = Object.freeze({
    result: readResult,
    async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
      clock.mockReturnValue(start + 60);
      if (source === "live") {
        yield Object.freeze({
          type: "toolcall_delta" as const,
          contentIndex: 0,
          partial,
          delta: JSON.stringify(tool.arguments),
        });
      } else if (source === "seed") {
        yield { type: "toolcall_start", contentIndex: 0, partial, buffered: true };
      } else {
        yield { type: "toolcall_end", contentIndex: 0, partial, toolCall: tool };
      }
      if (rejected) {
        clock.mockReturnValue(start + 100);
        yield { type: "error", reason: "error", error: message };
        return;
      }
      clock.mockReturnValue(start + 80);
      yield { type: "text_delta", contentIndex: 1, delta: "live" };
      clock.mockReturnValue(start + 100);
      if (!ending.startsWith("result")) {
        yield { type: "done", reason, message };
      }
    },
  });
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    () => readonly,
    callContext(openRouterModel, "readonly", "model"),
  )(openRouterModel, { messages: [] });
  const seen = [];
  for await (const event of stream) {
    seen.push(event.type);
    if (interrupted) {
      break;
    }
  }
  expect(seen).toEqual([
    source === "live" ? "toolcall_delta" : source === "seed" ? "toolcall_start" : "toolcall_end",
    ...(interrupted
      ? []
      : rejected
        ? ["error"]
        : ending.startsWith("result")
          ? ["text_delta"]
          : ["text_delta", "done"]),
  ]);
  if (interrupted) {
    expect(readResult).not.toHaveBeenCalled();
  } else {
    expect(await stream.result()).toBe(message);
  }
  const first =
    rejected || interrupted ? undefined : !accepted ? 80 : source === "live" ? 60 : undefined;
  expect(await exportedTiming()).toEqual({
    first,
    bound: interrupted || (accepted && source !== "live") ? 60 : undefined,
    generation: first === undefined || ending.startsWith("result") ? undefined : 100 - first,
  });
});

it.each(["name", "id"])("SDK retained preview: replaced %s before error", async (field) => {
  const source = createAssistantMessageEventStream();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    () => source,
    callContext(openRouterModel, "replaced", "sdk"),
  )(openRouterModel, { messages: [] });
  const tool = { type: "toolCall" as const, id: "call", name: "read", arguments: {} };
  const parts = ['{"q":"', 'old"}', '{"q":'];
  for (const [index, delta] of parts.entries()) {
    const partial = makeAssistantMessageFixture({
      content: [index === 2 ? { ...tool, [field]: "changed" } : tool],
    });
    source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta });
  }
  const error = makeAssistantMessageFixture({
    stopReason: "error",
    content: [],
    errorMessage: "rejected",
  });
  source.push({ type: "error", reason: "error", error });
  source.end(error);
  const seen = [];
  for await (const ev of stream) {
    if (ev.type === "toolcall_delta") {
      seen.push(ev.delta);
    }
  }
  expect(seen).toEqual(parts);
  expect((await stream.result()).content).toEqual([]);
  expect(await exportedTiming()).toEqual({
    bound: undefined,
    first: undefined,
    generation: undefined,
  });
});

it.each(
  (["length", "stop"] as const).flatMap((reason) =>
    [false, true].flatMap((resultOnly) =>
      [
        "async",
        "ordinary",
        "replaced",
        "revised",
        "split retained",
        "split revised",
        "formatted",
        "renamed",
        "seed retained",
        "seed revised",
        "late revised",
        "early revised",
        "early retained",
        ...["timed", "untimed", "timedDelta", "snapshotEnd"].flatMap((end) =>
          ["complete", "partial", "fragmented"].flatMap((fragment) =>
            ["retained", "revised", "shared", "dropped"].map((final) =>
              [end, fragment, final].join(" "),
            ),
          ),
        ),
        "nested revised",
        "nested retained",
        "prefix retained",
        "prefix revised",
        "signature retained",
        "signature revised",
        "signature after end",
        "buffered object",
        "prefix end revised",
        "snapshot only revised",
        "snapshot only retained",
        "snapshot earlier",
        "snapshot earlier revised",
        "syntax shared",
        "syntax revised",
        "seed syntax revised",
        "seed syntax shared",
        "spaced complete",
        "range key",
        "range value",
        "middle exact",
        "middle formatted",
        "middle shared",
        "middle revised",
        "tail shared",
        "backdated retained",
        "backdated revised",
        "backdated buffered retained",
        "backdated buffered revised",
        ...(resultOnly ? [] : ["ended retained", "ended revised"]),
      ].map((mode) => ({ reason, resultOnly, mode })),
    ),
  ),
)(
  "SDK retained preview: $reason $mode result=$resultOnly",
  async ({ reason, resultOnly, mode }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      () => source,
      callContext(openRouterModel, "sdk", "model-call"),
    )(openRouterModel, { messages: [] });
    const tool = { type: "toolCall" as const, id: "call", name: "read", arguments: { q: "ready" } };
    const terminalCase =
      mode.startsWith("timed ") ||
      mode.startsWith("untimed ") ||
      mode.startsWith("timedDelta ") ||
      mode.startsWith("snapshotEnd ");
    const dropped = mode.endsWith(" dropped");
    const retained = {
      ...tool,
      ...(mode !== "ordinary" ? { async: true as const } : {}),
      id: mode === "replaced" ? "other" : "call",
      name: mode === "renamed" ? "different" : tool.name,
      arguments: mode.startsWith("range ")
        ? { a: 1, b: 2, c: "new" }
        : mode.startsWith("seed syntax ")
          ? { page: 1, q: mode.endsWith(" shared") ? "read later" : "new" }
          : mode.endsWith(" shared")
            ? { q: "read later" }
            : mode === "nested revised"
              ? { status: "open" }
              : mode === "nested retained"
                ? { filters: { status: "open" } }
                : mode.endsWith("revised")
                  ? { q: "final" }
                  : tool.arguments,
      ...(mode.startsWith("signature ")
        ? { argumentsSignature: { value: JSON.stringify(tool.arguments), raw: '{"q": "ready"}' } }
        : {}),
    };
    const partial = makeAssistantMessageFixture({ content: [tool] });
    if (mode.startsWith("snapshot only ") || mode.startsWith("seed syntax ")) {
      clock.mockReturnValue(start + 40);
      source.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: makeAssistantMessageFixture({
          content: [{ ...tool, partialJson: mode.startsWith("seed syntax ") ? '{"page":1' : "" }],
        }),
      });
    }
    if (mode === "buffered object") {
      clock.mockReturnValue(start + 40);
      source.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: makeAssistantMessageFixture({ content: [{ ...tool, arguments: {} }] }),
        buffered: true,
      });
    }
    if (mode.startsWith("nested ")) {
      clock.mockReturnValue(start + 40);
      source.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: makeAssistantMessageFixture({
          content: [{ ...tool, partialJson: '{"filters":' }],
        }),
      });
    }
    if (mode.startsWith("prefix ")) {
      clock.mockReturnValue(start + 40);
      source.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: makeAssistantMessageFixture({ content: [{ ...tool, partialJson: '{"q":' }] }),
      });
    }
    clock.mockReturnValue(start + 60);
    const backdated = mode.startsWith("backdated ");
    const heldText = mode.startsWith("backdated buffered ");
    const middle = mode.startsWith("middle ");
    const fragments = mode.startsWith("range ")
      ? [
          '{"a":1,"b":2',
          mode === "range key" ? ',"c":' : ',"c":"n',
          mode === "range key" ? '"old"}' : 'ow"}',
        ]
      : middle || mode === "tail shared"
        ? ['{"q":"r', "ea", "dy", mode === "middle formatted" ? '" }' : '"}']
        : mode === "spaced complete"
          ? ['{"q":"', "ready", '" }']
          : backdated || mode.startsWith("snapshot only ")
            ? []
            : mode.includes("syntax ")
              ? [mode.startsWith("seed syntax ") ? ',"q":"' : '{"q":"', "rea", 'dy"}']
              : mode.includes(" fragmented ")
                ? ['{"q":"rea', 'dy"}']
                : mode.includes(" partial ")
                  ? ['{"q":"rea']
                  : mode.startsWith("nested ")
                    ? ['{"status":']
                    : mode.startsWith("prefix ")
                      ? ['"ready"}']
                      : mode.startsWith("signature ")
                        ? ['{"q": "rea']
                        : mode.startsWith("split ")
                          ? ['{"q":"', 'ready"}']
                          : [
                              mode === "formatted"
                                ? '{ "q": "ready" }'
                                : JSON.stringify(tool.arguments),
                            ];
    if (mode === "prefix end revised") {
      source.push({
        type: "toolcall_end",
        contentIndex: 0,
        partial,
        toolCall: { ...tool, async: true, partialJson: '{"q":' },
      });
    } else if (mode === "seed revised" || mode === "seed retained") {
      source.push({ type: "toolcall_start", contentIndex: 0, partial, buffered: true });
    } else {
      for (const delta of fragments) {
        source.push(
          { type: "toolcall_delta", contentIndex: 0, partial, delta },
          (mode.startsWith("range ") && delta === fragments[1]) ||
            (middle && delta === "ea") ||
            (mode === "tail shared" && delta === "dy")
            ? { snapshotAt: start + 40 }
            : mode.startsWith("timedDelta ")
              ? { snapshotAt: start + 55, provisional: true }
              : undefined,
        );
        clock.mockReturnValue(start + 70);
      }
    }
    if (mode.startsWith("snapshot ")) {
      clock.mockReturnValue(start + 70);
      source.push(
        { type: "toolcall_end", contentIndex: 0, partial, toolCall: { ...tool, async: true } },
        { snapshotAt: start + 40 },
      );
    }
    if (terminalCase) {
      source.push(
        { type: "toolcall_end", contentIndex: 0, partial, toolCall: { ...tool, async: true } },
        mode.startsWith("snapshotEnd ")
          ? { snapshotAt: start + 70 }
          : mode.startsWith("timed")
            ? { snapshotAt: start + 70, provisional: true }
            : undefined,
      );
    }
    if (mode.startsWith("early ") || mode === "signature after end") {
      source.push({
        type: "toolcall_end",
        contentIndex: 0,
        partial,
        toolCall: { ...tool, async: true },
      });
    }
    clock.mockReturnValue(start + 80);
    source.push({
      type: "text_delta",
      contentIndex: 1,
      delta: "ready",
      ...(heldText ? { buffered: true as const } : {}),
    });
    if (backdated) {
      clock.mockReturnValue(start + 90);
      source.push(
        { type: "toolcall_end", contentIndex: 0, partial, toolCall: { ...tool, async: true } },
        { snapshotAt: start + 40 },
      );
    }
    clock.mockReturnValue(start + 100);
    const message = makeAssistantMessageFixture({
      stopReason: reason,
      content: [...(dropped ? [] : [retained]), { type: "text", text: "ready" }],
    });
    if (mode === "late revised") {
      source.push({
        type: "toolcall_end",
        contentIndex: 0,
        partial,
        toolCall: { ...tool, async: true },
      });
    }
    if (mode.startsWith("ended ")) {
      source.push({ type: "toolcall_end", contentIndex: 0, partial: message, toolCall: retained });
    }
    if (!resultOnly) {
      source.push({ type: "done", reason, message });
    }
    source.end(message);
    const deltas = [];
    const argumentsSeen = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        deltas.push(event.delta);
      } else if (event.type === "toolcall_delta") {
        argumentsSeen.push(event.delta);
      }
    }
    expect(deltas).toEqual(["ready"]);
    expect(argumentsSeen).toEqual(
      ["seed retained", "seed revised", "prefix end revised"].includes(mode) ? [] : fragments,
    );
    expect((await stream.result()).content).toEqual([
      ...(dropped ? [] : [retained]),
      { type: "text", text: "ready" },
    ]);
    const snapshot =
      mode === "snapshot earlier" ||
      mode === "snapshot only retained" ||
      (backdated && mode.endsWith(" retained")) ||
      (middle && mode !== "middle revised") ||
      mode === "range value";
    const first =
      snapshot || heldText
        ? undefined
        : mode.endsWith("syntax shared")
          ? 70
          : terminalCase
            ? mode.endsWith(" retained") ||
              mode.endsWith(" partial shared") ||
              mode.endsWith(" fragmented shared")
              ? 60
              : 80
            : mode === "seed retained"
              ? undefined
              : [
                    "async",
                    "split retained",
                    "spaced complete",
                    "tail shared",
                    "range key",
                    "formatted",
                    "ended retained",
                    "prefix retained",
                    "signature retained",
                    "early retained",
                    "nested retained",
                    "signature after end",
                    "buffered object",
                  ].includes(mode)
                ? 60
                : 80;
    expect(await exportedTiming()).toEqual({
      first,
      generation: first === undefined ? undefined : 100 - first,
      bound: snapshot ? 40 : heldText ? 80 : mode === "seed retained" ? 60 : undefined,
    });
  },
);

it.each(
  (["sdk", "managed"] as const).flatMap((profile) =>
    [
      "STOP",
      "MAX_TOKENS",
      "CONTINUATION",
      "SAFETY",
      "blocked",
      "eof",
      "disconnect",
      "MAX_TOKENS disconnect",
      "SAFETY disconnect",
    ].flatMap((ending) => [false, true].map((text) => ({ profile, ending, text }))),
  ),
)(
  "GenerateContent tool decision: $profile / $ending / text=$text",
  async ({ profile, ending, text }) => {
    const clock = producerClock();
    const model = makeProviderModelFixture({
      api: "google-generative-ai",
      provider: "google",
      id: "fixture",
      baseUrl: "https://example.test",
    });
    const args = { q: "ready" };
    const interrupted = ending === "eof" || ending === "disconnect";
    const accepted = ending === "STOP";
    const length = ending === "MAX_TOKENS" || ending === "CONTINUATION";
    async function* chunks() {
      clock.mockReturnValue(start + 60);
      yield {
        candidates: [
          { content: { parts: [{ functionCall: { name: "read", id: "call", args } }] } },
        ],
      };
      if (text) {
        clock.mockReturnValue(start + 80);
        yield { candidates: [{ content: { parts: [{ text: "visible" }] } }] };
      }
      clock.mockReturnValue(start + 100);
      if (ending === "blocked") {
        yield { promptFeedback: { blockReason: "SAFETY" } };
      } else if (!interrupted) {
        yield { candidates: [{ finishReason: ending.split(" ")[0] }] };
      }
      if (ending.endsWith("disconnect")) {
        throw new Error("wire interrupted");
      }
    }
    const source = createAssistantMessageEventStream();
    const output = makeAssistantMessageFixture({
      content: [],
      stopReason: "stop",
      errorMessage: undefined,
    });
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      () => source,
      callContext(model, "generate", "model-call"),
    );
    const stream = await invoke(model, { messages: [] });
    await consumeGoogleGenerateContentStream({
      chunks: chunks(),
      stream: source,
      output,
      model,
      profile,
      nextToolCallId: () => "generated",
    }).catch((error: unknown) => failTransportStream({ stream: source, output, error }));
    const delivered = [];
    for await (const event of stream) {
      if (event.type === "toolcall_end") {
        delivered.push(event.toolCall.arguments);
      }
      if (event.type === "text_delta") {
        delivered.push(event.delta);
      }
    }
    const reply = await stream.result();
    expect(delivered).toEqual(text ? [args, "visible"] : [args]);
    expect(reply.stopReason, reply.errorMessage).toBe(
      accepted ? "toolUse" : length ? "length" : "error",
    );
    expect(reply.content.filter((item) => item.type === "text").map((item) => item.text)).toEqual(
      text ? ["visible"] : [],
    );
    const first = text && !accepted && !interrupted ? 80 : undefined;
    expect(await exportedTiming()).toEqual({
      first,
      bound: accepted || interrupted ? 60 : undefined,
      generation: length && text ? 20 : undefined,
    });
  },
);

it.each(
  [
    { api: "mistral", outcome: "ambiguous", error: "continuation is ambiguous" },
    { api: "mistral", outcome: "conflict", error: "identities conflict" },
    { api: "mistral", outcome: "rename", error: "changed function name" },
    { api: "mistral", outcome: "disconnect", error: "socket lost" },
    { api: "completions", outcome: "text cap", error: "post-tool-call delta buffer limit" },
    { api: "completions", outcome: "recovery cap", error: "DSML recovery buffer limit" },
    { api: "completions", outcome: "nested recovery", error: "Nested DeepSeek DSML" },
    { api: "completions", outcome: "argument cap", error: "tool-call argument buffer limit" },
    { api: "completions", outcome: "disconnect", error: "socket lost" },
  ].flatMap(({ api, outcome, error }) =>
    [false, true].map((text) => ({ api, outcome, error, text })),
  ),
)(
  "local rejection: $api / $outcome / surviving text=$text",
  async ({ api, outcome, error, text }) => {
    const clock = producerClock();
    const host = getAiTransportHost();
    const mistral = makeProviderModelFixture<"mistral-conversations">({
      api: "mistral-conversations",
      provider: "mistral",
      id: "mistral-large-latest",
      baseUrl: "https://example.test",
    });
    const model =
      api === "mistral"
        ? mistral
        : {
            ...openRouterModel,
            baseUrl: "https://example.test/v1",
            compat: { ...openRouterModel.compat, emitsDsmlToolCalls: true },
          };
    const response = new TransformStream<Uint8Array, Uint8Array>();
    const writer = response.writable.getWriter();
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async () =>
        new Response(response.readable, { headers: { "content-type": "text/event-stream" } }),
    });
    const send = (delta: unknown) =>
      writer.write(
        new TextEncoder().encode(
          "data: " +
            JSON.stringify(makeCompletionsChunk(delta, null, { model: model.id })) +
            "\n\n",
        ),
      );
    const call = (name: string, args: string, id?: string) => ({
      type: "function",
      ...(id ? { id } : {}),
      function: { name, arguments: args },
    });
    const prefix = '{"query":';
    const pair = outcome === "ambiguous" || outcome === "conflict";
    const initial =
      api === "mistral"
        ? {
            tool_calls: [
              call("lookup", prefix, "example01"),
              ...(pair
                ? [call(outcome === "conflict" ? "other" : "lookup", prefix, "example02")]
                : []),
            ],
          }
        : makeCompletionsToolDelta("example01", "lookup", prefix);
    try {
      const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
        api === "mistral"
          ? () => streamMistral(mistral, { messages: [] }, { apiKey: "synthetic" })
          : createOpenAICompletionsTransportStreamFn(),
        callContext(model, "local-rejection", "rejected"),
      );
      const stream = await invoke(
        model,
        { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { apiKey: "synthetic" },
      );
      const previews: string[] = [];
      const visible: string[] = [];
      const accepted = [];
      for await (const event of stream) {
        if (event.type === "start" && text) {
          clock.mockReturnValue(start + 40);
          await send({ content: "ready" });
        }
        if (event.type === "text_delta") {
          visible.push(event.delta);
        }
        if ((event.type === "start" && !text) || event.type === "text_delta") {
          clock.mockReturnValue(start + 60);
          await send(initial);
        }
        if (event.type === "toolcall_end") {
          accepted.push(event.toolCall);
        }
        if (event.type !== "toolcall_delta") {
          continue;
        }
        previews.push(event.delta);
        if (previews.length !== (pair ? 2 : 1)) {
          continue;
        }
        clock.mockReturnValue(start + 90);
        if (outcome === "disconnect") {
          await writer.abort(new Error("socket lost"));
          continue;
        }
        if (api === "mistral") {
          await send({
            tool_calls: [
              call(
                outcome === "ambiguous" ? "lookup" : "other",
                '"end"}',
                outcome === "ambiguous" ? undefined : "example01",
              ),
            ],
          });
        } else {
          const overflow = "x".repeat(300_000);
          const opening = "<|DSML|tool_calls>";
          await send(
            outcome === "argument cap"
              ? makeCompletionsToolDelta("example01", "lookup", overflow)
              : {
                  content:
                    outcome === "recovery cap"
                      ? opening + overflow
                      : outcome === "nested recovery"
                        ? opening + opening
                        : overflow,
                },
          );
        }
        await writer.close().catch(() => undefined);
      }
      const reply = await stream.result();
      expect(reply.stopReason, reply.errorMessage).toBe("error");
      expect(reply.errorMessage).toContain(error);
      expect(previews).toEqual(pair ? [prefix, prefix] : [prefix]);
      expect(accepted).toEqual([]);
      expect(visible).toEqual(text ? ["ready"] : []);
      expect(reply.content).toMatchObject(text ? [{ type: "text", text: "ready" }] : []);
      expect(await exportedTiming()).toEqual({
        first: text ? 40 : undefined,
        bound: !text && outcome === "disconnect" ? 60 : undefined,
        generation: undefined,
      });
    } finally {
      configureAiTransportHost(host);
    }
  },
);

it.each(
  [
    { parser: "reasoning", prefix: "<", suffix: "this>", model: makeCompletionsModel() },
    { parser: "reasoning long", prefix: "<thi", suffix: "s>", model: makeCompletionsModel() },
    {
      parser: "gemma",
      prefix: "<|tool_",
      suffix: "box>",
      model: makeCompletionsModel({ id: "gemma-4" }),
    },
    {
      parser: "deepseek",
      prefix: "<|DS",
      suffix: "MLsentence>",
      model: createDeepSeekCompletionsModel(),
    },
  ].flatMap(({ parser, prefix, suffix, model }) =>
    ["immediate", "queued"].flatMap((schedule) =>
      [
        "keep",
        "delete",
        "delete both",
        "replay",
        "previous",
        "two splits",
        "replace",
        "regex replace",
        "dependent",
        "erase release",
        "stacked replace",
        "stacked input replace",
        "stacked empty",
        "stacked delete",
        "stacked delete both",
        "stacked longer queue",
        "stacked dependent",
        "stacked inner lookahead",
        "stacked inner retained",
      ].map((mode) => ({
        parser,
        prefix,
        suffix,
        model,
        schedule,
        mode,
      })),
    ),
  ),
)(
  "parser-held prefix: $parser / $schedule / $mode",
  async ({ model, prefix, suffix, schedule, mode }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const stacked = mode.startsWith("stacked ");
    const innerDependent = mode === "stacked inner lookahead";
    const innerRetained = mode === "stacked inner retained";
    const replacement = innerDependent
      ? "Z>"
      : innerRetained
        ? suffix.slice(0, 1) + "changed>"
        : "tag>";
    const release = prefix + (stacked ? "tag>" : suffix);
    const inner = stacked
      ? wrapStreamFnTextTransforms({
          streamFn: () => source,
          ...(mode === "stacked input replace" ? { input: [{ from: "before", to: "after" }] } : {}),
          output:
            innerDependent || innerRetained
              ? [{ from: new RegExp(suffix + "(?=!)", "u"), to: replacement }]
              : mode === "stacked empty"
                ? [{ from: prefix + suffix, to: "" }]
                : [{ from: suffix, to: "tag>" }],
        })
      : () => source;
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: inner,
        output: [
          mode === "stacked empty"
            ? { from: /^$/u, to: "empty" }
            : mode === "replace" || mode === "stacked replace" || mode === "stacked input replace"
              ? { from: release, to: "X" }
              : mode === "regex replace"
                ? { from: /^<[^>]+>/u, to: "X" }
                : mode.endsWith("dependent")
                  ? { from: /^<[^>]+>(?=!)/u, to: "X" }
                  : mode === "erase release"
                    ? { from: /^<[^>]+>$/u, to: "" }
                    : { from: mode === "keep" ? "absent" : prefix, to: "" },
          ...(mode === "two splits"
            ? [
                { from: "<", to: "" },
                { from: "draft>", to: "" },
              ]
            : []),
          ...(mode.endsWith("delete both") || mode === "stacked longer queue"
            ? [{ from: stacked ? "tag>" : suffix, to: "" }]
            : []),
          ...(mode === "previous" ? [{ from: "DRAFT", to: "" }] : []),
        ],
      }),
      callContext(model, "held"),
    )(model, { messages: [] });
    const reader = stream[Symbol.asyncIterator]();
    const received: string[] = [];
    async function readDelta() {
      for (;;) {
        const result = await reader.next();
        if (result.done) {
          return false;
        }
        if (result.value.type === "text_delta") {
          received.push(result.value.delta);
          return true;
        }
      }
    }
    async function* wire() {
      if (mode === "two splits") {
        clock.mockReturnValue(start + 20);
        yield makeCompletionsChunk({ content: "<" });
        clock.mockReturnValue(start + 30);
        yield makeCompletionsChunk({ content: "draft>" });
        if (schedule === "immediate") {
          expect(await readDelta()).toBe(true);
        }
      }
      if (mode === "previous") {
        clock.mockReturnValue(start + 20);
        yield makeCompletionsChunk({ content: "DRAFT" });
        if (schedule === "immediate") {
          expect(await readDelta()).toBe(true);
        }
      }
      clock.mockReturnValue(start + 40);
      yield makeCompletionsChunk({ content: prefix });
      clock.mockReturnValue(start + 70);
      yield makeCompletionsChunk({ content: suffix });
      if (schedule === "immediate") {
        expect(await readDelta()).toBe(true);
      }
      if (mode === "stacked longer queue") {
        clock.mockReturnValue(start + 80);
        yield makeCompletionsChunk({ content: "ok" });
        if (schedule === "immediate") {
          expect(await readDelta()).toBe(true);
        }
      }
      clock.mockReturnValue(start + 90);
      yield makeCompletionsChunk({ content: "!" });
      clock.mockReturnValue(start + 100);
      yield makeCompletionsChunk({}, "stop");
    }
    const message = createAssistantOutput(model);
    const terminalAt = await processCompletionsStream(wire(), message, model, source, {
      mode: "managed",
      bufferedChunkCount: mode === "replay" ? 2 : 0,
    });
    finalizeTransportStream({ stream: source, output: message, terminalAt });
    while (await readDelta()) {}
    const replacing = mode.endsWith("replace");
    const dependent = mode.endsWith("dependent");
    const erased = mode === "erase release";
    const longer = mode === "stacked longer queue";
    const empty = mode === "stacked empty";
    const part = empty
      ? ""
      : longer
        ? "ok"
        : replacing || dependent
          ? "X"
          : mode === "keep" || erased
            ? prefix + suffix
            : mode.endsWith("delete both")
              ? ""
              : stacked
                ? replacement
                : suffix;
    expect(received).toEqual(
      schedule === "queued"
        ? [part + "!"]
        : [
            ...(mode === "previous" || mode === "two splits" ? [""] : []),
            ...(longer ? [""] : []),
            innerDependent || innerRetained ? suffix : erased ? "" : dependent ? release : part,
            "!",
          ],
    );
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: part + "!" }]);
    const first =
      innerDependent && schedule === "queued"
        ? undefined
        : empty
          ? 90
          : longer
            ? 80
            : erased
              ? schedule === "queued"
                ? undefined
                : 90
              : replacing || dependent || mode === "keep" || mode === "replay"
                ? undefined
                : mode.endsWith("delete both")
                  ? 90
                  : 70;
    expect(await exportedTiming()).toEqual({
      first,
      bound:
        (dependent || erased || innerDependent) && schedule === "queued"
          ? 90
          : first === undefined
            ? 70
            : undefined,
      generation: first === undefined ? undefined : 100 - first,
    });
  },
);

it("keeps managed Completions delivery independent of interleaved timing interest", async () => {
  const model = makeCompletionsModel();
  const clock = producerClock();
  async function* feed(traced: boolean) {
    for (const [ms, content] of [
      [20, "header"],
      [60, "answer"],
      [100, ""],
    ] as const) {
      if (traced) {
        clock.mockReturnValue(start + ms);
      }
      yield content ? makeCompletionsChunk({ content }) : makeCompletionsChunk({}, "stop");
    }
  }
  const run = async (traced: boolean, mixed: boolean) => {
    setDiagnosticsEnabledForProcess(traced);
    const base: StreamFn = async (_model, _context, options) => {
      const source = createAssistantMessageEventStream();
      const output = createAssistantOutput(model);
      const terminalAt = await processCompletionsStream(feed(traced), output, model, source, {
        mode: "managed",
        bufferedChunkCount: mixed ? 1 : 0,
        trackTextAppends: providerRequestObservation.tracksTextAppends(options),
      });
      finalizeTransportStream({ stream: source, output, terminalAt });
      return source;
    };
    return wrapStreamFnWithDiagnosticModelCallEvents(
      mixed
        ? wrapStreamFnTextTransforms({ streamFn: base, output: [{ from: "header", to: "" }] })
        : base,
      callContext(model, traced ? "timed" : mixed ? "mixed" : "off"),
    )(model, { messages: [] });
  };
  const streams = await Promise.all([run(false, false), run(false, true), run(true, false)]);
  for (const [i, stream] of streams.entries()) {
    const expected = i === 1 ? "answer" : "headeranswer";
    const received = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        received.push([event.delta, Boolean(event.buffered)]);
        if (i !== 1) {
          expect(getAssistantEventTimes(event)?.first).toBe(i === 2 ? start + 20 : undefined);
        }
      }
    }
    expect(received).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  }
  const off = { first: undefined, generation: undefined, bound: undefined };
  expect(await exportedTimings()).toStrictEqual([
    off,
    off,
    { first: 20, generation: 80, bound: undefined },
  ]);
});

it.each(
  [
    "direct",
    "omitted",
    "disabled",
    "endpoint",
    "traced",
    "traced omitted",
    "traced stable omitted",
    "delivery only",
  ].flatMap((mode) =>
    (mode === "traced stable omitted" ? [true] : [false, true]).map((stacked) => ({
      mode,
      stacked,
    })),
  ),
)("queued Completions transformation work: $mode / stacked=$stacked", async ({ mode, stacked }) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const source = createAssistantMessageEventStream();
  const output = createAssistantOutput(model);
  if (mode === "disabled" || mode === "endpoint") {
    setDiagnosticsEnabledForProcess(false);
  }
  async function* wire() {
    clock.mockReturnValue(start + 40);
    yield makeCompletionsChunk({ content: "queued-prefix:" });
    clock.mockReturnValue(start + 70);
    yield makeCompletionsChunk({ content: "answer" });
    if (mode.startsWith("traced ")) {
      clock.mockReturnValue(start + 90);
      yield makeCompletionsChunk({ content: "!" });
    }
    clock.mockReturnValue(start + 100);
    yield makeCompletionsChunk({}, "stop");
  }
  const produce: StreamFn = async (_model, _context, options) => {
    if (mode === "endpoint") {
      expect(providerRequestObservation.get(options)?.onEndpoint).toBeTypeOf("function");
    }
    const terminalAt = await processCompletionsStream(wire(), output, model, source, {
      mode: "managed",
      bufferedChunkCount: mode === "delivery only" ? 1 : 0,
      ...(mode.endsWith("omitted")
        ? {}
        : { trackTextAppends: providerRequestObservation.tracksTextAppends(options) }),
    });
    finalizeTransportStream({ stream: source, output, terminalAt });
    return source;
  };
  const from = /^queued-prefix:/u;
  const transform = wrapStreamFnTextTransforms({ streamFn: produce, output: [{ from, to: "" }] });
  const wrapped = stacked
    ? wrapStreamFnTextTransforms({
        streamFn: transform,
        output: [
          { from: mode === "traced stable omitted" ? /^answer/u : /^answer$/u, to: "ready" },
        ],
      })
    : transform;
  const invoke =
    mode === "direct" || mode === "omitted" || mode === "delivery only"
      ? wrapped
      : wrapStreamFnWithDiagnosticModelCallEvents(wrapped, {
          runId: "rewrite",
          config:
            mode === "endpoint"
              ? {
                  diagnostics: {
                    enabled: true,
                    otel: { enabled: true, captureModelServerAddress: true },
                  },
                }
              : undefined,
          provider: model.provider,
          model: model.id,
          api: model.api,
          trace: createDiagnosticTraceContext(),
          nextCallId: () => "rewrite",
        });
  const stream = await invoke(model, { messages: [] });
  const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
  const received = [];
  let count = 0;
  try {
    for await (const event of stream) {
      if (event.type === "text_delta") {
        received.push(event.delta);
      }
    }
    count = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
  } finally {
    scans.mockRestore();
  }
  const expected =
    mode === "traced stable omitted"
      ? "ready!"
      : mode === "traced omitted"
        ? "answer!"
        : stacked
          ? "ready"
          : "answer";
  expect(received).toEqual([expected]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  if (mode.startsWith("traced")) {
    expect(await exportedTiming()).toEqual(
      mode === "traced omitted" && stacked
        ? { first: undefined, bound: 90, generation: undefined }
        : { first: 70, bound: undefined, generation: 30 },
    );
    expect(count).toBeGreaterThan(0);
  } else {
    await exportedTiming(true);
    expect(count).toBe(mode === "delivery only" ? 1 : 0);
  }
});

it.each(
  [false, true].flatMap((tracked) =>
    [false, true].flatMap((suffix) =>
      ["none", "pending", "removed"].map((header) => ({ tracked, suffix, header })),
    ),
  ),
)(
  "forwarded rewrite keeps delivery independent of timing: tracked=$tracked suffix=$suffix header=$header",
  async ({ tracked, suffix, header }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const downstream = await wrapStreamFnWithDiagnosticModelCallEvents(
      header === "removed"
        ? wrapStreamFnTextTransforms({
            streamFn: () => queue,
            output: [{ from: "header", to: "" }],
          })
        : () => queue,
      callContext(model, "forward"),
    )(model, { messages: [] });
    if (header !== "none") {
      clock.mockReturnValue(start + 10);
      const prefix = { type: "text_delta" as const, contentIndex: 0, delta: "header" };
      if (header === "pending") {
        recordAssistantEventSnapshot(prefix, undefined, true, "text", 0);
      }
      queue.push(prefix);
    }
    const unobserved = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [suffix ? { from: /fix$/u, to: "view" } : { from: /^pre(?!fix)/u, to: "" }],
    })(model, { messages: [] });
    for (const [ms, delta] of [
      [20, "pre"],
      [40, "fix"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push(
        { type: "text_delta", contentIndex: 0, delta },
        tracked ? { trackTextAppends: true } : undefined,
      );
    }
    const event = await unobserved[Symbol.asyncIterator]().next();
    if (event.done || event.value.type !== "text_delta") {
      throw new Error("missing queued rewrite");
    }
    const expected = suffix ? "preview" : "prefix";
    expect(event.value.delta).toBe(expected);
    if (!tracked || suffix) {
      expect(event.value).not.toHaveProperty("buffered");
    }
    queue.push(event.value);
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, (header === "none" ? "" : "header") + expected);
    const received = [];
    for await (const chunk of downstream) {
      if (chunk.type === "text_delta") {
        received.push(chunk.delta);
        if (header === "removed" && (!tracked || suffix)) {
          expect(chunk).not.toHaveProperty("buffered");
        }
      }
    }
    const visible = header === "pending" ? "header" + expected : expected;
    expect(received).toEqual([visible]);
    expect((await downstream.result()).content).toMatchObject([{ type: "text", text: visible }]);
    expect(await exportedTiming()).toEqual(
      suffix
        ? { first: 20, bound: undefined, generation: 80 }
        : { first: undefined, bound: 40, generation: undefined },
    );
  },
);

function finishTextAt100(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Parameters<typeof createAssistantOutput>[0],
  text: string,
) {
  const output = createAssistantOutput(model);
  output.content = [{ type: "text", text }];
  finalizeTransportStream({ stream, output, terminalAt: start + 100 });
}

async function collectTextDelivery(stream: AsyncIterable<AssistantMessageEvent>) {
  const delivered: [string, boolean][] = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      delivered.push([event.delta, Boolean(event.buffered)]);
    }
  }
  return delivered;
}

it.each(
  [true, false].flatMap((buffered) =>
    [true, false].flatMap((traced) => [1, 3].map((count) => ({ buffered, traced, count }))),
  ),
)(
  "mixed delivery after prefix removal: buffered=$buffered traced=$traced count=$count",
  async ({ buffered, traced, count }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const transform = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: /^pre/u, to: "" }],
    });
    const invoke = traced
      ? wrapStreamFnWithDiagnosticModelCallEvents(transform, callContext(model, "delivery"))
      : transform;
    const stream = await invoke(model, { messages: [] });
    clock.mockReturnValue(start + 20);
    source.push({
      type: "text_delta",
      contentIndex: 0,
      delta: "pre",
      ...(!buffered ? { buffered: true } : {}),
    });
    for (let i = 0; i < count; i++) {
      clock.mockReturnValue(start + 40 + i * 10);
      source.push({
        type: "text_delta",
        contentIndex: 0,
        delta: "answer",
        ...(buffered ? { buffered: true } : {}),
      });
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, "pre" + "answer".repeat(count));
    const received = await collectTextDelivery(stream);
    expect(received).toEqual([["answer".repeat(count), buffered]]);
    expect((await stream.result()).content).toMatchObject([
      { type: "text", text: "answer".repeat(count) },
    ]);
    if (traced) {
      expect(await exportedTiming()).toEqual(
        buffered
          ? { first: undefined, bound: 40, generation: undefined }
          : { first: 40, bound: undefined, generation: 60 },
      );
    } else {
      await exportedTiming(true);
    }
  },
);

it.each(
  [false, true].flatMap((tracked) =>
    ["lookahead", "discarded snapshot", "retained snapshot", "capture", "named capture"].map(
      (rewrite) => ({ tracked, rewrite }),
    ),
  ),
)("surviving queued origin: $rewrite tracked=$tracked", async ({ tracked, rewrite }) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const source = createAssistantMessageEventStream();
  const capture = rewrite.endsWith("capture");
  const lookahead = rewrite === "lookahead";
  const retained = rewrite === "retained snapshot";
  const transform = wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: [
      lookahead
        ? { from: /^pre(?!fix)/u, to: "" }
        : capture
          ? rewrite === "named capture"
            ? { from: /<meta>(?<body>.*?)<[/]meta>/u, to: "$<body>" }
            : { from: /<meta>(.*?)<[/]meta>/u, to: "$1" }
          : { from: /^header/u, to: "" },
    ],
  });
  const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
    transform,
    callContext(model, "survivor"),
  );
  const stream = await invoke(model, { messages: [] });
  const chunks = lookahead
    ? ["pre", "fix"]
    : capture
      ? ["<meta></meta>", "answer", "!"]
      : ["header", "answer"];
  for (const [index, delta] of chunks.entries()) {
    clock.mockReturnValue(start + 20 + index * 20);
    const stamp =
      retained && index === 1
        ? start + 35
        : rewrite === "discarded snapshot" && index === 0
          ? start + 20
          : undefined;
    const buffered = !lookahead && (capture ? index === 2 : index === 0);
    source.push(
      { type: "text_delta", contentIndex: 0, delta, ...(buffered ? { buffered: true } : {}) },
      tracked
        ? { trackTextAppends: true, snapshotAt: stamp }
        : stamp
          ? { snapshotAt: stamp }
          : undefined,
    );
  }
  const expected = lookahead ? "prefix" : capture ? "answer!" : "answer";
  const message = createAssistantOutput(model);
  message.content = [{ type: "text", text: chunks.join("") }];
  clock.mockReturnValue(start + 100);
  finalizeTransportStream({ stream: source, output: message, terminalAt: start + 100 });
  const delivered = await collectTextDelivery(stream);
  expect(delivered).toEqual([[expected, false]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual(
    lookahead || retained
      ? { first: undefined, bound: retained ? 35 : 40, generation: undefined }
      : { first: 40, bound: undefined, generation: 60 },
  );
});

it.each([
  "blank end",
  "blank only",
  "pending exact",
  "pending trimmed",
  "unstamped live",
  "unstamped replay",
])("first settled output after non-output ranges: %s", async (mode) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const queue = createAssistantMessageEventStream();
  const blank = mode.startsWith("blank");
  const pending = mode.startsWith("pending");
  const buffered = mode === "unstamped replay";
  const answer = mode === "blank only" ? "" : "answer";
  const text = (blank || pending ? "  " : " \n") + answer;
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    blank
      ? wrapStreamFnTextTransforms({
          streamFn: () => queue,
          output: [{ from: "header", to: "  " }],
        })
      : () => queue,
    callContext(model, "settled"),
  )(model, { messages: [] });
  const delta = (value: string) => ({ type: "text_delta" as const, contentIndex: 0, delta: value });
  clock.mockReturnValue(start + 20);
  if (blank) {
    queue.push(
      {
        type: "text_end",
        contentIndex: 0,
        content: "header",
        partial: createAssistantOutput(model),
      },
      { snapshotAt: start + 10 },
    );
    clock.mockReturnValue(start + 60);
    if (answer) {
      queue.push({ ...delta(answer), contentIndex: 1 });
    }
  } else if (pending) {
    const draft = delta("draft");
    recordAssistantEventSnapshot(draft, undefined, true, "text", 0);
    queue.push(draft);
    clock.mockReturnValue(start + 60);
    queue.push(
      { ...delta(text), buffered: true },
      {
        trackTextAppends: {
          held: 2,
          length: text.length,
          trimmedSuffix: mode === "pending trimmed",
        },
      },
    );
  } else {
    const source = createAssistantMessageEventStream();
    setStreamTimingInterest(source, false);
    const append = (value: string, held: boolean) =>
      source.push({ ...delta(value), ...(held ? { buffered: true as const } : {}) });
    clock.mockReturnValue(start + 10);
    append(" ", !buffered);
    clock.mockReturnValue(start + 20);
    append("\n", buffered);
    clock.mockReturnValue(start + 60);
    append(answer, buffered);
    const first = await source[Symbol.asyncIterator]().next();
    if (first.done || first.value.type !== "text_delta") {
      throw new Error("missing merged answer");
    }
    expect(Boolean(first.value.buffered)).toBe(buffered);
    queue.push(first.value);
  }
  clock.mockReturnValue(start + 100);
  finishTextAt100(queue, model, blank ? "header" + answer : text);
  const delivered = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      delivered.push(event.delta);
    }
    if (event.type === "text_end") {
      delivered.push(event.content);
    }
  }
  expect(delivered.join("")).toBe((pending ? "draft" : "") + text);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
  const live = mode === "pending exact" || mode === "blank end";
  expect(await exportedTiming()).toEqual({
    first: live ? 60 : undefined,
    bound: !live && answer ? 60 : undefined,
    generation: live ? 40 : undefined,
  });
});

it.each([false, true])(
  "passive whitespace becomes visible across appends: split=%s",
  async (split) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const inner = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: "\n\n", to: "<br>" }],
    })(model, { messages: [] });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      () => queue,
      callContext(model, "newlines"),
    )(model, { messages: [] });
    clock.mockReturnValue(start + 10);
    source.push({ type: "text_delta", contentIndex: 0, delta: split ? "\n" : "\n\n" });
    if (split) {
      clock.mockReturnValue(start + 40);
      source.push({ type: "text_delta", contentIndex: 0, delta: "\n" });
    }
    const next = await inner[Symbol.asyncIterator]().next();
    if (next.done || next.value.type !== "text_delta") {
      throw new Error("missing replacement");
    }
    queue.push(next.value);
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, "<br>");
    expect(await collectTextDelivery(stream)).toEqual([["<br>", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "<br>" }]);
    expect(await exportedTiming()).toEqual(
      split
        ? { first: undefined, bound: 40, generation: undefined }
        : { first: 10, bound: undefined, generation: 90 },
    );
  },
);

it.each([
  "blank snapshot",
  "visible snapshot",
  "removed suffix",
  "retained suffix",
  "split suffix",
  "snapshot rewrite",
  "compact rewrite",
  "passive rewrite",
  "empty prefix",
])("visible ranges after queue transfer: %s", async (mode) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const replay = mode.endsWith("snapshot");
  const trimmed = mode.endsWith("suffix");
  const split = mode === "split suffix";
  const projected = mode === "snapshot rewrite";
  const retained = mode === "retained suffix" || split;
  const disabled = trimmed && !split;
  const delta = (text: string) => ({ type: "text_delta" as const, contentIndex: 0, delta: text });
  const inner = replay
    ? source
    : await wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: split
          ? [{ from: /OK/u, to: "Okay" }]
          : trimmed
            ? [{ from: retained ? "unused" : "MARK", to: "" }]
            : [{ from: "header", to: "  " }],
      })(
        model,
        { messages: [] },
        mode === "passive rewrite"
          ? undefined
          : providerRequestObservation.attach({}, { observeOutputTiming: !disabled }),
      );
  if (disabled) {
    setStreamTimingInterest(source, false);
  }
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    () => queue,
    callContext(model, "ranges"),
  )(model, { messages: [] });
  clock.mockReturnValue(start + 20);
  if (replay) {
    queue.push(delta("  "));
    source.push(delta("answer"), { trackTextAppends: true });
    clock.mockReturnValue(start + 60);
    source.push(delta(mode === "visible snapshot" ? "!" : " "), {
      trackTextAppends: true,
      snapshotAt: start + 10,
    });
  } else if (trimmed) {
    const release = split ? "   OK" : "  MARK";
    source.push(
      { ...delta(release), buffered: true },
      {
        trackTextAppends: {
          held: 2,
          length: release.length,
          trimmedSuffix: true,
          deliveryOnly: disabled,
        },
      },
    );
    clock.mockReturnValue(start + 60);
    source.push(delta("answer"));
  } else {
    if (mode === "empty prefix") {
      source.push(delta(""));
    }
    source.push(delta("header"), projected ? { snapshotAt: start + 10 } : undefined);
    source.push(delta(projected ? "\n" : ""));
  }
  const next = await inner[Symbol.asyncIterator]().next();
  if (next.done || next.value.type !== "text_delta") {
    throw new Error("missing inner text");
  }
  if (trimmed) {
    expect.soft(Boolean(next.value.buffered)).toBe(retained);
  }
  const copy = { ...next.value };
  copyAssistantEventTimes(next.value, copy, replay);
  queue.push(copy);
  if (!replay && !trimmed) {
    clock.mockReturnValue(start + 60);
    queue.push(delta("answer"));
  }
  const text =
    "  " +
    (split ? " Okay" : retained ? "MARK" : projected ? "\n" : "") +
    "answer" +
    (replay ? (mode === "visible snapshot" ? "!" : " ") : "");
  clock.mockReturnValue(start + 100);
  finishTextAt100(queue, model, text);
  expect.soft(await collectTextDelivery(stream)).toEqual([[text, replay || retained]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
  if (!disabled) {
    expect(await exportedTiming()).toEqual(
      replay || split
        ? {
            first: undefined,
            bound: split ? 20 : mode === "visible snapshot" ? 10 : 60,
            generation: undefined,
          }
        : { first: 60, bound: undefined, generation: 40 },
    );
  }
});

it.each([false, true])(
  "held spaces released with an exact live suffix: pending read=%s",
  async (waiting) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      () => source,
      callContext(model, "release"),
    )(model, { messages: [] });
    const delivered = waiting ? collectTextDelivery(stream) : undefined;
    if (waiting) {
      await nextTurn();
    }
    clock.mockReturnValue(start + 60);
    source.push(
      { type: "text_delta", contentIndex: 0, delta: "  answer", buffered: true },
      { trackTextAppends: { held: 2, length: 8 }, snapshotAt: start + 20 },
    );
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, "  answer");
    expect.soft(await (delivered ?? collectTextDelivery(stream))).toEqual([["  answer", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "  answer" }]);
    expect(await exportedTiming()).toEqual({ first: 60, bound: undefined, generation: 40 });
  },
);

it.each(
  ["queued", "immediate", "rewritten", "snapshot", "empty first"].flatMap((schedule) =>
    [false, true].flatMap((prefix) =>
      [false, true].map((answer) => ({ schedule, prefix, answer })),
    ),
  ),
)(
  "visible text after whitespace: $schedule / replay prefix=$prefix answer=$answer",
  async ({ schedule, prefix, answer }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const rewritten = schedule === "rewritten";
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      rewritten
        ? wrapStreamFnTextTransforms({
            streamFn: () => source,
            output: [{ from: "header", to: "  " }],
          })
        : () => source,
      callContext(model, "visible"),
    );
    const stream = await invoke(model, { messages: [] });
    const iterator = stream[Symbol.asyncIterator]();
    const immediate = schedule === "immediate";
    if (schedule === "empty first") {
      source.push({ type: "text_delta", contentIndex: 0, delta: "" });
    }
    const head = rewritten ? "header" : "  ";
    for (const [ms, delta, held] of [
      [20, head, prefix],
      [60, "answer", answer],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push(
        { type: "text_delta", contentIndex: 0, delta, ...(held ? { buffered: true } : {}) },
        schedule === "snapshot" && ms === 20 ? { snapshotAt: start + 10 } : undefined,
      );
      if (schedule === "snapshot" && ms === 20) {
        clock.mockReturnValue(start + 40);
        source.push({ type: "text_delta", contentIndex: 0, delta: "\t" });
      }
      if (immediate && ms === 20) {
        expect((await iterator.next()).value).toMatchObject({ delta: head });
      }
    }
    const suffix = schedule === "snapshot" ? "\tanswer" : "answer";
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, head + suffix);
    const next = await iterator.next();
    if (next.done || next.value.type !== "text_delta") {
      throw new Error("missing answer");
    }
    expect(next.value.delta).toBe(immediate ? "answer" : "  " + suffix);
    expect.soft(Boolean(next.value.buffered)).toBe(answer);
    while (!(await iterator.next()).done) {}
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "  " + suffix }]);
    expect(await exportedTiming()).toEqual(
      answer
        ? { first: undefined, bound: 60, generation: undefined }
        : { first: 60, bound: undefined, generation: 40 },
    );
  },
);

it.each(
  ["live", "buffered", "live then buffered", "buffered then live", "one release"].flatMap(
    (delivery) =>
      (delivery === "one release" ? [true] : [false, true]).flatMap((tracked) =>
        [false, true].flatMap((provisional) =>
          ["keep", "remove header", "erase", "erase then live"].map((rewrite) => ({
            delivery,
            tracked,
            provisional,
            rewrite,
          })),
        ),
      ),
  ),
)(
  "queued origin selection: $delivery / tracked=$tracked / provisional=$provisional / $rewrite",
  async ({ delivery, tracked, provisional, rewrite }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const remove = rewrite === "remove header";
    const erased = rewrite.startsWith("erase");
    const later = rewrite === "erase then live";
    const single = delivery === "one release";
    const headHeld = single || delivery.startsWith("buffered");
    const tailHeld = delivery.endsWith("buffered");
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: [{ from: erased ? "headeranswer" : remove ? "header" : "unused", to: "" }],
      }),
      callContext(model, "origin"),
    );
    const stream = await invoke(model, { messages: [] });
    if (single) {
      clock.mockReturnValue(start + 60);
      source.push(
        { type: "text_delta", contentIndex: 0, delta: "headeranswer", buffered: true },
        {
          trackTextAppends: { held: 6, length: 12 },
          snapshotAt: start + 10,
          ...(provisional ? { provisional: true as const } : {}),
        },
      );
    } else {
      for (const [ms, delta, held, pending] of [
        [20, "header", headHeld, provisional],
        [60, "answer", tailHeld, !provisional],
      ] as const) {
        clock.mockReturnValue(start + ms);
        source.push(
          { type: "text_delta", contentIndex: 0, delta, ...(held ? { buffered: true } : {}) },
          {
            snapshotAt: start + ms - 10,
            ...(pending ? { provisional: true as const } : {}),
            ...(tracked ? { trackTextAppends: true as const } : {}),
          },
        );
      }
    }
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done || first.value.type !== "text_delta") {
      throw new Error("missing queued event");
    }
    const expected = erased ? "" : remove ? "answer" : "headeranswer";
    expect(first.value.delta).toBe(expected);
    if (!erased) {
      expect(Boolean(first.value.buffered)).toBe(remove ? tailHeld : headHeld);
    }
    if (later) {
      clock.mockReturnValue(start + 80);
      source.push({ type: "text_delta", contentIndex: 0, delta: "later" });
      expect((await iterator.next()).value).toMatchObject({ delta: "later" });
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, "headeranswer" + (later ? "later" : ""));
    while (!(await iterator.next()).done) {}
    expect((await stream.result()).content).toMatchObject([
      { type: "text", text: expected + (later ? "later" : "") },
    ]);
    const snapshot = remove
      ? !single && provisional
        ? 50
        : undefined
      : !provisional
        ? 10
        : undefined;
    const held = remove ? tailHeld : headHeld;
    const at = remove || single ? 60 : 20;
    const bound = erased ? undefined : (snapshot ?? (held ? at : undefined));
    const live = later ? 80 : !erased && bound === undefined ? at : undefined;
    expect(await exportedTiming()).toEqual({
      first: live,
      bound,
      generation: live === undefined ? undefined : 100 - live,
    });
  },
);

it.each([
  "pending",
  "mixed forward",
  "replay tracked",
  "replay mixed",
  "replay pending",
  "replay confirmed",
  "stable capture",
  "stable literal before capture",
  "stable named capture",
  "stable next lookahead",
  "terminal lookahead",
  "replay pending prefix",
  "replay removed prefix",
])("retained queue evidence after transfer: %s", async (mode) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const capture = mode.startsWith("stable");
  const lookahead = mode.endsWith("lookahead");
  const late = mode === "terminal lookahead";
  const prefix = mode.endsWith("prefix");
  const removed = mode === "replay removed prefix";
  const replay = mode.startsWith("replay");
  const pending = mode === "pending";
  const forward = mode === "mixed forward";
  const before = mode === "stable literal before capture";
  const transform = wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: lookahead
      ? [{ from: late ? /^#( *)(?=answer!)/u : /^#( *)(?=[^ ])/u, to: "$1" }]
      : capture
        ? [
            {
              from: /^(?<head>H)/u,
              to: before ? ":$1" : mode === "stable named capture" ? "$<head>:" : "$1:",
            },
            { from: before ? ":H" : "H:", to: "" },
          ]
        : [{ from: forward ? /^pre$/u : "header", to: "" }],
  });
  const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
    removed
      ? wrapStreamFnTextTransforms({ streamFn: () => queue, output: [{ from: "header", to: "" }] })
      : forward || replay
        ? () => queue
        : transform,
    callContext(model, "transfer"),
  );
  const stream = await invoke(model, { messages: [] });
  const chunks = lookahead
    ? ["#", "answer", "!"]
    : capture
      ? ["H", "answer", "!"]
      : forward
        ? ["pre", "fix"]
        : ["header", "answer"];
  for (const [index, delta] of chunks.entries()) {
    clock.mockReturnValue(start + 20 + index * 20);
    const event = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta,
      ...((mode === "replay mixed" && index === 0) || (forward && index === 1)
        ? { buffered: true as const }
        : {}),
    };
    if (prefix && index === 0) {
      recordAssistantEventSnapshot(event, start + 15, false, "text", 0, true);
    }
    if (pending) {
      recordAssistantEventSnapshot(event, undefined, true, "text", 0);
    }
    const timestamp =
      replay && !prefix && index === 1
        ? start + 35
        : mode === "replay confirmed"
          ? start + 15
          : undefined;
    const provisional = mode === "replay pending" || (mode === "replay confirmed" && index === 0);
    source.push(
      event,
      lookahead || capture || (replay && mode !== "replay mixed")
        ? {
            trackTextAppends: true,
            snapshotAt: timestamp,
            ...(provisional ? { provisional: true as const } : {}),
          }
        : timestamp
          ? { snapshotAt: timestamp }
          : undefined,
    );
  }
  if (forward || replay) {
    const inner = forward ? await transform(model, { messages: [] }) : source;
    const next = await inner[Symbol.asyncIterator]().next();
    if (next.done || next.value.type !== "text_delta") {
      throw new Error("missing forward");
    }
    const copy = { ...next.value };
    copyAssistantEventTimes(next.value, copy, replay);
    queue.push(copy);
  }
  clock.mockReturnValue(start + 100);
  const message = createAssistantOutput(model);
  message.content = pending ? [] : [{ type: "text", text: chunks.join("") }];
  if (prefix) {
    failTransportStream({ stream: queue, output: message, error: new Error("interrupted") });
  } else {
    finalizeTransportStream({
      stream: forward || replay ? queue : source,
      output: message,
      terminalAt: start + 100,
    });
  }
  const delivered = await collectTextDelivery(stream);
  const expected = removed
    ? "answer"
    : capture || lookahead
      ? "answer!"
      : forward
        ? "prefix"
        : replay
          ? "headeranswer"
          : "answer";
  expect(delivered).toEqual([[expected, replay]]);
  expect((await stream.result()).content).toMatchObject(
    pending ? [] : [{ type: "text", text: expected }],
  );
  expect(await exportedTiming()).toEqual({
    first: capture ? 40 : undefined,
    generation: capture ? 60 : undefined,
    bound: prefix
      ? removed
        ? 40
        : 15
      : late
        ? 60
        : pending || capture
          ? undefined
          : forward || mode === "replay pending"
            ? 40
            : 35,
  });
});

it.each(
  [false, true].flatMap((tracked) =>
    ["head", "middle", "tail"].flatMap((owner) =>
      [
        "intact",
        "remove before",
        "remove after",
        "deferred",
        "pending error",
        "proof after",
        "proof after fresh",
        ...(owner === "head" ? ["pending suffix"] : []),
      ].map((mode) => ({
        tracked,
        owner,
        mode,
      })),
    ),
  ),
)(
  "replay owns only retained snapshots: $mode / $owner / tracked=$tracked",
  async ({ mode, owner, tracked }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const pending = mode.startsWith("pending ");
    const suffix = mode === "pending suffix";
    const proofAfter = mode.startsWith("proof after");
    const fresh = mode === "proof after fresh";
    const after = proofAfter || mode === "remove after";
    const deferred = mode === "deferred";
    const rewrite = suffix
      ? { from: /answer$/u, to: "shown" }
      : { from: proofAfter ? /^pre$/u : deferred ? /^pref?$/u : /^headertag/u, to: "" };
    const projecting = (stream: typeof source) =>
      wrapStreamFnTextTransforms({ streamFn: () => stream, output: [rewrite] });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      after ? projecting(queue) : () => queue,
      callContext(model, "replay"),
    )(model, { messages: [] });
    const chunks = deferred || proofAfter ? ["pre", "f", "ix"] : ["header", "tag", "answer"];
    for (const [index, delta] of chunks.entries()) {
      const stamp = 20 + index * 20;
      clock.mockReturnValue(start + stamp);
      const event = { type: "text_delta" as const, contentIndex: 0, delta };
      const selected = ["head", "middle", "tail"][index] === owner;
      recordAssistantEventSnapshot(
        event,
        pending ? undefined : selected ? start + stamp - 5 : undefined,
        pending,
        pending ? "text" : undefined,
        undefined,
        tracked,
      );
      source.push(event);
    }
    const inner =
      mode === "intact" || after ? source : await projecting(source)(model, { messages: [] });
    const chunk = await inner[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing combined event");
    }
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, !pending);
    queue.push(copy);
    if (fresh) {
      clock.mockReturnValue(start + 80);
      queue.push({ type: "text_delta", contentIndex: 0, delta: "!" });
    }
    clock.mockReturnValue(start + 100);
    const message = createAssistantOutput(model);
    const expected = suffix
      ? "headertagshown"
      : fresh
        ? "prefix!"
        : deferred || proofAfter
          ? "prefix"
          : mode === "intact"
            ? "headertaganswer"
            : "answer";
    message.content = [{ type: "text", text: expected }];
    if (pending) {
      failTransportStream({ stream: queue, output: message, error: new Error("interrupted") });
    } else {
      finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    }
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, !pending]]);
    const result = await stream.result();
    expect(result.stopReason).toBe(pending ? "error" : "stop");
    expect(result.content).toMatchObject([{ type: "text", text: expected }]);
    const retained = mode === "intact" || (owner === "tail" && !pending);
    const bound = suffix
      ? 20
      : proofAfter
        ? owner === "head"
          ? 60
          : owner === "middle"
            ? 35
            : 55
        : retained
          ? owner === "head"
            ? 15
            : owner === "middle"
              ? 35
              : 55
          : 60;
    expect(await exportedTiming()).toEqual({ first: undefined, bound, generation: undefined });
  },
);

it.each(
  [true, false].flatMap((pending) =>
    [true, false].flatMap((replay) =>
      [true, false].flatMap((fresh) =>
        ["keep", "remove head", "remove answer", "remove both"].map((rewrite) => ({
          pending,
          replay,
          fresh,
          rewrite,
        })),
      ),
    ),
  ),
)(
  "queue transfer ownership: pending=$pending replay=$replay fresh=$fresh $rewrite",
  async ({ pending, replay, fresh, rewrite }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const removeHead = rewrite === "remove head" || rewrite === "remove both";
    const removeAnswer = rewrite === "remove answer" || rewrite === "remove both";
    const transform = (input: typeof source) =>
      wrapStreamFnTextTransforms({
        streamFn: () => input,
        output: [
          { from: removeHead ? "header" : "unused", to: "" },
          { from: removeAnswer ? "answer" : "absent", to: "" },
        ],
      });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      replay ? transform(queue) : () => queue,
      callContext(model, "transfer"),
    )(model, { messages: [] });
    const delta = (value: string) => ({
      type: "text_delta" as const,
      contentIndex: 0,
      delta: value,
    });
    clock.mockReturnValue(start + 20);
    const head = delta("header");
    if (pending) {
      recordAssistantEventSnapshot(head, undefined, true, "text", 0);
    }
    source.push(head);
    clock.mockReturnValue(start + 40);
    source.push(
      delta("answer"),
      replay ? { trackTextAppends: true, snapshotAt: start + 35 } : undefined,
    );
    const inner = replay ? source : await transform(source)(model, { messages: [] });
    const chunk = await inner[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing source");
    }
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, replay);
    queue.push(copy);
    if (fresh) {
      clock.mockReturnValue(start + 80);
      queue.push(delta("!"));
    }
    const expected =
      (removeHead ? "" : "header") + (removeAnswer ? "" : "answer") + (fresh ? "!" : "");
    const message = createAssistantOutput(model);
    const settled =
      (!pending && !removeHead ? "header" : "") +
      (removeAnswer ? "" : "answer") +
      (fresh ? "!" : "");
    message.content = settled ? [{ type: "text", text: settled }] : [];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    const delivered = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        delivered.push(event.delta);
      }
    }
    expect(delivered).toEqual([expected]);
    expect((await stream.result()).content).toMatchObject(message.content);
    const liveHead = !removeHead && !pending;
    const bound = replay ? (!removeAnswer ? 35 : liveHead ? 40 : undefined) : undefined;
    const first =
      !replay && liveHead
        ? 20
        : !replay && !removeAnswer
          ? 40
          : bound === undefined && fresh
            ? 80
            : undefined;
    expect(await exportedTiming()).toEqual({
      bound,
      first,
      generation: first === undefined ? undefined : 100 - first,
    });
  },
);

it.each(
  ["plain", "replay", "replay success"].flatMap((delivery) =>
    [false, true].flatMap((held) =>
      ["keep", "drop first", "drop last", "erase", "placeholder"].map((rewrite) => ({
        delivery,
        held,
        rewrite,
      })),
    ),
  ),
)("pending queue ownership: $delivery held=$held $rewrite", async ({ delivery, held, rewrite }) => {
  const replay = delivery !== "plain";
  const failed = delivery === "replay";
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: [
        {
          from:
            rewrite === "keep"
              ? "absent"
              : rewrite === "drop first"
                ? "header"
                : rewrite === "drop last"
                  ? "answer"
                  : "headeranswer",
          to: "",
        },
        ...(rewrite === "placeholder" ? [{ from: /^$/u, to: "placeholder" }] : []),
      ],
    }),
    callContext(model, "pending"),
  )(model, { messages: [] });
  for (const [delta, ms, buffered] of [
    ["header", 20, !held],
    ["answer", 60, held],
  ] as const) {
    clock.mockReturnValue(start + ms);
    const event = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta,
      ...(buffered ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      event,
      replay && ms === 60 ? start + 45 : delivery === "replay success" ? start + 15 : undefined,
      delivery === "replay success" && ms === 20,
      "text",
      0,
    );
    source.push(event);
  }
  const combined = await source[Symbol.asyncIterator]().next();
  if (combined.done || combined.value.type !== "text_delta") {
    throw new Error("missing pending text");
  }
  const copy = { ...combined.value };
  copyAssistantEventTimes(combined.value, copy, replay);
  queue.push(copy);
  clock.mockReturnValue(start + 100);
  const output = createAssistantOutput(model);
  output.content = [];
  if (failed) {
    failTransportStream({ stream: queue, output, error: new Error("interrupted") });
  } else {
    finalizeTransportStream({ stream: queue, output, terminalAt: start + 100 });
  }
  const seen = [];
  for await (const event of stream) {
    if (event.type === "text_delta" && event.delta) {
      seen.push([event.delta, Boolean(event.buffered)]);
    }
  }
  const expected =
    rewrite === "placeholder"
      ? "placeholder"
      : rewrite === "drop first"
        ? "answer"
        : rewrite === "drop last"
          ? "header"
          : "headeranswer";
  expect(seen).toEqual(
    rewrite === "erase" ? [] : [[expected, replay || (rewrite === "drop first" ? held : !held)]],
  );
  expect((await stream.result()).content).toEqual([]);
  expect(await exportedTiming()).toEqual({
    first: undefined,
    generation: undefined,
    bound:
      !failed || rewrite === "erase"
        ? undefined
        : rewrite === "drop last" || rewrite === "placeholder"
          ? 60
          : 45,
  });
});

it.each(
  ["single replay", "pending", "mixed"].flatMap((mode) =>
    [true, false].flatMap((tracked) => [true, false].map((remove) => ({ mode, tracked, remove }))),
  ),
)(
  "independent arrival records: $mode tracked=$tracked remove=$remove",
  async ({ mode, tracked, remove }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const replay = mode === "single replay";
    const transform = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: /^(H)/u, to: "$1:" }, ...(remove ? [{ from: "H:", to: "" }] : [])],
    });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      replay ? () => queue : transform,
      callContext(model, "transfer"),
    )(model, { messages: [] });
    clock.mockReturnValue(start + 20);
    const header = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta: "H",
      ...(mode === "mixed" ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      header,
      replay ? start + 15 : undefined,
      false,
      mode === "pending" ? "text" : undefined,
      undefined,
      tracked,
    );
    const first = { ...header };
    copyAssistantEventTimes(header, first, replay);
    source.push(first);
    clock.mockReturnValue(start + 40);
    source.push({ type: "text_delta", contentIndex: 0, delta: "answer" });
    if (!replay) {
      clock.mockReturnValue(start + 60);
      source.push({ type: "text_delta", contentIndex: 0, delta: "!" });
    }
    if (replay) {
      const inner = await transform(model, { messages: [] });
      const event = await inner[Symbol.asyncIterator]().next();
      if (event.done || event.value.type !== "text_delta") {
        throw new Error("missing forwarded text");
      }
      queue.push(event.value);
    }
    const expected = (remove ? "" : "H:") + "answer" + (replay ? "" : "!");
    const output = createAssistantOutput(model);
    output.content = [{ type: "text", text: replay ? expected : "Hanswer!" }];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({ stream: replay ? queue : source, output, terminalAt: start + 100 });
    const received = await collectTextDelivery(stream);
    expect(received).toEqual([[expected, mode !== "pending" && !remove]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    const bound = remove || mode === "pending" ? undefined : replay ? 15 : 20;
    expect(await exportedTiming()).toEqual({
      first: bound === undefined ? 40 : undefined,
      generation: bound === undefined ? 60 : undefined,
      bound,
    });
  },
);

it.each(
  [
    ...[false, true].flatMap((same) =>
      ["X", "word"].map((rename) => ({
        name: (same ? "same" : "different") + " renamed source offset " + rename,
        chunks: ["H", "AA"],
        rules: [
          { from: /^H(?=A(A)!)/u, to: "$1" },
          { from: /AA(?=!)/u, to: "" },
          { from: same ? /^HA(A)$/u : /^H(A)A$/u, to: "$1" },
          { from: /A/gu, to: rename },
        ],
        expected: rename + "!",
        exact: same,
      })),
    ),
    {
      name: "generated literal and copied byte",
      chunks: ["#", "ab"],
      rules: [
        { from: /^#(?=a(b)!)/u, to: "$1" },
        { from: "a", to: "xb" },
        { from: /xbb(?=!)|^#x|b$/gu, to: "" },
      ],
      expected: "b!",
      exact: false,
    },
    {
      name: "interior source fragment",
      chunks: ["b", "abc"],
      rules: [
        { from: /^b(?=(a)b(c)!)/u, to: "$1$&$2" },
        { from: /abc(?=!)/u, to: "" },
        { from: /^b/u, to: "" },
        { from: "abc", to: "X" },
      ],
      expected: "X!",
      exact: false,
    },
    {
      name: "pre-match prefix copied",
      chunks: ["HA", "B"],
      rules: [
        { from: /AB/u, to: "$&$`" },
        { from: /^HAB?/u, to: "" },
      ],
      expected: "H!",
      exact: true,
    },
    {
      name: "different offsets in one arrival",
      chunks: ["H", "AA"],
      rules: [
        { from: /^H(?=A(A)!)/u, to: "$1" },
        { from: /AA(?=!)/u, to: "" },
        { from: /^H(A)A$/u, to: "$1" },
      ],
      expected: "A!",
      exact: false,
    },
    {
      name: "same offset in one arrival",
      chunks: ["H", "AA"],
      rules: [
        { from: /^H(?=A(A)!)/u, to: "$1" },
        { from: /AA(?=!)/u, to: "" },
        { from: /^HA(A)$/u, to: "$1" },
      ],
      expected: "A!",
      exact: true,
    },
    {
      name: "same width but different source",
      chunks: ["A", "A"],
      rules: [
        { from: /^A(?=A!)/u, to: "#" },
        { from: "#", to: "" },
        { from: /A$/u, to: "?" },
      ],
      expected: "A!",
      exact: false,
    },
    {
      name: "later replacement covers both prefixes",
      chunks: ["#", "answer"],
      rules: [
        { from: /^#(?=answer!)/u, to: "" },
        { from: /^#?answer/u, to: "ready" },
      ],
      expected: "ready!",
      exact: true,
    },
    {
      name: "both prefixes removed",
      chunks: ["#", "answer"],
      rules: [
        { from: /^#(?=answer!)/u, to: "" },
        { from: /^#/u, to: "" },
      ],
      expected: "answer!",
      exact: true,
    },
    {
      name: "repeated word at distinct offsets",
      chunks: ["tag", "tag"],
      rules: [
        { from: /^tag(?=tag!)/u, to: "XYZ" },
        { from: "XYZ", to: "" },
        { from: /tag$/u, to: "other" },
      ],
      expected: "tag!",
      exact: false,
    },
    {
      name: "prefix copied into candidate slot",
      chunks: ["A", "A"],
      rules: [
        { from: /A$/u, to: "$`" },
        { from: /^A/u, to: "" },
      ],
      expected: "A!",
      exact: false,
    },
    {
      name: "capture copied into candidate slot",
      chunks: ["A", "A"],
      rules: [
        { from: /(?<=(A))A$/u, to: "$1" },
        { from: /^A/u, to: "" },
      ],
      expected: "A!",
      exact: false,
    },
    {
      name: "renamed prefix copy",
      chunks: ["A", "x"],
      rules: [
        { from: "x", to: ".$`" },
        { from: /A/gu, to: "Q" },
        { from: "Q.", to: "" },
      ],
      expected: "Q!",
      exact: false,
    },
    {
      name: "expanded prefix copy",
      chunks: ["A", "x"],
      rules: [
        { from: "x", to: ".$`" },
        { from: /A/gu, to: "word" },
        { from: "word.", to: "" },
      ],
      expected: "word!",
      exact: false,
    },
    {
      name: "second copy of earlier input",
      chunks: ["A", "AxB"],
      rules: [
        { from: /A(?=xB$)/u, to: "$`" },
        { from: "B", to: "$`" },
        { from: "AAxA", to: "" },
      ],
      expected: "Ax!",
      exact: false,
    },
    {
      name: "disjoint prefix copies removed",
      chunks: ["H", "A"],
      rules: [
        { from: /A$/u, to: "$`$&$`" },
        { from: /H/gu, to: "" },
      ],
      expected: "A!",
      exact: true,
    },
    {
      name: "nonadjacent captured copies removed",
      chunks: ["H", "A"],
      rules: [
        { from: /(?<=(H))(A)$/u, to: "$1$2$1" },
        { from: /H/gu, to: "" },
      ],
      expected: "A!",
      exact: true,
    },
    {
      name: "same text from retained path",
      chunks: ["src", "/src"],
      tail: ".ts",
      rules: [{ from: /^.*\//u, to: "" }],
      expected: "src.ts",
      exact: "tracked",
    },
    {
      name: "erased decorated header",
      chunks: ["H", "answer"],
      rules: [
        { from: /^(H)/u, to: "$<$1>" },
        { from: "$<H>", to: "" },
      ],
      expected: "answer!",
      exact: "tracked",
    },
  ].flatMap(({ name, chunks, rules, expected, exact, tail = "!" }) =>
    ["mixed", "all", "last"].map((tracking) => ({
      name,
      chunks,
      rules,
      expected,
      tail,
      exact: exact === "tracked" ? tracking !== "mixed" : exact,
      tracking,
    })),
  ),
)(
  "queued source alignment: $name tracking=$tracking",
  async ({ chunks, rules, expected, exact, tracking, tail }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({ streamFn: () => source, output: rules }),
      callContext(model, "alignment"),
    )(model, { messages: [] });
    for (const [index, delta] of [...chunks, tail].entries()) {
      clock.mockReturnValue(start + 20 * (index + 1));
      source.push(
        {
          type: "text_delta",
          contentIndex: 0,
          delta,
          ...(tracking === "mixed" && index === 2 ? { buffered: true } : {}),
        },
        tracking === "all" || (tracking === "last" && index === 2)
          ? { trackTextAppends: true }
          : undefined,
      );
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, chunks.join("") + tail);
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      exact
        ? { first: 40, bound: undefined, generation: 60 }
        : { first: undefined, bound: 60, generation: undefined },
    );
  },
);

it.each(
  [true, false].flatMap((held) =>
    [true, false].flatMap((traced) =>
      [
        { from: /^H(answer)/u, to: "$1!" },
        { from: /^(H)(answer)/u, to: "$2$1", strip: "answer" },
        { from: /^(H)(answer)/u, to: "$2$1", strip: "answer", stacked: true },
        { from: /^(H)(answer)/u, to: "$2$1$2", strip: "answer" },
        { from: /^H(?<body>answer)/u, to: "$<body>!" },
        { from: /^H(ans)(wer)/u, to: "$1$2!" },
      ].map(({ from, to, strip, stacked }) => ({ from, to, held, traced, strip, stacked })),
    ),
  ),
)(
  "captured delivery: $to held=$held traced=$traced stacked=$stacked",
  async ({ from, to, held, traced, strip, stacked }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const remove = strip ? [{ from: strip, to: "" }] : [];
    const first = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from, to }, ...(stacked ? [] : remove)],
    });
    const transform = stacked
      ? wrapStreamFnTextTransforms({ streamFn: first, output: remove })
      : first;
    const invoke = traced
      ? wrapStreamFnWithDiagnosticModelCallEvents(transform, callContext(model, "capture"))
      : transform;
    const stream = await invoke(model, { messages: [] });
    for (const [ms, delta, buffered] of [
      [20, "H", !held],
      [40, "answer", held],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        ...(buffered ? { buffered: true } : {}),
      });
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, "Hanswer");
    const seen = await collectTextDelivery(stream);
    const expected = strip ? (to === "$2$1$2" ? "Hanswer" : "H") : "answer!";
    expect(seen).toEqual([[expected, strip ? !held : held]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    if (traced) {
      expect(await exportedTiming()).toEqual(
        held || strip
          ? { first: undefined, bound: 40, generation: undefined }
          : { first: 40, bound: undefined, generation: 60 },
      );
    }
  },
);

it.each(
  [false, true].flatMap((provisional) =>
    ["absent", "remove answer", "remove header"].map((rewrite) => ({ provisional, rewrite })),
  ),
)(
  "forwarded unobserved replay: $rewrite provisional=$provisional",
  async ({ provisional, rewrite }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const replay = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      () => queue,
      callContext(model, "forwarded"),
    )(model, { messages: [] });
    clock.mockReturnValue(start + 20);
    source.push({ type: "text_delta", contentIndex: 0, delta: "header" });
    clock.mockReturnValue(start + 40);
    source.push(
      { type: "text_delta", contentIndex: 0, delta: "answer" },
      { snapshotAt: start + 35, ...(provisional ? { provisional: true } : {}) },
    );
    const chunk = await source[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing replay");
    }
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, true);
    replay.push(copy);
    const from =
      rewrite === "absent" ? /^unused/u : rewrite === "remove header" ? /^header/u : /answer$/u;
    const inner = await wrapStreamFnTextTransforms({
      streamFn: () => replay,
      output: [{ from, to: "" }],
    })(model, { messages: [] });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const result = await inner[Symbol.asyncIterator]().next();
    const count = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
    scans.mockRestore();
    if (result.done || result.value.type !== "text_delta") {
      throw new Error("missing forwarded text");
    }
    expect(count).toBe(0);
    queue.push(result.value);
    clock.mockReturnValue(start + 100);
    const expected =
      rewrite === "absent" ? "headeranswer" : rewrite === "remove header" ? "answer" : "header";
    finishTextAt100(queue, model, expected);
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, true]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual({
      first: undefined,
      bound: !provisional && rewrite !== "remove answer" ? 35 : 40,
      generation: undefined,
    });
  },
);

it.each(
  [
    {
      name: "remove header",
      head: "H",
      body: "answer",
      first: { from: /^H/u, to: "" },
      next: { from: /^answer/u, to: "ready" },
      expected: "ready!",
    },
    {
      name: "duplicate completed capture",
      head: "<name",
      body: ">",
      first: { from: /^<(\w+)>/u, to: "$&$1" },
      next: { from: "<name>", to: "" },
      expected: "name!",
    },
    {
      name: "duplicate completed named capture",
      head: "<name",
      body: ">",
      first: { from: /^<(?<word>\w+)>/u, to: "$&$<word>" },
      next: { from: "<name>", to: "" },
      expected: "name!",
    },
    {
      name: "copy and select",
      head: "H",
      body: "answer",
      first: { from: /^(H)(answer)/u, to: "$2$1" },
      next: { from: /^answer/u, to: "" },
      expected: "H!",
    },
    {
      name: "copy and discard",
      head: "H",
      body: "A",
      first: { from: /A$/u, to: "$`$&$`" },
      next: { from: /H/gu, to: "" },
      expected: "A!",
    },
    {
      name: "literal suffix",
      head: "H",
      body: "answer",
      first: { from: /^(H)answer/u, to: "$1answer" },
      next: { from: "H", to: "" },
      expected: "answer!",
    },
    {
      name: "conditional prefix",
      head: "#",
      body: "answer",
      first: { from: /^#(?=answer!)/u, to: "" },
      next: { from: /^#?answer/u, to: "ready" },
      expected: "ready!",
    },
    {
      name: "repeated input",
      head: "src",
      body: "/src",
      first: { from: /^.*\//u, to: "" },
      next: { from: /^src/u, to: "path" },
      expected: "path!",
    },
    {
      name: "consumed delimiter",
      head: "Hanswer",
      body: ";",
      first: { from: /^H(answer);/u, to: "$1" },
      next: { from: /answer/u, to: "ready" },
      expected: "ready!",
    },
    {
      name: "disambiguated suffix",
      head: "H",
      body: "answer",
      first: { from: /^H(?=answer!)/u, to: "x" },
      next: { from: /^[Hx]/u, to: "" },
      expected: "answer!",
    },
  ].flatMap(({ name, head, body, first, next, expected }) =>
    ["live", "buffered", "head held", "tail held", "replay"].map((delivery) => ({
      name,
      head,
      body,
      first,
      next,
      expected,
      delivery,
    })),
  ),
)(
  "equivalent output chains: $name / $delivery",
  async ({ head, body, first, next, expected, delivery }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const run = async (stacked: boolean) => {
      clock.mockReturnValue(start);
      const queue = createAssistantMessageEventStream();
      const source = delivery === "replay" ? createAssistantMessageEventStream() : queue;
      const inner = wrapStreamFnTextTransforms({
        streamFn: () => queue,
        output: stacked ? [first] : [first, next],
      });
      const id = stacked ? "stacked" : "single";
      const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
        stacked ? wrapStreamFnTextTransforms({ streamFn: inner, output: [next] }) : inner,
        callContext(model, id),
      )(model, { messages: [] });
      for (const [ms, delta, held] of [
        [20, head, "head held"],
        [40, body, "tail held"],
      ] as const) {
        clock.mockReturnValue(start + ms);
        source.push(
          {
            type: "text_delta",
            contentIndex: 0,
            delta,
            ...(delivery === held || delivery === "buffered" ? { buffered: true } : {}),
          },
          { trackTextAppends: true },
        );
      }
      if (source !== queue) {
        const item = await source[Symbol.asyncIterator]().next();
        if (item.done || item.value.type !== "text_delta") {
          throw new Error("missing replay source");
        }
        const replay = { ...item.value };
        copyAssistantEventTimes(item.value, replay, true);
        queue.push(replay);
      }
      clock.mockReturnValue(start + 60);
      queue.push(
        {
          type: "text_delta",
          contentIndex: 0,
          delta: "!",
          ...(delivery === "buffered" ? { buffered: true } : {}),
        },
        { trackTextAppends: true },
      );
      clock.mockReturnValue(start + 100);
      finishTextAt100(queue, model, head + body + "!");
      const seen = [];
      for await (const event of stream) {
        if (event.type === "text_delta") {
          seen.push({ delta: event.delta, buffered: Boolean(event.buffered) });
        }
      }
      const content = (await stream.result()).content;
      expect(seen).toMatchObject([{ delta: expected }]);
      expect(content).toMatchObject([{ type: "text", text: expected }]);
      await waitForDiagnosticEventsDrained();
      await sdk.provider.forceFlush();
      const spans = sdk.exporter
        .getFinishedSpans()
        .filter((span) => span.name === "openclaw.model.call");
      expect(spans).toHaveLength(stacked ? 2 : 1);
      const attrs = spans.at(-1)?.attributes;
      const bound = attrs?.["openclaw.model_call.time_to_first_token_upper_bound_ms"];
      const firstAt = attrs?.["openclaw.model_call.time_to_first_token_ms"];
      const generation = attrs?.["openclaw.model_call.generation_duration_ms"];
      expect(firstAt ?? bound).toBeTypeOf("number");
      return { seen, content, firstAt, bound, generation };
    };
    const single = await run(false);
    expect(await run(true)).toEqual(single);
    if (first.to.startsWith("$&$")) {
      const live = delivery === "live";
      expect(single).toMatchObject({
        firstAt: live ? 40 : undefined,
        bound: live ? undefined : 40,
        generation: live ? 60 : undefined,
      });
    }
  },
);

it.each(
  [false, true].flatMap((replay) =>
    [false, true].flatMap((late) => [false, true].map((split) => ({ replay, late, split }))),
  ),
)(
  "verified forwarded prefix: replay=$replay late=$late split=$split",
  async ({ replay, late, split }) => {
    const clock = producerClock();
    const original = createAssistantMessageEventStream();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const head = replay ? "tag" : "XH";
    const select = replay
      ? [{ from: /^tag;?/u, to: "" }]
      : [
          { from: /^X(H):/u, to: "$1" },
          { from: /^XH;?$/u, to: "" },
        ];
    const inner = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: late ? /;(?=!)/u : /;/u, to: ":" }],
    });
    const outer = wrapStreamFnTextTransforms({
      streamFn: split ? () => queue : inner,
      output: select,
    });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      outer,
      callContext(model, "verified"),
    )(model, { messages: [] });
    for (const [ms, delta] of [
      [20, head],
      [40, ";"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      (replay ? original : source).push(
        { type: "text_delta", contentIndex: 0, delta },
        { trackTextAppends: true },
      );
    }
    if (replay) {
      const chunk = await original[Symbol.asyncIterator]().next();
      if (chunk.done || chunk.value.type !== "text_delta") {
        throw new Error("missing source");
      }
      const copy = { ...chunk.value };
      copyAssistantEventTimes(chunk.value, copy, true);
      source.push(copy);
    }
    const fresh = replay ? 80 : 60;
    clock.mockReturnValue(start + fresh);
    source.push({ type: "text_delta", contentIndex: 0, delta: "!" }, { trackTextAppends: true });
    if (split) {
      const transformed = await inner(model, { messages: [] });
      const part = await transformed[Symbol.asyncIterator]().next();
      if (part.done || part.value.type !== "text_delta") {
        throw new Error("missing transformed prefix");
      }
      expect(part.value.delta).toBe(head + ":!");
      queue.push(part.value);
    }
    clock.mockReturnValue(start + 100);
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: head + (split ? ":!" : ";!") }];
    finalizeTransportStream({
      stream: split ? queue : source,
      output: message,
      terminalAt: start + 100,
    });
    const seen = await collectTextDelivery(stream);
    const expected = replay ? ":!" : "H!";
    expect(seen).toEqual([[expected, replay]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      late || replay
        ? { first: undefined, bound: late ? fresh : 40, generation: undefined }
        : { first: 40, bound: undefined, generation: 60 },
    );
  },
);

it.each(
  [true, false].flatMap((tracked) =>
    ["none", "first", "second"].map((keep) => ({ tracked, keep })),
  ),
)("prefix-limited replay: tracked=$tracked keep=$keep", async ({ tracked, keep }) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const select = keep === "none" ? /^debug:/u : keep === "first" ? /^#/u : /^#A/u;
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({ streamFn: () => queue, output: [{ from: select, to: "" }] }),
    callContext(model, "partial"),
  )(model, { messages: [] });
  const chunks =
    keep === "none"
      ? ([
          [20, "header"],
          [40, "answer"],
        ] as const)
      : ([
          [10, "#"],
          [20, "A"],
          [40, "!"],
        ] as const);
  for (const [ms, delta] of chunks) {
    clock.mockReturnValue(start + ms);
    const part = { type: "text_delta" as const, contentIndex: 0, delta };
    recordAssistantEventSnapshot(
      part,
      ms === 20 ? start + 15 : ms === 10 ? start + 5 : undefined,
      ms === 10,
      undefined,
      undefined,
      tracked,
    );
    source.push(part);
  }
  const inner = await wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: [keep === "none" ? { from: /^debug:/u, to: "" } : { from: /(A)!/u, to: "$1$1" }],
  })(model, { messages: [] });
  const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
  const chunk = await inner[Symbol.asyncIterator]().next();
  if (!tracked) {
    expect(
      scans.mock.contexts.filter(
        (pattern) => pattern instanceof RegExp && ["^debug:", "(A)!"].includes(pattern.source),
      ),
    ).toHaveLength(0);
  }
  scans.mockRestore();
  if (chunk.done || chunk.value.type !== "text_delta") {
    throw new Error("missing source");
  }
  const text = keep === "none" ? "headeranswer" : "#AA";
  expect(chunk.value.delta).toBe(text);
  const replay = { ...chunk.value };
  copyAssistantEventTimes(chunk.value, replay, true);
  queue.push(replay);
  clock.mockReturnValue(start + 100);
  finishTextAt100(queue, model, text);
  const seen = await collectTextDelivery(stream);
  const expected = keep === "none" ? text : keep === "first" ? "AA" : "A";
  expect(seen).toEqual([[expected, true]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual({
    first: undefined,
    bound: keep === "second" ? 40 : 15,
    generation: undefined,
  });
});

it.each(
  ["direct", "forwarded", "prefixed"].flatMap((route) =>
    ["bounded", "end", "lookbehind"].flatMap((capture) =>
      [false, true].map((decorate) => ({ route, capture, decorate })),
    ),
  ),
)(
  "forwarded copied completion: $route $capture decorate=$decorate",
  async ({ route, capture, decorate }) => {
    const split = route !== "direct";
    const prefix = route === "prefixed" ? "x" : "";
    const atEnd = capture === "end";
    const lookbehind = capture === "lookbehind";
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const separator = atEnd ? "B" : ":";
    const copy = { from: lookbehind ? /(?<=(H))A:/u : atEnd ? /^H(AB)/u : /^H(A):/u, to: "$&$1" };
    const remove = { from: prefix + "HA" + separator, to: "" };
    const last = decorate ? [{ from: /^[AH]B?!/u, to: "$&?" }] : [];
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => (split ? queue : source),
        output: split ? [remove, ...last] : [copy, remove, ...last],
      }),
      callContext(model, "complete"),
    )(model, { messages: [] });
    for (const [ms, delta] of [
      [20, "HA"],
      [40, separator],
      [60, "!"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push({ type: "text_delta", contentIndex: 0, delta }, { trackTextAppends: true });
    }
    const copied = lookbehind ? "H!" : atEnd ? "AB!" : "A!";
    const expected = copied + (decorate ? "?" : "");
    if (split) {
      const inner = await wrapStreamFnTextTransforms({ streamFn: () => source, output: [copy] })(
        model,
        { messages: [] },
      );
      const chunk = await inner[Symbol.asyncIterator]().next();
      if (chunk.done || chunk.value.type !== "text_delta") {
        throw new Error("missing source");
      }
      expect(chunk.value.delta).toBe("HA" + separator + copied);
      if (prefix) {
        clock.mockReturnValue(start + 70);
        queue.push({ type: "text_delta", contentIndex: 0, delta: prefix });
      }
      queue.push(chunk.value);
    }
    clock.mockReturnValue(start + 100);
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: prefix + "HA" + separator + (split ? copied : "!") }];
    finalizeTransportStream({
      stream: split ? queue : source,
      output: message,
      terminalAt: start + 100,
    });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual({ first: 40, bound: undefined, generation: 60 });
  },
);

it.each(["disabled", "endpoint"])(
  "passive snapshot activity avoids regex work: %s",
  async (mode) => {
    setDiagnosticsEnabledForProcess(false);
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const from = /^debug:/u;
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({ streamFn: () => source, output: [{ from, to: "" }] }),
      {
        runId: "passive",
        provider: model.provider,
        model: model.id,
        api: model.api,
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "passive",
        config:
          mode === "endpoint"
            ? {
                diagnostics: {
                  enabled: true,
                  otel: { enabled: true, captureModelServerAddress: true },
                },
              }
            : undefined,
      },
    );
    const stream = await invoke(model, { messages: [] });
    source.push(
      { type: "text_delta", contentIndex: 0, delta: "header" },
      { snapshotAt: Date.now() },
    );
    source.push({ type: "text_delta", contentIndex: 0, delta: "answer" });
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: "headeranswer" }];
    finalizeTransportStream({ stream: source, output: message, terminalAt: Date.now() });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const seen = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        seen.push(event.delta);
      }
    }
    const work = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
    scans.mockRestore();
    expect(seen).toEqual(["headeranswer"]);
    expect((await stream.result()).content).toMatchObject(message.content);
    expect(work).toBe(0);
  },
);

it.each(["late middle", "ordered", "replayed", "retained"])(
  "capture dependency chronology: %s",
  async (mode) => {
    const clock = producerClock();
    const original = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const replay = mode === "replayed" || mode === "retained";
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => queue,
        output: replay
          ? [
              { from: mode === "retained" ? /^unused/u : /^H(?!A:).*$/u, to: "" },
              { from: /(A):/u, to: "$1" },
            ]
          : [{ from: /^H(A)B:/u, to: "$1" }],
      }),
      callContext(model, "dependency"),
    )(model, { messages: [] });
    const delta = (value: string) => ({
      type: "text_delta" as const,
      contentIndex: 0,
      delta: value,
    });
    if (replay) {
      for (const [ms, value] of [
        [20, "H"],
        [40, "A"],
        [60, ":"],
      ] as const) {
        clock.mockReturnValue(start + ms);
        original.push(delta(value), {
          trackTextAppends: true,
          ...(ms !== 60 ? { snapshotAt: start + ms - 5 } : {}),
          ...(ms === 20 ? { provisional: true as const } : {}),
        });
      }
      const part = await original[Symbol.asyncIterator]().next();
      if (part.done || part.value.type !== "text_delta") {
        throw new Error("missing replay");
      }
      const copy = { ...part.value };
      copyAssistantEventTimes(part.value, copy, true);
      queue.push(copy);
    } else {
      clock.mockReturnValue(start + 20);
      queue.push(delta("HA"), { trackTextAppends: true });
      const delimiter = delta(":");
      clock.mockReturnValue(start + 40);
      recordAssistantEventSnapshot(delimiter, undefined, false, undefined, undefined, true);
      clock.mockReturnValue(start + (mode === "ordered" ? 30 : 80));
      queue.push(delta("B"), { trackTextAppends: true });
      queue.push(delimiter);
      clock.mockReturnValue(start + 100);
      queue.push(delta("!"), { trackTextAppends: true });
    }
    clock.mockReturnValue(start + 120);
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: replay ? "HA:" : "HAB:!" }];
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 120 });
    const seen = await collectTextDelivery(stream);
    const expected = replay ? "HA" : "A!";
    expect(seen).toEqual([[expected, replay]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      mode === "ordered"
        ? { first: 40, generation: 80, bound: undefined }
        : {
            first: undefined,
            generation: undefined,
            bound: mode === "retained" ? 35 : replay ? 60 : 100,
          },
    );
  },
);

it.each(["unstamped", "provisional", "confirmed"])(
  "whole-capture projection work stays constant across queue lengths: %s",
  async (stamp) => {
    const model = makeCompletionsModel();
    const count = async (size: number) => {
      const source = createAssistantMessageEventStream();
      const from = /^([\s\S]*)$/u;
      const stream = await wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: [{ from, to: "[$1]" }],
      })(model, { messages: [] });
      for (let i = 0; i < size; i++) {
        source.push(
          { type: "text_delta", contentIndex: 0, delta: "a" },
          {
            trackTextAppends: true,
            ...(stamp === "unstamped" ? {} : { snapshotAt: 1_800_000_000_000 + i }),
            ...(stamp === "provisional" ? { provisional: true as const } : {}),
          },
        );
      }
      const message = createAssistantOutput(model);
      message.content = [{ type: "text", text: "a".repeat(size) }];
      finalizeTransportStream({ stream: source, output: message, terminalAt: Date.now() });
      const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
      const chunk = await stream[Symbol.asyncIterator]().next();
      if (chunk.done || chunk.value.type !== "text_delta") {
        throw new Error("missing transformed queue");
      }
      const replay = { ...chunk.value };
      copyAssistantEventTimes(chunk.value, replay, true);
      expect(replay.buffered).toBe(true);
      const timing = getAssistantEventTimes(replay);
      expect(timing?.snapshotAt).toBe(stamp === "unstamped" ? undefined : 1_800_000_000_000);
      const runs = scans.mock.contexts.filter(
        (pattern) => pattern instanceof RegExp && pattern.source === from.source,
      ).length;
      scans.mockRestore();
      const expected = "[" + "a".repeat(size) + "]";
      expect(chunk.value).toMatchObject({ type: "text_delta", delta: expected });
      expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
      return runs;
    };
    const small = await count(4);
    expect(await count(128)).toBe(small);
  },
);

it.each(["remove first", "mixed", "replay confirmed", "replay invalid"])(
  "retained evidence on demand: %s",
  async (mode) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const replay = mode.startsWith("replay");
    const remove = mode === "remove first";
    const outer = wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: [
        replay
          ? { from: mode === "replay confirmed" ? /^A(?=[BX])/u : /^A(?=X)/u, to: "shown" }
          : { from: /^header/u, to: "" },
      ],
    });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      mode === "mixed" ? () => queue : outer,
      callContext(model, "demand"),
    )(model, { messages: [] });
    for (const [ms, delta] of [
      [20, replay ? "AB" : "header"],
      [40, replay ? "!" : "answer"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      const event = {
        type: "text_delta" as const,
        contentIndex: 0,
        delta,
        ...(mode === "mixed" && ms === 20 ? { buffered: true as const } : {}),
      };
      recordAssistantEventSnapshot(
        event,
        (remove ? 40 : 20) === ms ? start + ms - 5 : undefined,
        false,
        undefined,
        undefined,
        replay,
      );
      source.push(event);
    }
    const inner = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [replay ? { from: /^(A)B(?=!)/u, to: "$1X" } : { from: /^unused/u, to: "" }],
    })(model, { messages: [] });
    const chunk = await inner[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing source");
    }
    const text = replay ? "AX!" : "headeranswer";
    expect(chunk.value.delta).toBe(text);
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, replay);
    queue.push(copy);
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, text);
    const seen = await collectTextDelivery(stream);
    const expected = replay ? "shownX!" : remove ? "answer" : text;
    expect(seen).toEqual([[expected, !remove]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual({
      first: undefined,
      bound: remove ? 35 : mode === "replay invalid" ? 40 : 15,
      generation: undefined,
    });
  },
);

it.each([false, true].flatMap((forward) => [false, true].map((extra) => ({ forward, extra }))))(
  "managed queue before observation: forward=$forward extra=$extra",
  async ({ forward, extra }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    async function* wire() {
      for (const [ms, content] of [
        [20, "header"],
        [40, "answer"],
        [60, "!"],
      ] as const) {
        clock.mockReturnValue(start + ms);
        yield makeCompletionsChunk({ content });
      }
      yield makeCompletionsChunk({}, "stop");
    }
    const output = createAssistantOutput(model);
    const terminalAt = await processCompletionsStream(wire(), output, model, source, {
      mode: "managed",
    });
    finalizeTransportStream({ stream: source, output, terminalAt });
    const pattern = /^header/u;
    const inner = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: pattern, to: "" }],
    })(model, { messages: [] });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const parts = [];
    for await (const event of inner) {
      if (event.type === "text_delta") {
        parts.push(event.delta);
        queue.push(event);
      }
    }
    expect(parts).toEqual(["answer!"]);
    expect((await inner.result()).content).toMatchObject([{ type: "text", text: "answer!" }]);
    if (extra) {
      clock.mockReturnValue(start + 80);
      queue.push({ type: "text_delta", contentIndex: 0, delta: "?" });
    }
    const work = scans.mock.contexts.filter(
      (item) => item instanceof RegExp && item.source === pattern.source,
    ).length;
    scans.mockRestore();
    expect(work).toBe(0);
    const read = () => queue;
    clock.mockReturnValue(start);
    const stream = forward
      ? await wrapStreamFnWithDiagnosticModelCallEvents(read, callContext(model, "later"))(model, {
          messages: [],
        })
      : read();
    clock.mockReturnValue(start + 100);
    const expected = extra ? "answer!?" : "answer!";
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: expected }];
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject(message.content);
    if (forward) {
      expect(await exportedTiming()).toEqual({ first: 40, bound: undefined, generation: 60 });
    }
  },
);

it.each(
  [true, false].flatMap((late) =>
    ["consumed", "direct", "lookahead", "generated", "inherited", "behind"].map((kind) => ({
      late,
      kind,
    })),
  ),
)("capture requires earlier prefix: late=$late kind=$kind", async ({ late, kind }) => {
  const inherited = kind === "inherited";
  const generated = kind === "generated";
  const behind = kind === "behind";
  const direct = kind !== "consumed" && !inherited && !behind;
  const lookahead = kind === "lookahead";
  const clock = producerClock();
  const queue = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: behind
        ? [
            { from: /(?<=(H))(A):/u, to: "$1$2X" },
            { from: /H|A(?!X):?/gu, to: "" },
          ]
        : generated
          ? [
              { from: /^(H)A/u, to: "$1X" },
              { from: "H", to: "" },
            ]
          : inherited
            ? [
                { from: /^H(A)/u, to: "$1$1" },
                { from: /^AA(B)/u, to: "$1:" },
              ]
            : lookahead
              ? [
                  { from: /^H(?=(A))/u, to: "$1" },
                  { from: /^A$/u, to: "" },
                ]
              : direct
                ? [
                    { from: /^H(A)/u, to: "$1:" },
                    { from: /^[HA]$/u, to: "" },
                  ]
                : [{ from: /^H(A):/u, to: "$1" }],
    }),
    callContext(model, "prefix"),
  )(model, { messages: [] });
  const delta = (value: string) => ({
    type: "text_delta" as const,
    contentIndex: 0,
    delta: value,
  });
  const a = delta("A");
  const colon = delta(inherited ? "B" : ":");
  const h = delta("H");
  for (const [ms, event] of [
    [late ? 80 : 10, h],
    [20, a],
    [40, colon],
    [100, delta("!")],
  ] as const) {
    if (direct && event === colon) {
      continue;
    }
    clock.mockReturnValue(start + ms);
    recordAssistantEventSnapshot(event, undefined, false, undefined, undefined, true);
    queue.push(event);
  }
  clock.mockReturnValue(start + 120);
  const message = createAssistantOutput(model);
  message.content = [{ type: "text", text: inherited ? "HAB!" : direct ? "HA!" : "HA:!" }];
  finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 120 });
  const seen = await collectTextDelivery(stream);
  const expected = behind
    ? "AX!"
    : inherited
      ? "B:!"
      : generated
        ? "X!"
        : lookahead
          ? "AA!"
          : direct
            ? "A:!"
            : "A!";
  expect(seen).toEqual([[expected, false]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual(
    late
      ? { first: undefined, bound: 100, generation: undefined }
      : { first: direct ? 20 : 40, bound: undefined, generation: direct ? 100 : 80 },
  );
});

it.each([false, true])("shared sticky output rules: stacked=%s", async (stacked) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const pattern = /./uy;
  const x = { from: pattern, to: "X" };
  const y = { from: pattern, to: "Y" };
  const inner = wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: stacked ? [x] : [x, y],
  });
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    stacked ? wrapStreamFnTextTransforms({ streamFn: inner, output: [y] }) : inner,
    callContext(model, "sticky"),
  )(model, { messages: [] });
  for (const [ms, delta] of [
    [20, "a"],
    [40, "b"],
  ] as const) {
    clock.mockReturnValue(start + ms);
    source.push({ type: "text_delta", contentIndex: 0, delta }, { trackTextAppends: true });
  }
  clock.mockReturnValue(start + 100);
  const message = createAssistantOutput(model);
  message.content = [];
  finalizeTransportStream({ stream: source, output: message, terminalAt: start + 100 });
  const seen = await collectTextDelivery(stream);
  expect(seen).toEqual([["XY", false]]);
  expect((await stream.result()).content).toEqual([]);
  expect(await exportedTiming()).toEqual({ first: 20, bound: undefined, generation: 80 });
});

it.each([
  "pending",
  "identity",
  "empty",
  "erased",
  "same leading character",
  "different character",
])("projected eligibility: %s", async (mode) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const pending = mode === "pending" || mode === "identity";
  const empty = mode === "empty" || mode === "erased";
  const head = pending ? "preview" : empty ? "A" : "name=";
  const body = pending
    ? "answer"
    : empty
      ? "B"
      : mode === "same leading character"
        ? "new"
        : "other";
  const inner = wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: [
      pending
        ? { from: /(preview)(answer)/u, to: mode === "pending" ? "$1$2" : "$&" }
        : empty
          ? { from: /^A$/u, to: "" }
          : { from: /^name=(.+)$/u, to: "$1" },
    ],
  });
  const output = empty
    ? wrapStreamFnTextTransforms({
        streamFn: inner,
        output: [{ from: /^$/u, to: mode === "empty" ? "A" : "none" }],
      })
    : inner;
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    output,
    callContext(model, "eligibility"),
  )(model, { messages: [] });
  for (const [ms, delta] of [
    [20, head],
    [40, body],
  ] as const) {
    clock.mockReturnValue(start + ms);
    const event = { type: "text_delta" as const, contentIndex: 0, delta };
    recordAssistantEventSnapshot(
      event,
      undefined,
      false,
      pending && ms === 20 ? "text" : undefined,
      undefined,
      true,
    );
    source.push(event);
  }
  clock.mockReturnValue(start + 100);
  finishTextAt100(source, model, pending ? body : head + body);
  const seen = await collectTextDelivery(stream);
  expect(seen).toEqual([[pending || empty ? head + body : body, false]]);
  expect((await stream.result()).content).toMatchObject([
    { type: "text", text: empty ? head + body : body },
  ]);
  expect(await exportedTiming()).toEqual(
    empty
      ? { first: undefined, bound: 40, generation: undefined }
      : { first: 40, bound: undefined, generation: 60 },
  );
});

it.each([false, true])(
  "pending text before a projected live range: lookahead=%s",
  async (lookahead) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: [{ from: lookahead ? /Label(?=:)/u : /Label/u, to: "Reply" }],
      }),
      callContext(model, "after-draft"),
    )(model, { messages: [] });
    for (const [ms, delta] of [
      [10, "draft"],
      [20, " "],
      [40, "Label"],
      [60, ":"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      const event = { type: "text_delta" as const, contentIndex: 0, delta };
      recordAssistantEventSnapshot(
        event,
        undefined,
        false,
        ms === 10 ? "text" : undefined,
        undefined,
        true,
      );
      source.push(event);
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, " Label:");
    expect(await collectTextDelivery(stream)).toEqual([["draft Reply:", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: " Reply:" }]);
    expect(await exportedTiming()).toEqual(
      lookahead
        ? { first: undefined, bound: 60, generation: undefined }
        : { first: 40, bound: undefined, generation: 60 },
    );
  },
);

it("pending whole-capture checks scale with input length", async () => {
  const model = makeCompletionsModel();
  const measure = async (count: number) => {
    const original = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    for (let i = 0; i < count; i++) {
      const event = { type: "text_delta" as const, contentIndex: 0, delta: "x" };
      recordAssistantEventSnapshot(event, undefined, false, "text", undefined, true);
      original.push(event);
    }
    const chunk = await original[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing pending input");
    }
    let reads = 0;
    for (let part = getAssistantEventTimes(chunk.value)?.textAppends; part; part = part.previous) {
      const pending = part.pendingOutput;
      Object.defineProperty(part, "pendingOutput", {
        configurable: true,
        get() {
          reads++;
          return pending;
        },
      });
    }
    queue.push(chunk.value);
    const stream = await wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: [{ from: /^(.+)$/u, to: "[$1]" }],
    })(model, { messages: [] });
    const out = await stream[Symbol.asyncIterator]().next();
    expect(out.value).toMatchObject({ type: "text_delta", delta: "[" + "x".repeat(count) + "]" });
    return reads;
  };
  const small = await measure(16);
  expect(small).toBeGreaterThan(0);
  expect(await measure(128)).toBeLessThanOrEqual(small * 8);
});

it.each(["lookbehind", "repeat", "replay"])("forwarded source requirements: %s", async (mode) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const repeated = mode === "repeat";
  const replay = mode === "replay";
  const rules = repeated
    ? [{ from: /^tag(tag)/u, to: "$1" }]
    : replay
      ? [{ from: /^header/u, to: "" }]
      : [
          { from: /(?<=H)(A)/u, to: "$1:" },
          { from: /^H|^A$/gu, to: "" },
        ];
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({ streamFn: () => queue, output: rules }),
    callContext(model, "origin"),
  )(model, { messages: [] });
  const chunks = repeated
    ? ([
        [20, "tag"],
        [40, "tag"],
      ] as const)
    : replay
      ? ([
          [20, "head"],
          [40, "er"],
        ] as const)
      : ([
          [80, "H"],
          [20, "A"],
          [100, "!"],
        ] as const);
  for (const [ms, delta] of chunks) {
    clock.mockReturnValue(start + ms);
    const part = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta,
      ...(ms === 100 ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      part,
      replay && ms === 20 ? start + 15 : undefined,
      replay && ms === 20,
      undefined,
      undefined,
      repeated,
    );
    (replay ? source : queue).push(part);
  }
  if (replay) {
    const chunk = await source[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing replay");
    }
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, true);
    queue.push(copy);
    clock.mockReturnValue(start + 80);
    queue.push({ type: "text_delta", contentIndex: 0, delta: "answer" });
  }
  clock.mockReturnValue(start + 120);
  const message = createAssistantOutput(model);
  message.content = [{ type: "text", text: repeated ? "tagtag" : replay ? "headeranswer" : "HA!" }];
  finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 120 });
  const seen = await collectTextDelivery(stream);
  const expected = repeated ? "tag" : replay ? "answer" : "A:!";
  expect(seen).toEqual([[expected, false]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual(
    repeated || replay
      ? { first: replay ? 80 : 40, bound: undefined, generation: replay ? 40 : 80 }
      : { first: undefined, bound: 100, generation: undefined },
  );
});

it.each([false, true])("complete replay of copied owner: needs fresh=%s", async (fresh) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const queue = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: [{ from: fresh ? /^A(?=AB)/u : /^A/u, to: "" }],
    }),
    callContext(model, "duplicate"),
  )(model, { messages: [] });
  for (const [ms, delta] of [
    [20, "A"],
    [40, "!"],
  ] as const) {
    clock.mockReturnValue(start + ms);
    source.push({ type: "text_delta", contentIndex: 0, delta }, { trackTextAppends: true });
  }
  const inner = await wrapStreamFnTextTransforms({
    streamFn: () => source,
    output: [{ from: /^(A)!/u, to: "$1$1" }],
  })(model, { messages: [] });
  const chunk = await inner[Symbol.asyncIterator]().next();
  if (chunk.done || chunk.value.type !== "text_delta") {
    throw new Error("missing replay");
  }
  expect(chunk.value.delta).toBe("AA");
  const copy = { ...chunk.value };
  copyAssistantEventTimes(chunk.value, copy, true);
  queue.push(copy);
  clock.mockReturnValue(start + 80);
  queue.push({ type: "text_delta", contentIndex: 0, delta: "B" });
  clock.mockReturnValue(start + 100);
  finishTextAt100(queue, model, "AAB");
  const seen = await collectTextDelivery(stream);
  expect(seen).toEqual([["AB", true]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: "AB" }]);
  expect(await exportedTiming()).toEqual({
    first: undefined,
    bound: fresh ? 80 : 40,
    generation: undefined,
  });
});

it.each(
  [false, true].flatMap((stacked) =>
    [false, true].flatMap((held) =>
      [
        {
          name: "growing normalized suffix",
          head: "\\",
          body: "/file",
          first: { from: /^[\\/]+/u, to: "/" },
          next: { from: "missing", to: "" },
          expected: "/file",
          tail: false,
        },
        {
          name: "required normalized suffix",
          head: "\\",
          body: "/file",
          first: { from: /^[\\/]{2}/u, to: "/" },
          next: { from: "missing", to: "" },
          expected: "/file",
          tail: true,
        },
        {
          name: "growing literal",
          head: "-",
          body: "-item",
          first: { from: /^-+/u, to: "• " },
          next: { from: "missing", to: "" },
          expected: "• item",
          tail: false,
        },
        {
          name: "insert from left",
          first: { from: /(?<=A)/u, to: ":" },
          next: { from: "A", to: "" },
          expected: ":B",
          tail: false,
        },
        {
          name: "insert from right",
          first: { from: /(?=B)/u, to: ":" },
          next: { from: "A", to: "" },
          expected: ":B",
          tail: true,
        },
        {
          name: "extend matched head",
          first: { from: "A", to: "A:" },
          next: { from: "A", to: "" },
          expected: ":B",
          tail: false,
        },
        {
          name: "extend captured head",
          first: { from: /(A)/u, to: "$1:" },
          next: { from: "A", to: "" },
          expected: ":B",
          tail: false,
        },
        {
          name: "retain literal after capture",
          head: "Hello ",
          body: "world",
          first: { from: /^(Hello) world$/iu, to: "$1 world" },
          next: { from: "Hello ", to: "" },
          expected: "world",
          tail: true,
        },
        {
          name: "retain literal before capture",
          head: "Hello ",
          body: "world",
          first: { from: /^Hello (world)$/iu, to: "Hello $1" },
          next: { from: "Hello ", to: "" },
          expected: "world",
          tail: true,
        },
        {
          name: "retain literal between captures",
          head: "Hello ",
          body: "world!",
          first: { from: /^(Hello) world(!)$/iu, to: "$1 world$2" },
          next: { from: "Hello ", to: "" },
          expected: "world!",
          tail: true,
        },
        {
          name: "identity then select tail",
          first: { from: /ab/iu, to: "AB" },
          next: { from: /^A(B)/u, to: "$1" },
          expected: "B",
          tail: true,
        },
        {
          name: "retained head then identity",
          first: { from: "AB", to: "AC" },
          next: { from: /C/u, to: "$&" },
          expected: "AC",
          tail: false,
        },
        {
          name: "retained tail then capture",
          first: { from: "AB", to: "CB" },
          next: { from: /^C(B)/u, to: "$1" },
          expected: "B",
          tail: true,
        },
        {
          name: "remove retained head",
          first: { from: "AB", to: "AC" },
          next: { from: /^A(C)/u, to: "$1" },
          expected: "C",
          tail: true,
        },
      ].map(({ name, first, next, expected, tail, head = "A", body = "B" }) => ({
        head,
        body,
        name,
        first,
        next,
        expected,
        tail,
        held,
        stacked,
      })),
    ),
  ),
)(
  "projected literal slices: $name held=$held stacked=$stacked",
  async ({ first, next, expected, tail, held, stacked, head, body }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const inner = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: stacked ? [first] : [first, next],
    });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      stacked ? wrapStreamFnTextTransforms({ streamFn: inner, output: [next] }) : inner,
      callContext(model, "literal"),
    )(model, { messages: [] });
    for (const [ms, delta, buffered] of [
      [20, head, !held],
      [40, body, held],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        ...(buffered ? { buffered: true } : {}),
      });
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(source, model, head + body);
    const seen = await collectTextDelivery(stream);
    const buffered = tail ? held : !held;
    expect(seen).toEqual([[expected, buffered]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    const at = tail ? 40 : 20;
    expect(await exportedTiming()).toEqual(
      buffered
        ? { first: undefined, bound: at, generation: undefined }
        : { first: at, bound: undefined, generation: 100 - at },
    );
  },
);

it.each([false, true].flatMap((lookahead) => [false, true].map((fresh) => ({ lookahead, fresh }))))(
  "replay input boundary: lookahead=$lookahead needs fresh=$fresh",
  async ({ lookahead, fresh }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const from = lookahead
      ? fresh
        ? /^H(answer)(?=;!)/u
        : /^H(answer)(?=;)/u
      : fresh
        ? /^H(answer);(?=!)/u
        : /^H(answer);/u;
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({ streamFn: () => queue, output: [{ from, to: "$1" }] }),
      callContext(model, "delimiter"),
    )(model, { messages: [] });
    for (const [ms, delta] of [
      [20, "Hanswer"],
      [40, ";"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push({ type: "text_delta", contentIndex: 0, delta }, { trackTextAppends: true });
    }
    const chunk = await source[Symbol.asyncIterator]().next();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing replay");
    }
    const copy = { ...chunk.value };
    copyAssistantEventTimes(chunk.value, copy, true);
    queue.push(copy);
    clock.mockReturnValue(start + 80);
    queue.push({ type: "text_delta", contentIndex: 0, delta: "!" });
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, "Hanswer;!");
    const seen = await collectTextDelivery(stream);
    const expected = lookahead ? "answer;!" : "answer!";
    expect(seen).toEqual([[expected, true]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual({
      first: undefined,
      bound: fresh ? 80 : 40,
      generation: undefined,
    });
  },
);

it.each([false, true])(
  "independently forwarded duplicate basename: pending=%s",
  async (pending) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({ streamFn: () => queue, output: [{ from: /^.*\//u, to: "" }] }),
      callContext(model, "basename"),
    )(model, { messages: [] });
    const delta = (value: string) => ({
      type: "text_delta" as const,
      contentIndex: 0,
      delta: value,
    });
    const directory = delta("dir/");
    recordAssistantEventSnapshot(
      directory,
      undefined,
      pending,
      pending ? "text" : undefined,
      0,
      !pending,
    );
    queue.push(directory);
    clock.mockReturnValue(start + 20);
    source.push(delta("src"));
    clock.mockReturnValue(start + 40);
    source.push(delta("/src"));
    const part = await source[Symbol.asyncIterator]().next();
    if (part.done || part.value.type !== "text_delta") {
      throw new Error("missing path");
    }
    queue.push(part.value);
    clock.mockReturnValue(start + 60);
    queue.push(delta(".ts"));
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, "dir/src/src.ts");
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([["src.ts", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "src.ts" }]);
    expect(await exportedTiming()).toEqual({ first: 40, bound: undefined, generation: 60 });
  },
);

it.each(["H", "a longer header"])(
  "forwarded single arrival after rewriting header to %s",
  async (replacement) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => queue,
        output: [{ from: replacement, to: "" }],
      }),
      callContext(model, "forward"),
    )(model, { messages: [] });
    clock.mockReturnValue(start + 20);
    for (const delta of ["", "header"]) {
      source.push({ type: "text_delta", contentIndex: 0, delta, buffered: true });
    }
    const inner = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: /header/u, to: replacement }],
    })(model, { messages: [] });
    const forwarded = await inner[Symbol.asyncIterator]().next();
    if (forwarded.done || forwarded.value.type !== "text_delta") {
      throw new Error("missing header");
    }
    expect([forwarded.value.delta, forwarded.value.buffered]).toEqual([replacement, true]);
    queue.push(forwarded.value);
    clock.mockReturnValue(start + 80);
    queue.push(
      { type: "text_delta", contentIndex: 0, delta: "answer" },
      { trackTextAppends: true },
    );
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, replacement + "answer");
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([["answer", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "answer" }]);
    expect(await exportedTiming()).toEqual({ first: 80, bound: undefined, generation: 20 });
  },
);

it.each(
  ["tracked", "last tracked", "mixed"].flatMap((schedule) =>
    [
      "before",
      "after",
      "both",
      "escaped dollar",
      "dependent",
      "next character",
      "trailing dollar",
      "literal lookahead",
    ].map((decoration) => ({
      schedule,
      decoration,
    })),
  ),
)("standalone capture proof: $schedule / $decoration", async ({ schedule, decoration }) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const model = makeCompletionsModel();
  const literal = decoration === "literal lookahead";
  const body = literal ? "#tag" : "answer";
  const dependent = decoration === "dependent" || literal;
  const nextCharacter = decoration === "next character";
  const header = nextCharacter || literal ? "#" : "H";
  const before =
    decoration === "escaped dollar"
      ? "$"
      : decoration === "before" || decoration === "both"
        ? ":"
        : "";
  const after = decoration === "trailing dollar" ? "$" : decoration === "before" ? "" : ":";
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: literal
        ? [
            { from: /^#(?=#tag!)/u, to: "" },
            { from: /#tag$/u, to: "?" },
          ]
        : nextCharacter
          ? [{ from: /^#( *)(?=[^ ])/u, to: "$1" }]
          : [
              {
                from: dependent ? /^(H)(?=answer!)/u : /^(H)/u,
                to: (before === "$" ? "$$" : before) + "$1" + after,
              },
              { from: before + "H" + after, to: "" },
            ],
    }),
    callContext(model, "capture"),
  )(model, { messages: [] });
  for (const [ms, delta] of [
    [20, header],
    [40, body],
    [60, "!"],
  ] as const) {
    clock.mockReturnValue(start + ms);
    source.push(
      {
        type: "text_delta",
        contentIndex: 0,
        delta,
        ...(schedule === "mixed" && ms === 60 ? { buffered: true } : {}),
      },
      schedule === "tracked" || (schedule === "last tracked" && ms === 60)
        ? { trackTextAppends: true }
        : undefined,
    );
  }
  clock.mockReturnValue(start + 100);
  finishTextAt100(source, model, header + body + "!");
  const seen = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      seen.push(event.delta);
    }
  }
  expect(seen).toEqual([body + "!"]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: body + "!" }]);
  expect(await exportedTiming()).toEqual(
    dependent
      ? { first: undefined, bound: 60, generation: undefined }
      : { first: 40, bound: undefined, generation: 60 },
  );
});

it.each([false, true])(
  "unverified rewrite covers delayed earlier input: replay=$replay",
  async (replay) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      () => queue,
      callContext(model, "reverse"),
    )(model, { messages: [] });
    const delta = (value: string) => ({
      type: "text_delta" as const,
      contentIndex: 0,
      delta: value,
    });
    clock.mockReturnValue(start + 20);
    const tail = delta("tail");
    recordAssistantEventSnapshot(tail, undefined);
    clock.mockReturnValue(start + 80);
    source.push(delta("answer"));
    const delayed = { ...tail };
    copyAssistantEventTimes(tail, delayed, replay);
    source.push(delayed);
    const transform = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: "tail", to: "" }],
    })(model, { messages: [] });
    const next = await transform[Symbol.asyncIterator]().next();
    if (next.done || next.value.type !== "text_delta") {
      throw new Error("missing text");
    }
    expect(next.value.delta).toBe("answer");
    queue.push(next.value);
    clock.mockReturnValue(start + 100);
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: "answer" }];
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    const delivered = await collectTextDelivery(stream);
    expect(delivered).toEqual([["answer", false]]);
    expect((await stream.result()).content).toMatchObject(message.content);
    expect(await exportedTiming()).toEqual({ bound: undefined, first: 80, generation: 20 });
  },
);

it.each(["first snapshot", "tail snapshot", "live tail", "buffered tail"] as const)(
  "queued transform preserves only surviving evidence: %s",
  async (mode) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const snapshot = mode.endsWith("snapshot");
    const buffered = mode === "buffered tail";
    const queue = createAssistantMessageEventStream();
    const transform = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [{ from: /^_+/u, to: "" }],
    });
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      snapshot ? () => queue : transform,
      callContext(model, "transfer"),
    )(model, { messages: [] });
    for (const [ms, delta, held] of [
      [20, "_", buffered],
      [40, snapshot ? "_" : "answer", buffered],
      [70, snapshot ? "answer" : "!", !snapshot && !buffered],
    ] as const) {
      clock.mockReturnValue(start + ms);
      const stamp =
        (ms === 20 && mode === "first snapshot") || (ms === 40 && mode === "tail snapshot");
      source.push(
        { type: "text_delta", contentIndex: 0, delta, ...(held ? { buffered: true } : {}) },
        stamp ? { snapshotAt: start + ms } : undefined,
      );
    }
    const expected = snapshot ? "answer" : "answer!";
    if (snapshot) {
      const inner = await transform(model, { messages: [] });
      const first = await inner[Symbol.asyncIterator]().next();
      if (first.done || first.value.type !== "text_delta") {
        throw new Error("missing queued delta");
      }
      queue.push(first.value);
    }
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: snapshot ? expected : "_" + expected }];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({
      stream: snapshot ? queue : source,
      output: message,
      terminalAt: start + 100,
    });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, buffered]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      snapshot || buffered
        ? { bound: snapshot ? 70 : 40, first: undefined, generation: undefined }
        : { bound: undefined, first: 40, generation: 60 },
    );
  },
);

it.each(["direct", "endpoint", "traced"])(
  "Completions keeps the live suffix of a mixed parser release: %s",
  async (mode) => {
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const output = createAssistantOutput(model);
    if (mode === "endpoint") {
      setDiagnosticsEnabledForProcess(false);
    }
    async function* wire() {
      yield makeCompletionsChunk({ content: "<thi" });
      yield makeCompletionsChunk({ content: "s>answer" });
      yield makeCompletionsChunk({}, "stop");
    }
    const transform = wrapStreamFnTextTransforms({
      streamFn: async (_model, _context, options) => {
        const terminalAt = await processCompletionsStream(wire(), output, model, source, {
          mode: "managed",
          trackTextAppends: providerRequestObservation.tracksTextAppends(options),
        });
        finalizeTransportStream({ stream: source, output, terminalAt });
        return source;
      },
      output: [{ from: "<thi", to: "" }],
    });
    const invoke =
      mode === "direct"
        ? transform
        : wrapStreamFnWithDiagnosticModelCallEvents(transform, {
            runId: "split",
            provider: model.provider,
            model: model.id,
            api: model.api,
            trace: createDiagnosticTraceContext(),
            nextCallId: () => "split",
            config: {
              diagnostics: {
                enabled: true,
                otel: { enabled: true, captureModelServerAddress: true },
              },
            },
          });
    const stream = await invoke(model, { messages: [] });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([["s>answer", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "s>answer" }]);
  },
);

it.each([
  {
    name: "plain negative lookahead",
    plain: ["ax", "b"],
    inner: { from: /x(?=b)/u, to: "y" },
    outer: { from: /^a(?!x)/u, to: "Q" },
    expected: "Qyb",
    bound: 40,
    releaseOnly: true,
  },
  {
    name: "plain standalone",
    plain: ["cat", "s"],
    inner: { from: /at(?=s)/u, to: "ow" },
    outer: { from: /^c(?!at)/u, to: "C" },
    expected: "Cows",
    bound: 40,
    releaseOnly: true,
  },
  {
    name: "forwarded live tail",
    ordinary: true,
    inner: { from: "missing", to: "" },
    outer: { from: "prefix", to: "" },
    expected: "answer!",
    first: 40,
    tail: true,
    releaseOnly: true,
  },
  {
    name: "coalesced untracked before split",
    leading: "ready",
    draft: true,
    releaseOnly: true,
    inner: { from: "missing", to: "" },
    outer: { from: "absent", to: "" },
    expected: "ready<this>",
    first: 20,
  },
  {
    name: "buffered leading requeued",
    leading: "ready",
    buffered: true,
    requeue: true,
    releaseOnly: true,
    inner: { from: "missing", to: "" },
    outer: { from: "absent", to: "" },
    expected: "readyok",
    bound: 20,
  },
  {
    name: "mismatched held prefix discarded",
    inner: { from: /^<(?=this>!)/u, to: "X" },
    outer: { from: /^[<X]/u, to: "" },
    noMiddleChunk: true,
    expected: "this>!",
    first: 70,
  },
  {
    name: "shared lookahead same wrapper",
    inner: { from: /this>(?=!)/u, to: "Z>" },
    second: { from: /^<(?=[A-Za-z]+>)/u, to: "X" },
    outer: { from: "absent", to: "" },
    noMiddleChunk: true,
    expected: "XZ>!",
    bound: 70,
  },
  {
    name: "established bound requeued",
    leading: "ready",
    releaseOnly: true,
    tail: true,
    inner: { from: /^ready$/u, to: "" },
    outer: { from: "absent", to: "" },
    expected: "ready<this>!",
    bound: 70,
  },
  {
    name: "new bound requeued",
    leading: "ready",
    releaseOnly: true,
    tail: true,
    inner: { from: /^ready$/u, to: "" },
    outer: { from: /^ready(?=<this>!)/u, to: "X" },
    expected: "X<this>!",
    bound: 90,
  },
  {
    name: "whole release",
    inner: { from: "<this>", to: "X" },
    outer: { from: "X", to: "" },
    expected: "ok!",
    first: 80,
  },
  {
    name: "held prefix",
    inner: { from: "<", to: "" },
    outer: { from: "this>", to: "" },
    expected: "ok!",
    first: 80,
  },
  {
    name: "untracked prefix",
    inner: { from: "this", to: "tag" },
    outer: { from: "<", to: "" },
    expected: "tag>ok!",
    first: 70,
    requeue: "plain",
  },
  {
    name: "dependent release removed",
    inner: { from: /^<this>(?=ok)/u, to: "X" },
    outer: { from: "X", to: "" },
    expected: "ok!",
    first: 80,
  },
  {
    name: "third wrapper selects next arrival",
    inner: { from: /this>(?=ok)/u, to: "Z>" },
    middle: { from: "<", to: "" },
    outer: { from: "Z>", to: "" },
    expected: "ok!",
    first: 80,
  },
  {
    name: "standalone erased",
    noMiddleChunk: true,
    inner: { from: /this>(?=!)/u, to: "Z>" },
    outer: { from: /^<this>$/u, to: "" },
    expected: "<Z>!",
    bound: 90,
  },
  {
    name: "untracked leading text alone erased",
    leading: "ready",
    releaseOnly: true,
    inner: { from: "missing", to: "" },
    outer: { from: /^ready$/u, to: "" },
    expected: "ready<this>",
    bound: 70,
  },
  {
    name: "untracked leading text requeued",
    leading: "ready",
    releaseOnly: true,
    requeue: true,
    inner: { from: "missing", to: "" },
    outer: { from: "absent", to: "" },
    expected: "ready<this>",
    first: 20,
  },
  {
    name: "untracked leading text discarded",
    leading: "ready",
    releaseOnly: true,
    requeue: true,
    inner: { from: "missing", to: "" },
    outer: { from: "ready<", to: "" },
    expected: "this>",
    first: 70,
  },
  {
    name: "standalone shared lookahead",
    noMiddleChunk: true,
    inner: { from: /this>(?=!)/u, to: "Z>" },
    outer: { from: /^<(?=[A-Za-z]+>)/u, to: "X" },
    expected: "XZ>!",
    bound: 70,
  },
  {
    name: "standalone missing lookahead",
    noMiddleChunk: true,
    inner: { from: /this>(?=!)/u, to: "Z>" },
    outer: { from: /^<(?=Z>)/u, to: "X" },
    expected: "XZ>!",
    bound: 90,
  },
  {
    name: "standalone lookahead after cleanup",
    noMiddleChunk: true,
    requeue: true,
    inner: { from: /this>(?=!)/u, to: "Z>" },
    outer: { from: /^<(?=[A-Za-z]+>)/u, to: "X" },
    expected: "XZ>!",
    bound: 70,
  },
  {
    name: "standalone retained",
    noMiddleChunk: true,
    inner: { from: /this>(?=!)/u, to: "Z>" },
    outer: { from: /^<other>$/u, to: "" },
    expected: "<Z>!",
    bound: 70,
  },
  {
    name: "requeued suffix",
    inner: { from: "this", to: "tag" },
    outer: { from: "<", to: "" },
    expected: "tag>ok!",
    first: 70,
    requeue: true,
  },
  {
    name: "requeued release",
    inner: { from: "this", to: "tag" },
    outer: { from: "<tag>", to: "" },
    expected: "ok!",
    first: 80,
    requeue: true,
  },
  {
    name: "requeued replacement",
    inner: { from: "<this>", to: "X" },
    outer: { from: "X", to: "" },
    expected: "ok!",
    first: 80,
    requeue: true,
  },
  {
    name: "requeued first",
    inner: { from: "this", to: "tag" },
    outer: { from: "absent", to: "" },
    expected: "<tag>ok!",
    bound: 70,
    requeue: true,
  },
])(
  "projected parser release: $name",
  async ({
    inner,
    middle,
    outer,
    expected,
    first,
    bound,
    requeue,
    noMiddleChunk,
    leading,
    releaseOnly,
    draft,
    ordinary,
    plain,
    buffered,
    second,
    tail,
  }) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: () => queue,
        output: [{ from: "DRAFT", to: "" }, outer],
      }),
      callContext(model, "projection"),
    )(model, { messages: [] });
    const base = wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: second ? [inner, second] : [inner],
    });
    const wrapped = await (
      middle ? wrapStreamFnTextTransforms({ streamFn: base, output: [middle] }) : base
    )(model, { messages: [] });
    const delta = (text: string) => ({ type: "text_delta" as const, contentIndex: 0, delta: text });
    if (requeue) {
      clock.mockReturnValue(start + 10);
      queue.push(delta("DRAFT"), requeue === "plain" ? undefined : { trackTextAppends: true });
    }
    if (draft) {
      clock.mockReturnValue(start + 10);
      source.push(delta("DRAFT"));
    }
    if (leading) {
      clock.mockReturnValue(start + 20);
      source.push(buffered ? { ...delta(leading), buffered: true } : delta(leading));
    }
    if (plain) {
      clock.mockReturnValue(start + 20);
      source.push(delta(plain[0]!));
      clock.mockReturnValue(start + 40);
      source.push(delta(plain[1]!));
    } else if (ordinary) {
      clock.mockReturnValue(start + 20);
      source.push(delta("prefix"), { trackTextAppends: true });
      clock.mockReturnValue(start + 40);
      source.push(delta("answer"), { trackTextAppends: true });
    } else if (buffered) {
      clock.mockReturnValue(start + 30);
      source.push(delta("ok"), { trackTextAppends: true });
    } else {
      clock.mockReturnValue(start + 70);
      const release = { ...delta("<this>"), buffered: true as const };
      recordAssistantEventSnapshot(release, undefined, false, undefined, undefined, {
        held: 1,
        length: 6,
      });
      source.push(release);
    }
    if (!releaseOnly && !noMiddleChunk) {
      clock.mockReturnValue(start + 80);
      source.push(delta("ok"), { trackTextAppends: true });
    }
    if (!releaseOnly) {
      clock.mockReturnValue(start + 90);
      source.push(delta("!"), { trackTextAppends: true });
    }
    const event = await wrapped[Symbol.asyncIterator]().next();
    if (event.done || event.value.type !== "text_delta") {
      throw new Error("missing transformed release");
    }
    queue.push(event.value);
    if (tail) {
      clock.mockReturnValue(start + 90);
      queue.push(delta("!"), { trackTextAppends: true });
    }
    clock.mockReturnValue(start + 100);
    finishTextAt100(queue, model, event.value.delta + (tail ? "!" : ""));
    const received = [];
    for await (const value of stream) {
      if (value.type === "text_delta") {
        received.push(value.delta);
      }
    }
    expect(received).toEqual([expected]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual({
      first,
      bound,
      generation: first === undefined ? undefined : 100 - first,
    });
  },
);

it.each([
  "success",
  "redirect failure",
  "first failure",
  "blocked redirect",
  "not sent",
  "opt out",
])("guarded HTTP span uses dispatched host: %s", async (mode) => {
  const host = getAiTransportHost();
  const model = makeCompletionsModel({ baseUrl: "https://router.example.test/v1" });
  const sent: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    sent.push(url.hostname);
    if (mode === "first failure") {
      throw new Error("connection failed");
    }
    if (sent.length === 1) {
      return new Response(null, {
        status: 303,
        headers: { location: "https://inference.example.test:8443/v1/result?synthetic=1" },
      });
    }
    if (mode !== "success") {
      throw new Error("connection failed");
    }
    return new Response(
      "data: " +
        JSON.stringify(makeCompletionsChunk({ content: "visible" }, "stop")) +
        "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  vi.stubGlobal("fetch", fetcher);
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    vi.stubEnv(key, undefined);
  }
  const catalog =
    mode === "blocked redirect" ? model : { ...model, baseUrl: "https://catalog.example.test/v1" };
  configureAiTransportHost({
    ...host,
    buildModelFetch: (_target, timeout, options) =>
      buildGuardedModelFetch(catalog, timeout, options),
  });
  try {
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      createOpenAICompletionsTransportStreamFn(),
      {
        runId: "endpoint",
        provider: model.provider,
        model: model.id,
        api: model.api,
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "endpoint",
        config: {
          diagnostics: {
            enabled: true,
            otel: { enabled: true, captureModelServerAddress: mode !== "opt out" },
          },
        },
      },
    );
    const stream = await invoke(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      {
        apiKey: "synthetic",
        ...(mode === "not sent"
          ? {
              onPayload: () => {
                throw new Error("cancelled before dispatch");
              },
            }
          : {}),
      },
    );
    for await (const _ of stream) {
    }
    const reply = await stream.result();
    expect(reply.stopReason, reply.errorMessage).toBe(mode === "success" ? "stop" : "error");
    expect(sent).toEqual(
      mode === "not sent"
        ? []
        : mode === "first failure" || mode === "blocked redirect"
          ? ["router.example.test"]
          : ["router.example.test", "inference.example.test"],
    );
    await waitForDiagnosticEventsDrained();
    await sdk.provider.forceFlush();
    const spans = sdk.exporter
      .getFinishedSpans()
      .filter((span) => span.name === "openclaw.model.call");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes["server.address"]).toBe(
      mode === "not sent" || mode === "opt out" ? undefined : sent.at(-1),
    );
  } finally {
    configureAiTransportHost(host);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it.each([false, true].flatMap((seed) => [false, true].map((malformed) => ({ seed, malformed }))))(
  "Google tool eligibility follows the runner result: seed=$seed malformed sibling=$malformed",
  async ({ seed, malformed }) => {
    const clock = producerClock();
    const model = makeProviderModelFixture<"google-interactions">({
      api: "google-interactions",
      provider: "google",
      id: "fixture",
      baseUrl: "https://example.test/v1beta",
    });
    const host = getAiTransportHost();
    const args = { q: "ready" };
    const step = (id: string, initial: Record<string, string>, delta?: string) => [
      {
        event_type: "step.start",
        step: { type: "function_call", id, name: "read", arguments: initial },
      },
      ...(delta
        ? [{ event_type: "step.delta", delta: { type: "arguments_delta", arguments: delta } }]
        : []),
      { event_type: "step.stop" },
    ];
    const frames = [
      ...step("first", seed ? args : {}, seed ? undefined : JSON.stringify(args)),
      ...step("second", {}, malformed ? "[]" : "{}"),
      {
        event_type: "interaction.completed",
        interaction: { id: "reply", status: "requires_action" },
      },
    ];
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async () => {
        clock.mockReturnValue(start + 40);
        return new Response(
          frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const previews: ToolCall[] = [];
      const result = await streamAgentResponse(
        { systemPrompt: "", messages: [] },
        { model, convertToLlm: () => [{ role: "user", content: "test", timestamp: 1 }] },
        undefined,
        (event) => {
          if (
            event.type === "message_update" &&
            event.assistantMessageEvent.type === "toolcall_end"
          ) {
            previews.push(event.assistantMessageEvent.toolCall);
          }
        },
        [],
        async () => {
          throw new Error("ordinary calls cannot run before the reply settles");
        },
        (message) => message,
        wrapStreamFnWithDiagnosticModelCallEvents(
          () =>
            streamGoogleInteractions(
              model,
              { messages: [{ role: "user", content: "test", timestamp: 1 }] },
              { apiKey: "synthetic" },
            ),
          callContext(model, "google-eligibility"),
        ),
      );
      expect(previews.map((tool) => tool.arguments)).toEqual(malformed ? [args] : [args, {}]);
      expect(result.message.stopReason).toBe(malformed ? "error" : "toolUse");
      if (malformed) {
        expect(result.message.errorCode).toBe("malformed_tool_call_arguments");
      }
      expect(
        result.message.content.filter((block) => block.type === "toolCall").map((tool) => tool.id),
      ).toEqual(malformed ? [] : ["first", "second"]);
      expect(await exportedTiming()).toEqual({
        first: !malformed && !seed ? 40 : undefined,
        bound: !malformed && seed ? 40 : undefined,
        generation: !malformed && !seed ? 0 : undefined,
      });
    } finally {
      configureAiTransportHost(host);
    }
  },
);

const terminalToolCases = (["anthropic", "anthropic-sdk", "bedrock", "google"] as const).flatMap(
  (provider) =>
    (
      [
        "accepted",
        "length",
        "rejected",
        "interrupted",
        "limit then disconnect",
        "provider error",
        ...(provider === "google"
          ? [
              "invalid sibling",
              "invalid sibling on next step",
              "invalid sibling at terminal",
              "sibling interrupted",
              "valid sibling",
            ]
          : []),
        ...(provider === "bedrock"
          ? [
              "model 400",
              "model 429",
              "model 500",
              "service unavailable",
              "throttled",
              "internal error",
            ]
          : []),
      ] as const
    ).flatMap((outcome) => [true, false].map((text) => ({ provider, outcome, text }))),
);

it.each(terminalToolCases)(
  "terminal tool eligibility: $provider / $outcome / surviving text=$text",
  async ({ provider, outcome, text }) => {
    const clock = producerClock();
    const { signal } = new AbortController();
    const host = getAiTransportHost();
    const args = { q: "ready" };
    const sibling = outcome.includes("sibling");
    const invalidSibling = outcome.startsWith("invalid sibling");
    const serviceError = new Error("provider rejected");
    const bedrockError = outcome.startsWith("model ")
      ? {
          modelStreamErrorException: Object.assign(serviceError, {
            originalStatusCode: Number(outcome.slice(6)),
          }),
        }
      : outcome === "throttled"
        ? { throttlingException: serviceError }
        : outcome === "service unavailable"
          ? { serviceUnavailableException: serviceError }
          : outcome === "internal error"
            ? { internalServerException: serviceError }
            : outcome === "provider error" && provider === "bedrock"
              ? { validationException: serviceError }
              : undefined;
    const providerError = outcome === "provider error" || bedrockError !== undefined;
    const rejected = outcome === "rejected" || providerError || invalidSibling;
    const interrupted = outcome === "interrupted" || outcome === "sibling interrupted";
    const disconnected = outcome === "limit then disconnect";
    const truncated = outcome === "length" || disconnected;
    const preview =
      provider.startsWith("anthropic") && outcome === "rejected"
        ? '{"q":"incomplete'
        : JSON.stringify(args);
    const google = makeProviderModelFixture<"google-interactions">({
      api: "google-interactions",
      provider: "google",
      id: "fixture",
      baseUrl: "https://example.test/v1beta",
    });
    const bedrock = bedrockModel();
    const model =
      provider === "google"
        ? google
        : provider === "bedrock"
          ? bedrock
          : { ...anthropicModel, reasoning: false };
    const encoder = new TextEncoder();
    let input: ReadableStreamDefaultController<Uint8Array>;
    let breakOnNextRead = false;
    const wire = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          input = controller;
        },
        pull(controller) {
          if (breakOnNextRead) {
            controller.error(new Error("disconnected after limit"));
          }
        },
      },
      { highWaterMark: 0 },
    );
    const send = (type: string, fields: Record<string, unknown> = {}) => {
      const frame = provider === "google" ? { event_type: type, ...fields } : { type, ...fields };
      input.enqueue(
        encoder.encode(
          (provider === "google" ? "" : "event: " + type + "\n") +
            "data: " +
            JSON.stringify(frame) +
            "\n\n",
        ),
      );
    };
    const finish = () => {
      clock.mockReturnValue(start + 100);
      if (sibling) {
        send("step.stop");
        send("step.start", {
          step: { type: "function_call", id: "next", name: "read", arguments: {} },
        });
        send("step.delta", {
          delta: { type: "arguments_delta", arguments: outcome === "valid sibling" ? "{}" : "[]" },
        });
        if (interrupted) {
          breakOnNextRead = true;
          return;
        }
        if (outcome === "invalid sibling on next step") {
          send("step.start", { step: { type: "model_output", content: [] } });
        } else if (outcome !== "invalid sibling at terminal") {
          send("step.stop");
        }
        send("interaction.completed", { interaction: { id: "resp", status: "requires_action" } });
        input.close();
        return;
      }
      if (interrupted) {
        input.error(new Error("interrupted"));
        return;
      }
      if (providerError) {
        send("error", { error: { type: "invalid_request_error", message: "provider rejected" } });
        input.close();
        return;
      }
      if (provider === "google") {
        if (!rejected) {
          send("step.stop");
        }
        send("interaction.completed", {
          interaction: {
            id: "resp",
            status: rejected ? "failed" : truncated ? "incomplete" : "requires_action",
          },
        });
      } else {
        if (text) {
          send("content_block_stop", { index: 1 });
        }
        send("message_delta", {
          delta: { stop_reason: truncated ? "max_tokens" : "tool_use" },
          usage: { output_tokens: 2 },
        });
        if (!disconnected) {
          send("message_stop");
        }
      }
      if (disconnected) {
        breakOnNextRead = true;
      } else {
        input.close();
      }
    };
    const times = [20, 30, 60, 70, ...(text ? [80, 90] : []), 100];
    const stopClock =
      provider === "bedrock"
        ? onLlmRequestActivity(signal, () => clock.mockReturnValue(start + (times.shift() ?? 100)))
        : undefined;
    try {
      if (provider === "bedrock") {
        mockStream([
          startEvent,
          {
            contentBlockStart: {
              contentBlockIndex: 0,
              start: { toolUse: { toolUseId: "call", name: "read" } },
            },
          },
          { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: preview } } } },
          { contentBlockStop: { contentBlockIndex: 0 } },
          ...(text
            ? [
                { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "visible" } } },
                { contentBlockStop: { contentBlockIndex: 1 } },
              ]
            : []),
          ...(bedrockError
            ? [bedrockError]
            : interrupted
              ? []
              : [
                  {
                    messageStop: {
                      stopReason: rejected
                        ? "guardrail_intervened"
                        : truncated
                          ? "max_tokens"
                          : "tool_use",
                    },
                  },
                ]),
          ...(disconnected
            ? [{ modelStreamErrorException: new Error("disconnected after limit") }]
            : []),
        ]);
      } else {
        configureAiTransportHost({
          ...host,
          buildModelFetch: () => async () =>
            new Response(wire, { headers: { "content-type": "text/event-stream" } }),
        });
      }
      const context = { messages: [{ role: "user" as const, content: "test", timestamp: 1 }] };
      const source: StreamFn =
        provider === "google"
          ? () => streamGoogleInteractions(google, context, { apiKey: "synthetic" })
          : provider === "bedrock"
            ? (_model, ctx, opts) =>
                streamBedrockForTest(bedrock, ctx, { ...opts, region: "us-east-1" })
            : provider === "anthropic-sdk"
              ? () =>
                  streamAnthropic({ ...anthropicModel, reasoning: false }, context, {
                    apiKey: "synthetic",
                  })
              : createAnthropicMessagesTransportStreamFn();
      const call = wrapStreamFnWithDiagnosticModelCallEvents(
        source,
        callContext(model, "eligibility", "model-call"),
      );
      const stream = await call(model, context, { apiKey: "synthetic", signal });
      const delivered = [];
      const calls = [];
      if (provider.startsWith("anthropic")) {
        send("message_start", { message: { id: "msg", usage: { input_tokens: 1 } } });
      }
      for await (const event of stream) {
        if (event.type === "toolcall_delta") {
          delivered.push(event.delta);
        }
        if (event.type === "text_delta") {
          delivered.push(event.delta);
        }
        if (event.type === "toolcall_end") {
          calls.push(event.toolCall.arguments);
        }
        if (
          provider === "bedrock" ||
          (sibling && "contentIndex" in event && event.contentIndex >= (text ? 2 : 1))
        ) {
          continue;
        }
        if (event.type === "start") {
          clock.mockReturnValue(start + 30);
          if (provider === "google") {
            send("step.start", {
              step: { type: "function_call", id: "call", name: "read", arguments: {} },
            });
          } else {
            send("content_block_start", {
              index: 0,
              content_block: { type: "tool_use", id: "call", name: "read", input: {} },
            });
          }
        } else if (event.type === "toolcall_start") {
          clock.mockReturnValue(start + 60);
          if (provider === "google") {
            send("step.delta", { delta: { type: "arguments_delta", arguments: preview } });
          } else {
            send("content_block_delta", {
              index: 0,
              delta: { type: "input_json_delta", partial_json: preview },
            });
          }
        } else if (event.type === "toolcall_delta") {
          if (provider.startsWith("anthropic")) {
            send("content_block_stop", { index: 0 });
          }
          if (text) {
            clock.mockReturnValue(start + 80);
            if (provider === "google") {
              send("step.delta", { delta: { type: "text", text: "visible" } });
            } else {
              send("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
              send("content_block_delta", {
                index: 1,
                delta: { type: "text_delta", text: "visible" },
              });
            }
          } else {
            finish();
          }
        } else if (event.type === "text_delta") {
          finish();
        }
      }
      const reply = await stream.result();
      if (providerError) {
        expect(reply.errorMessage).toContain("provider rejected");
      }
      if (invalidSibling) {
        expect(reply.errorCode).toBe("malformed_tool_call_arguments");
      }
      expect(delivered).toEqual([
        preview,
        ...(text ? ["visible"] : []),
        ...(sibling ? [outcome === "valid sibling" ? "{}" : "[]"] : []),
      ]);
      expect(reply.stopReason, reply.errorMessage).toBe(
        rejected || interrupted || disconnected ? "error" : truncated ? "length" : "toolUse",
      );
      expect(calls).toEqual(
        sibling
          ? outcome === "valid sibling"
            ? [args, {}]
            : [args]
          : (!rejected && !interrupted && !disconnected) ||
              (provider === "google" && (text || disconnected))
            ? [args]
            : [],
      );
      expect(reply.content.filter((x) => x.type === "text").map((x) => x.text)).toEqual(
        text ? ["visible"] : [],
      );
      const first = interrupted
        ? undefined
        : outcome === "accepted" || outcome === "valid sibling"
          ? 60
          : text
            ? 80
            : undefined;
      expect(await exportedTiming()).toEqual({
        first,
        bound: interrupted ? 60 : undefined,
        generation: first === undefined || rejected || disconnected ? undefined : 100 - first,
      });
    } finally {
      stopClock?.();
      configureAiTransportHost(host);
    }
  },
);

it.each(
  ["snapshot", "provisional", "live first", "buffered first"].flatMap((mode) =>
    [false, true].map((reverse) => ({ mode, reverse })),
  ),
)("same-source timing tie: $mode / reversed=$reverse", async ({ mode, reverse }) => {
  const clock = producerClock();
  const tool: ToolCall = { type: "toolCall", name: "read", id: "same", arguments: { q: "ready" } };
  const isTool = mode.endsWith(" first");
  const reason = isTool ? "toolUse" : "stop";
  const message = makeAssistantMessageFixture({
    stopReason: reason,
    content: isTool ? [tool] : [{ type: "text", text: "answer" }],
  });
  const source = createAssistantMessageEventStream();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    () => ({
      result: () => source.result(),
      async *[Symbol.asyncIterator]() {
        const events: AssistantMessageEvent[] = [];
        for await (const event of source) {
          events.push(event);
        }
        const last = events.pop();
        yield* reverse ? events.toReversed() : events;
        if (last) {
          yield last;
        }
      },
    }),
    callContext(openRouterModel, "tie"),
  )(openRouterModel, { messages: [] });
  clock.mockReturnValue(start + 60);
  if (isTool) {
    const timing = { toolAcceptance: { confirmed: true } };
    const flags = mode === "live first" ? [false, true] : [true, false];
    for (const [i, buffered] of flags.entries()) {
      source.push(
        {
          type: "toolcall_delta",
          contentIndex: 0,
          partial: message,
          delta: i === 0 ? '{"q":"' : 'ready"}',
          ...(buffered ? { buffered: true as const } : {}),
        },
        timing,
      );
    }
  } else {
    source.push(
      { type: "text_delta", contentIndex: 0, delta: "answer" },
      { snapshotAt: start + 60, ...(mode === "provisional" ? { provisional: true as const } : {}) },
    );
  }
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason, message });
  source.end(message);
  const seen = [];
  for await (const event of stream) {
    if (event.type === "toolcall_delta" || event.type === "text_delta") {
      seen.push(event.delta);
    }
  }
  const parts = isTool ? ['{"q":"', 'ready"}'] : ["answer"];
  expect(seen).toEqual(reverse ? parts.toReversed() : parts);
  expect(await stream.result()).toBe(message);
  const exact = mode === "provisional" || mode === "live first";
  expect(await exportedTiming()).toEqual({
    first: exact ? 60 : undefined,
    bound: exact ? undefined : 60,
    generation: exact ? 40 : undefined,
  });
});

it.each(
  ["live", "buffered", "replayed", "promoted"].flatMap((kind) =>
    ["earlier", "tie first", "tie second", "later"].flatMap((order) =>
      [true, false].map((reverse) => ({ kind, order, reverse })),
    ),
  ),
)("output source order: $kind $order reversed=$reverse", async ({ kind, order, reverse }) => {
  const clock = producerClock();
  const tool: ToolCall = {
    type: "toolCall",
    id: "read-id",
    name: "read",
    arguments: { path: "here" },
  };
  const promoted = kind === "promoted";
  const reason = promoted ? "toolUse" : "stop";
  const message = makeAssistantMessageFixture({
    stopReason: reason,
    content: [
      promoted ? tool : { type: "text", text: "answer" },
      { type: "thinking", thinking: "live" },
    ],
  });
  const reasoning: AssistantMessageEvent = {
    type: "thinking_delta",
    contentIndex: 1,
    partial: message,
    delta: "live",
  };
  const other: AssistantMessageEvent = promoted
    ? { type: "toolcall_end", contentIndex: 0, partial: message, toolCall: tool }
    : {
        type: "text_delta",
        contentIndex: 0,
        delta: "answer",
        ...(kind === "buffered" ? { buffered: true as const } : {}),
      };
  const at = order === "earlier" ? 40 : order === "later" ? 80 : 60;
  const before = order === "earlier" || order === "tie first";
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    () => ({
      result: async () => message,
      async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
        const events = before ? [other, reasoning] : [reasoning, other];
        for (const event of events) {
          clock.mockReturnValue(start + (event === reasoning ? 60 : at));
          if (event === other && (promoted || kind === "replayed")) {
            const trigger = { type: "done" };
            recordAssistantEventSnapshot(trigger, undefined);
            copyAssistantEventTimes(trigger, other, true);
          } else {
            recordAssistantEventSnapshot(event, undefined);
          }
        }
        clock.mockReturnValue(start + 100);
        yield* reverse ? events.toReversed() : events;
        yield { type: "done", reason, message };
      },
    }),
    callContext(openRouterModel, "arrival"),
  )(openRouterModel, { messages: [] });
  const seen = [];
  for await (const event of stream) {
    if (event.type !== "done") {
      seen.push(event);
    }
  }
  expect(seen).toEqual(before !== reverse ? [other, reasoning] : [reasoning, other]);
  expect(await stream.result()).toBe(message);
  const first = before ? (kind === "live" ? at : undefined) : 60;
  expect(await exportedTiming()).toEqual({
    first,
    bound: first === undefined ? at : undefined,
    generation: first === undefined ? undefined : 100 - first,
  });
});

it.each(
  ["immediate", "queued"].flatMap((schedule) =>
    [
      "live",
      "buffered",
      "multiple",
      "separator",
      "result only",
      "replay",
      "unmarked",
      "marked copy",
      "promote",
      "replay snapshot",
      "promote tied",
      "replay tied",
      "replay competing",
      "replay ordinal before",
      "replay ordinal after",
      "replay thinking end",
    ].map((mode) => ({ schedule, mode })),
  ),
)("queued tool repair reasoning: $schedule / $mode", async ({ schedule, mode }) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const model = openRouterModel;
  const unmarked = mode === "unmarked";
  const markedCopy = mode === "marked copy";
  const deliveryTime = schedule === "queued" ? 500 : 100;
  const replay = mode.startsWith("replay");
  const promoted = mode.startsWith("promote");
  const tied = mode.endsWith(" tied");
  const ordinal = mode.startsWith("replay ordinal");
  const older = mode === "replay ordinal before";
  const competing = mode === "replay competing";
  const endOnly = mode === "replay thinking end";
  const plain: StreamFn = () => ({
    result: () => source.result(),
    async *[Symbol.asyncIterator]() {
      for await (const event of source) {
        yield markedCopy && event.type === "thinking_delta"
          ? { ...event, buffered: true as const }
          : { ...event };
      }
    },
  });
  const tracked: StreamFn = (_model, _ctx, options) => {
    const observation = providerRequestObservation.get(options);
    if (observation && ordinal) {
      observation.snapshotOrdinal = 1;
      observation.snapshot = { kind: "subsequent", timestamp: start + 60, projected: true };
    }
    if (observation && competing) {
      observation.retainedTextEndAt = start + 40;
    }
    return source;
  };
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnPromoteStandaloneTextToolCalls(
      unmarked || markedCopy ? plain : tracked,
      new Set(["read"]),
    ),
    callContext(model, "repair"),
  )(model, { messages: [] });
  const marker = promoted
    ? "<function=read>\n<parameter=path>\nhere\n</parameter>\n</function>"
    : replay
      ? "analysis"
      : "<function=read><parameter=path>pending";
  const pieces =
    mode === "multiple" || mode === "result only"
      ? ["still ", "thinking"]
      : mode === "separator"
        ? ["\n\n", "thinking"]
        : ["thinking"];
  const message = makeAssistantMessageFixture({
    stopReason: "stop",
    content: [
      { type: "text", text: replay ? "analysis is ordinary prose" : marker },
      { type: "thinking", thinking: pieces.join("") },
    ],
  });
  const seen: string[] = [];
  const drain = async () => {
    for await (const event of stream) {
      if (event.type === "thinking_end") {
        seen.push(event.content);
      }
      if (event.type === "thinking_delta") {
        if (unmarked || markedCopy) {
          expect(Boolean(event.buffered)).toBe(markedCopy);
        }
        seen.push(event.delta);
      }
      if (event.type === "text_delta" && !replay) {
        expect(event.delta).not.toContain(marker);
      }
    }
  };
  const reader = schedule === "immediate" ? drain() : undefined;
  clock.mockReturnValue(start + 20);
  source.push({ type: "text_delta", contentIndex: 0, delta: marker });
  for (const [i, delta] of pieces.entries()) {
    clock.mockReturnValue(start + 60 + i * 10);
    if (endOnly) {
      source.push({ type: "thinking_end", contentIndex: 1, partial: message, content: delta });
    } else {
      const reasoning = {
        type: "thinking_delta" as const,
        contentIndex: 1,
        partial: message,
        delta,
        ...(mode === "buffered" ? { buffered: true as const } : {}),
      };
      if (ordinal) {
        recordAssistantEventSnapshot(reasoning, undefined, false, undefined, older ? 1 : 0);
      }
      source.push(reasoning);
    }
  }
  clock.mockReturnValue(start + (tied ? 60 : 100));
  if (replay) {
    source.push(
      { type: "text_delta", contentIndex: 0, delta: " is ordinary prose" },
      ordinal || competing
        ? { snapshotAt: start + (ordinal ? 60 : 50) }
        : mode === "replay snapshot"
          ? { snapshotAt: start + 90 }
          : undefined,
    );
  }
  if (mode !== "result only") {
    source.push({ type: "done", reason: "stop", message });
  }
  source.end(message);
  if (!reader) {
    clock.mockReturnValue(start + 500);
  }
  await (reader ?? drain());
  expect(seen.join("")).toBe(pieces.join(""));
  expect((await stream.result()).content).toEqual([
    ...(replay
      ? [{ type: "text", text: "analysis is ordinary prose" }]
      : promoted
        ? [expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "here" } })]
        : []),
    { type: "thinking", thinking: pieces.join("") },
  ]);
  if (unmarked || markedCopy) {
    expect(await exportedTiming()).toEqual({
      first: unmarked ? deliveryTime : undefined,
      bound: markedCopy ? deliveryTime : undefined,
      generation: unmarked ? 0 : undefined,
    });
    return;
  }
  const first =
    competing || older || endOnly || mode === "buffered"
      ? undefined
      : mode === "separator"
        ? 70
        : 60;
  expect(await exportedTiming()).toEqual({
    first,
    bound: competing ? 40 : older || endOnly || mode === "buffered" ? 60 : undefined,
    generation: first === undefined ? undefined : (tied ? 60 : 100) - first,
  });
});

it.each([" ", "  ", "\t"].flatMap((space) => [true, false].map((before) => ({ space, before }))))(
  "queued argument whitespace: $space with prefix=$before",
  async ({ space, before }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = openRouterModel;
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnPromoteStandaloneTextToolCalls(() => source, new Set(["read"])),
      callContext(model, "whitespace"),
    )(model, { messages: [] });
    const marker = "<function=read><parameter=path>pending";
    const inside = before && space !== "\t";
    const prefix = inside ? '{"path":"' : before ? '{"path":' : "";
    const tail = inside ? ["a", 'b"}'] : before ? ['"a', 'b"}'] : ['{"path":"a', 'b"}'];
    const tool: ToolCall = {
      type: "toolCall",
      id: "read-id",
      name: "read",
      arguments: { path: (inside ? space : "") + "ab" },
    };
    const message = makeAssistantMessageFixture({
      stopReason: "toolUse",
      content: [tool, { type: "text", text: marker }],
    });
    const push = (ms: number, delta: string) => {
      clock.mockReturnValue(start + ms);
      source.push({ type: "toolcall_delta", contentIndex: 0, partial: message, delta });
    };
    if (prefix) {
      push(20, prefix);
    }
    clock.mockReturnValue(start + 30);
    source.push({ type: "text_delta", contentIndex: 1, delta: marker });
    push(40, space);
    push(60, tail[0] ?? "");
    push(70, tail[1] ?? "");
    clock.mockReturnValue(start + 100);
    source.push({ type: "done", reason: "toolUse", message });
    source.end(message);
    const seen = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        seen.push(event.delta);
      }
    }
    expect(seen).toEqual([...(prefix ? [prefix] : []), space + tail.join("")]);
    expect((await stream.result()).content).toEqual([tool]);
    const first = before ? 20 : 60;
    expect(await exportedTiming()).toEqual({ first, generation: 100 - first, bound: undefined });
  },
);

it.each([
  "single",
  "whitespace",
  "identity",
  "decision",
  "shared 257",
  "unobserved 257",
  "implicit 257",
  "accepted whitespace",
  "prebuffered",
  "prebuffered mutable",
  "prebuffered external",
  "prebuffered unbound",
  "prebuffered singleton",
  "prebuffered merged",
  "prebuffered implicit",
  "trim each",
])("queued tool repair arguments: %s", async (mode) => {
  const whitespace = mode === "whitespace";
  const prebuffered = mode.startsWith("prebuffered");
  const external = mode === "prebuffered external";
  const unbound = mode === "prebuffered unbound";
  const mutable = mode === "prebuffered mutable" || external || unbound;
  const projected = prebuffered && !mutable && mode !== "prebuffered";
  const trim = mode === "trim each";
  const blank = mode === "accepted whitespace";
  const split =
    mode === "identity" || mode === "decision" || (prebuffered && !projected) || trim || blank;
  const many = mode.endsWith("257");
  const disabled = mode === "unobserved 257";
  if (disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const gate = Promise.withResolvers<void>();
  const emitExternal = external ? nextTurn() : undefined;
  const repair = wrapStreamFnPromoteStandaloneTextToolCalls(
    async (_model, _context, options) => {
      const observation = providerRequestObservation.get(options);
      if (prebuffered) {
        if (!unbound) {
          setStreamTimingInterest(source, true);
        }
        await gate.promise;
      }
      if (observation && (split || projected)) {
        observation.admittedToolAt = () => tool;
      }
      return source;
    },
    new Set(["read"]),
  );
  const pending = wrapStreamFnWithDiagnosticModelCallEvents(
    trim ? wrapStreamFnTrimToolCallNames(repair, new Set(["read"])) : repair,
    callContext(openRouterModel, "queued-tool"),
  )(openRouterModel, { messages: [] });
  if (!prebuffered) {
    await pending;
  }
  if (emitExternal) {
    await emitExternal;
  }
  const marker = "<function=read><parameter=path>pending";
  const tool: ToolCall = {
    type: "toolCall",
    id: trim ? " actual " : "actual",
    name: "read",
    arguments: { path: many ? "a".repeat(246) : "here" },
  };
  const message = makeAssistantMessageFixture({
    stopReason: "toolUse",
    content: [{ type: "text", text: marker }, tool],
  });
  clock.mockReturnValue(start + 20);
  source.push({ type: "text_delta", contentIndex: 0, delta: marker });
  clock.mockReturnValue(start + 40);
  const before = { ...tool, id: "before" };
  const original = makeAssistantMessageFixture({
    content: [{ type: "text", text: marker }, before],
  });
  if (mutable) {
    source.push(
      { type: "toolcall_delta", contentIndex: 1, partial: original, delta: '{"path":' },
      { toolAcceptance: { confirmed: true } },
    );
    original.content[1] = tool;
  } else if (split) {
    source.push(
      {
        type: "toolcall_delta",
        contentIndex: 1,
        partial: makeAssistantMessageFixture({
          content: [
            { type: "text", text: marker },
            { ...tool, id: mode === "identity" ? "before" : tool.id },
          ],
        }),
        delta: '{"path":',
      },
      { toolAcceptance: { confirmed: mode === "identity" } },
    );
  }
  if (whitespace) {
    source.push({
      type: "toolcall_delta",
      contentIndex: 1,
      partial: message,
      delta: "  ",
      buffered: true,
    });
  }
  const acceptedTiming = { toolAcceptance: { confirmed: true } };
  if (trim || blank) {
    clock.mockReturnValue(start + 50);
    source.push(
      {
        type: "toolcall_delta",
        contentIndex: 1,
        partial: trim
          ? makeAssistantMessageFixture({
              content: [
                { type: "text", text: marker },
                { ...tool, id: "before" },
              ],
            })
          : message,
        delta: trim ? '"he' : "  ",
      },
      acceptedTiming,
    );
  }
  clock.mockReturnValue(start + 60);
  const raw = JSON.stringify(tool.arguments);
  const fragments =
    mode === "prebuffered merged"
      ? ['{"path":', '"here"}']
      : many
        ? Array.from(raw)
        : [trim ? 're"}' : split ? '"here"}' : raw];
  if (many) {
    expect(fragments).toHaveLength(257);
  }
  const timing =
    split || (many && mode !== "implicit 257") || (projected && mode !== "prebuffered implicit")
      ? acceptedTiming
      : undefined;
  for (const delta of fragments) {
    source.push(
      { type: "toolcall_delta", contentIndex: 1, partial: projected ? original : message, delta },
      timing,
    );
  }
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason: "toolUse", message });
  source.end(message);
  gate.resolve();
  const stream = await pending;
  const deltas = [];
  for await (const event of stream) {
    if (event.type === "toolcall_delta") {
      deltas.push(event.delta);
    }
  }
  expect(deltas).toEqual([blank ? '{"path":  "here"}' : (whitespace ? "  " : "") + raw]);
  if (trim) {
    expect(tool.id).toBe("actual");
  }
  expect((await stream.result()).content).toEqual([tool]);
  expect(await exportedTiming(disabled)).toEqual(
    disabled
      ? undefined
      : projected || unbound
        ? { first: undefined, bound: 100, generation: undefined }
        : { first: 60, bound: undefined, generation: 40 },
  );
});

it.each(["replaced", "renamed", "intermediate"])("runner identity transition: %s", async (mode) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const tool: ToolCall = {
    type: "toolCall",
    name: "read",
    id: "reused",
    arguments: { q: "ready" },
    async: true,
  };
  const prior = makeAssistantMessageFixture({ stopReason: "toolUse", content: [{ ...tool }] });
  const message = makeAssistantMessageFixture({
    stopReason: "length",
    content: [tool, { type: "text", text: "live" }],
  });
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTrimToolCallNames(
      (_m, _c, options) => {
        const observation = providerRequestObservation.get(options);
        if (observation) {
          observation.admittedToolAt = () => tool;
          observation.allowsToolTiming = () => true;
        }
        return source;
      },
      new Set(["read"]),
    ),
    callContext(openRouterModel, "transition"),
  )(openRouterModel, { messages: [prior] });
  const reader = stream[Symbol.asyncIterator]();
  const intermediate = mode === "intermediate";
  if (intermediate) {
    tool.id = "new";
    tool.name = " read ";
    message.content.unshift({ type: "text", text: "" });
  }
  source.push({ type: "start", partial: message });
  if (intermediate) {
    await reader.next();
    expect(tool.name).toBe("read");
    expect(tool.id).toBe("new");
  }
  if (mode === "renamed") {
    await reader.next();
    expect(tool.id).not.toBe("reused");
    tool.name = " read ";
  }
  clock.mockReturnValue(start + 60);
  source.push(
    {
      type: "toolcall_delta",
      contentIndex: intermediate ? 1 : 0,
      partial: message,
      delta: JSON.stringify(tool.arguments),
    },
    { toolAcceptance: { confirmed: true } },
  );
  if (intermediate) {
    message.content[0] = { ...tool, arguments: { q: "other" } };
  }
  if (mode === "replaced") {
    await reader.next();
    expect(tool.id).not.toBe("reused");
    tool.id = "replacement";
  }
  expect((await reader.next()).value).toMatchObject({ type: "toolcall_delta" });
  clock.mockReturnValue(start + 80);
  source.push({ type: "text_delta", contentIndex: intermediate ? 2 : 1, delta: "live" });
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason: "length", message });
  source.end(message);
  while (!(await reader.next()).done) {}
  expect((await stream.result()).content[intermediate ? 1 : 0]).toMatchObject({
    name: "read",
    id: mode === "replaced" ? "replacement" : expect.stringMatching(/^call_/u),
  });
  const first = mode === "replaced" ? 80 : 60;
  expect(await exportedTiming()).toEqual({ first, bound: undefined, generation: 100 - first });
});

it.each(
  [false, true].flatMap((asyncTool) =>
    [false, true].flatMap((seeded) =>
      [
        "none",
        "before",
        "after",
        "alias",
        "alias collision",
        "reused",
        "reused only",
        "snapshot",
        "error",
        "error text",
        "error snapshot",
        "mixed",
        "error mixed",
        ...(asyncTool
          ? ["error undelivered", "error delivery failed", "error duplicate", "duplicate"]
          : []),
      ]
        .map((order) => ({ asyncTool, seeded, order, ending: "limit" }))
        .concat(
          [
            "failed",
            "provider frame",
            "nested error",
            "connection loss",
            "filtered",
            "deadline",
            "eof",
            "malformed sibling",
            "missing identity",
          ].flatMap((ending) =>
            ["none", "after", "mixed"].map((order) => ({ asyncTool, seeded, order, ending })),
          ),
        ),
    ),
  ),
)(
  "Responses tool settlement / $ending / async=$asyncTool / seed=$seeded / text=$order",
  async ({ asyncTool, seeded, order, ending }) => {
    const mixed = order.endsWith("mixed");
    const undelivered = order === "error undelivered";
    const failedDelivery = order === "error delivery failed";
    const duplicate = order.endsWith("duplicate");
    const alias = order.startsWith("alias");
    const reused = order.startsWith("reused");
    const text =
      order === "reused" ||
      alias ||
      ["before", "after", "snapshot", "error text", "error snapshot"].includes(order);
    const incomplete = order.startsWith("error");
    const failed = incomplete || ending !== "limit";
    const eof = ending === "eof" || ending === "connection loss";
    const textSeed = order.endsWith("snapshot");
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const model = makeProviderModelFixture({
      api: "openai-responses",
      provider: "synthetic",
      id: "fixture",
      baseUrl: "https://example.test/v1",
    });
    const tool = {
      type: "function_call",
      id: "t",
      call_id: "call",
      name: "read",
      arguments: '{"q":"ready"}',
      async: asyncTool,
      status: "completed",
    };
    const sibling = { ...tool, id: "sibling", call_id: "sibling", async: !asyncTool };
    const answer = {
      type: "message",
      id: "m",
      role: "assistant",
      content: [{ type: "output_text", text: "visible", annotations: [] }],
    };
    const prior: ToolCall = {
      type: "toolCall",
      id: "call|t",
      name: "read",
      arguments: { q: "first" },
      async: true,
    };
    async function* wire() {
      if (duplicate) {
        message.content.push(prior);
      }
      now = start + 30;
      yield {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...tool, arguments: seeded ? tool.arguments : "", status: "in_progress" },
      };
      if (!seeded) {
        now = start + 60;
        yield {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "t",
          delta: tool.arguments,
        };
      }
      if (duplicate) {
        now = start + 65;
        source.push({ type: "toolcall_end", contentIndex: 0, partial: message, toolCall: prior });
      }
      if (order !== "before") {
        now = start + 70;
        yield { type: "response.output_item.done", output_index: 0, item: tool };
      }
      if (text) {
        now = start + 80;
        yield {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            ...answer,
            content: textSeed ? [{ type: "output_text", text: "vis", annotations: [] }] : [],
          },
        };
        if (textSeed) {
          now = start + 85;
        }
        yield {
          type: "response.output_text.delta",
          output_index: 1,
          item_id: "m",
          content_index: 0,
          delta: textSeed ? "ible" : "visible",
        };
        yield { type: "response.output_item.done", output_index: 1, item: answer };
      }
      if (order === "before") {
        now = start + 90;
        yield { type: "response.output_item.done", output_index: 0, item: tool };
      }
      if (mixed) {
        now = start + 75;
        yield {
          type: "response.output_item.added",
          output_index: 1,
          item: { ...sibling, status: "in_progress" },
        };
        now = start + 90;
        yield { type: "response.output_item.done", output_index: 1, item: sibling };
      }
      if (incomplete) {
        now = start + 95;
        const output_index = text || mixed ? 2 : 1;
        yield {
          type: "response.output_item.added",
          output_index,
          item: {
            ...tool,
            id: "cut",
            call_id: "cut",
            arguments: "",
            async: false,
            status: "in_progress",
          },
        };
        yield {
          type: "response.function_call_arguments.delta",
          output_index,
          item_id: "cut",
          delta: '{"q":',
        };
      }
      now = start + 100;
      if (ending === "provider frame" || ending === "nested error") {
        const error = { code: "server_error", message: "explicit rejection" };
        yield ending === "provider frame" ? { type: "error", ...error } : { type: "error", error };
        return;
      }
      if (ending === "connection loss") {
        throw new Error("socket disconnected");
      }
      if (eof) {
        return;
      }
      if (ending === "failed") {
        yield {
          type: "response.failed",
          response: {
            id: "response",
            status: "failed",
            error: { code: "server_error", message: "rejected response" },
          },
        };
        return;
      }
      if (ending === "missing identity") {
        yield {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            name: "read",
            arguments: tool.arguments,
            status: "completed",
          },
        };
        return;
      }
      if (ending === "malformed sibling") {
        yield {
          type: "response.output_item.done",
          output_index: text || mixed ? 2 : 1,
          item: { ...tool, id: "invalid", call_id: "invalid", arguments: '{"q":' },
        };
        return;
      }
      yield {
        type: "response.incomplete",
        response: {
          id: "response",
          status: "incomplete",
          incomplete_details: {
            reason:
              ending === "filtered"
                ? "content_filter"
                : ending === "deadline"
                  ? "reasoning_deadline_exceeded"
                  : "max_output_tokens",
          },
          output: text ? [tool, answer] : mixed ? [tool, sibling] : [tool],
        },
      };
    }
    const source = createAssistantMessageEventStream();
    const message = makeAssistantMessageFixture({
      content: [],
      stopReason: "stop",
      errorMessage: undefined,
    });
    const base: StreamFn = async (_model, _ctx, options) => {
      if (alias) {
        const payload = {
          tools: [
            { type: "function", name: "web_search" },
            ...(order === "alias collision"
              ? [{ type: "function", name: "openclaw_web_search" }]
              : []),
          ],
        };
        await options?.onPayload?.(payload, _model);
        tool.name = payload.tools[0]!.name;
        expect(tool.name).toBe(
          order === "alias collision" ? "openclaw_web_search_2" : "openclaw_web_search",
        );
      }

      if (!undelivered) {
        source.push({ type: "start", partial: message });
      }
      try {
        const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
          requestObservation: providerRequestObservation.get(options),
          asyncToolExecution: true,
        });
        finalizeTransportStream({ stream: source, output: message, terminalAt });
      } catch (error) {
        failTransportStream({ stream: source, output: message, error });
      }
      return source;
    };
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      reused
        ? wrapStreamFnTrimToolCallNames(base, new Set(["read"]))
        : alias
          ? createOpenCodeResponsesStreamWrapper({
              provider: "opencode",
              modelId: model.id,
              streamFn: base,
            })
          : base,
      callContext(model, "limit", "model-call"),
    );
    const delivered: ToolCall[] = [];
    const committed: AssistantHistoryMessage[] = [];
    const admitted: string[] = [];
    const run = streamAgentResponse(
      { systemPrompt: "", messages: [] },
      {
        model,
        convertToLlm: () =>
          reused ? [makeAssistantMessageFixture({ stopReason: "toolUse", content: [prior] })] : [],
      },
      undefined,
      (event) => {
        if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "toolcall_end"
        ) {
          delivered.push(event.assistantMessageEvent.toolCall);
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
          if (failedDelivery) {
            throw new Error("delivery failed");
          }
          committed.push(event.message);
        }
      },
      [],
      async (fragment, calls) => {
        expect(committed).toContain(fragment);
        if (alias) {
          expect(calls.map((call) => call.name)).toEqual(["web_search"]);
        }
        admitted.push(...calls.map((call) => call.id));
        return { messages: [], terminalToolCallIds: [], steeringMessages: [], terminate: false };
      },
      (fragment) => fragment,
      invoke,
    );
    if (failedDelivery) {
      await expect(run).rejects.toThrow("delivery failed");
    } else {
      await run;
    }
    const result = await source.result();
    expect(result.stopReason).toBe(failed ? "error" : "length");
    if (ending === "connection loss") {
      expect(result.errorMessage).toContain("socket disconnected");
    } else if (ending === "provider frame" || ending === "nested error") {
      expect(result.errorMessage).toContain("explicit rejection");
    } else if (eof) {
      expect(result.errorMessage).toContain("before a terminal response event");
    } else if (ending === "failed") {
      expect(result.errorMessage).toContain("rejected response");
    } else if (ending === "missing identity") {
      expect(result.errorMessage).toContain("without an output identity");
    } else if (ending === "malformed sibling") {
      expect(result.errorCode).toBe("malformed_tool_call_arguments");
    }
    if (incomplete) {
      expect(result.errorCode).toBe("incomplete_tool_call");
    }
    const expectedId = reused ? delivered[0]?.id : "call|t";
    if (reused) {
      expect(expectedId).toMatch(/^call_[a-f0-9]{24}$/u);
      expect(delivered[0]?.name).toBe("read");
      expect(prior.id).toBe("call|t");
    }
    expect(admitted).toEqual(asyncTool && !undelivered && !failedDelivery ? [expectedId] : []);
    if (duplicate) {
      expect(delivered.map((call) => [call.id, call.arguments])).toEqual([
        ["call|t", { q: "first" }],
        ["call|t", { q: "ready" }],
      ]);
      expect(committed[0]?.content).toEqual([prior]);
      expect(await exportedTiming()).toEqual({
        first: undefined,
        bound: 65,
        generation: undefined,
      });
      return;
    }
    if (undelivered || failedDelivery) {
      expect(delivered).toHaveLength(failedDelivery ? 1 : 0);
      expect(result.content).toMatchObject([
        { type: "toolCall", id: "call|t" },
        { type: "toolCall", id: "cut|cut" },
      ]);
      expect(await exportedTiming()).toEqual({
        first: undefined,
        bound: undefined,
        generation: undefined,
      });
      return;
    }
    expect(
      committed.flatMap((fragment) =>
        fragment.content.filter((block) => block.type === "toolCall").map((block) => block.id),
      ),
    ).toEqual(asyncTool ? [expectedId] : mixed && !failed ? ["sibling|sibling"] : []);
    expect(delivered).toMatchObject([
      { type: "toolCall", arguments: { q: "ready" } },
      ...(mixed ? [{ type: "toolCall", id: "sibling|sibling", arguments: { q: "ready" } }] : []),
    ]);
    expect(delivered[0]?.async === true).toBe(asyncTool);
    if (alias) {
      expect(delivered[0]?.name).toBe("web_search");
    }
    expect(result.content).toMatchObject([
      ...(alias ? delivered.map((call) => ({ ...call, name: tool.name })) : delivered),
      ...(text ? [{ type: "text", text: "visible" }] : []),
      ...(incomplete ? [{ type: "toolCall", id: "cut|cut" }] : []),
    ]);
    if (eof) {
      expect(await exportedTiming()).toEqual({
        first: undefined,
        generation: undefined,
        bound: seeded ? 30 : 60,
      });
      return;
    }
    if (mixed && !asyncTool) {
      expect(await exportedTiming()).toEqual({
        first: undefined,
        generation: undefined,
        bound: failed ? undefined : 75,
      });
      return;
    }
    const first = asyncTool
      ? seeded || failed
        ? undefined
        : 60
      : text && !textSeed
        ? 80
        : undefined;
    expect(await exportedTiming()).toEqual({
      first,
      generation: first === undefined || failed ? undefined : 100 - first,
      bound: asyncTool ? (seeded ? 30 : failed ? 60 : undefined) : textSeed ? 80 : undefined,
    });
  },
);

it.each(
  ["item", "response"].flatMap((boundary) =>
    [false, true].flatMap((later) => ["", "!"].map((suffix) => ({ boundary, later, suffix }))),
  ),
)(
  "Responses retains only the original seed range on a repeated append: $boundary later=$later suffix=$suffix",
  async ({ boundary, later, suffix }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeProviderModelFixture({
      provider: "synthetic",
      baseUrl: "https://example.test/v1",
      id: "test",
      api: "openai-responses",
    });
    let options: Parameters<StreamFn>[2];
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: (_model, _context, opts) => {
          options = opts;
          return source;
        },
        output: [
          { from: /x/g, to: "" },
          { from: "A", to: "" },
        ],
      }),
      callContext(model, "duplicate"),
    )(model, { messages: [] });
    const item = (text: string) => ({
      id: "m",
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield { type: "response.output_item.added", item: item(later ? "x" : "A"), output_index: 0 };
      if (later) {
        clock.mockReturnValue(start + 30);
        yield {
          type: "response.output_text.delta",
          item_id: "m",
          content_index: 0,
          output_index: 0,
          delta: "x",
        };
        clock.mockReturnValue(start + 50);
        yield {
          type: "response.content_part.added",
          item_id: "m",
          content_index: 1,
          output_index: 0,
          part: item("A").content[0],
        };
      }
      clock.mockReturnValue(start + 80);
      yield {
        type: "response.output_text.delta",
        item_id: "m",
        content_index: later ? 1 : 0,
        output_index: 0,
        delta: "A",
      };
      const completed = item("AA" + suffix);
      if (later) {
        completed.content.unshift(...item("xx").content);
      }
      clock.mockReturnValue(start + 100);
      if (boundary === "item") {
        yield { type: "response.output_item.done", output_index: 0, item: completed };
      }
      yield {
        type: "response.completed",
        response: { id: "resp", status: "completed", output: [completed] },
      };
    }
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
      requestObservation: providerRequestObservation.get(options),
      projectSnapshotText: providerSnapshotText.get(options),
    });
    source.push({ type: "done", reason: "stop", message }, terminalAt);
    source.end(message);
    const delivered = [];
    for await (const ev of stream) {
      if (ev.type === "text_delta") {
        delivered.push(ev.delta);
      }
    }
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "A" + suffix }]);
    expect(delivered.join("")).toBe(boundary === "item" || later ? "" : "A" + suffix);
    expect(await exportedTiming()).toEqual({ first: undefined, bound: 100, generation: undefined });
  },
);

const displacedSnapshots: Array<{
  name: string;
  seed: string;
  delta: string;
  raw: string | string[];
  from: string | RegExp;
  visible: string;
  bound: number | undefined;
  prefix?: string;
  later?: string;
  trailing?: string;
  revised?: string;
  reversed?: boolean;
  competing?: boolean;
  initialContent?: "omitted" | "null";
  initializeAgain?: boolean;
  confirmedReasoning?: boolean;
  interleaved?: string;
  refusal?: boolean;
  terminalRefusal?: string;
  delivered?: string;
  revisionIndex?: number;
  revision?: "output_text" | "content_part";
}> = [
  ...["", "."].flatMap((ending) =>
    [true, false].map((remove) => ({
      name: "shifted sibling, extra=" + String(ending.length) + " remove=" + String(remove),
      seed: "draft",
      delta: "",
      later: ":internal",
      raw: ["draft answer\n", "draft:internal" + ending],
      from: remove ? "draft:internal" : "draft answer\n",
      visible: (remove ? "draft answer\n" : "draft:internal") + ending,
      bound: remove ? 100 : 20,
    })),
  ),
  {
    name: "trimmed accumulation then added suffix",
    seed: "[tag]answer",
    delta: "!",
    raw: "answer!.",
    from: "[tag]",
    visible: "answer!.",
    bound: 20,
  },
  {
    name: "trimmed accumulation plus added prefix and suffix",
    seed: "[tag]answer",
    delta: "!",
    raw: "(answer!)",
    from: "[tag]",
    visible: "(answer!)",
    bound: 20,
  },
  {
    name: "same-index retained prefix after sibling and suffix edits",
    prefix: "[draft]",
    seed: "answer",
    delta: ":internal",
    raw: ["[final]", "answer:int."],
    from: "[final]",
    visible: "answer:int.",
    bound: 20,
  },
  {
    name: "earlier fragment dropped before suffix added",
    seed: "[tag]answer",
    delta: "/answer",
    raw: "/answer!",
    from: "[tag]",
    visible: "/answer!",
    bound: undefined,
  },
  {
    name: "relocation plus terminal suffix",
    seed: "draft",
    delta: ":internal",
    raw: ["draft answer\n", "draft:internal!"],
    from: "draft:internal",
    visible: "draft answer\n!",
    bound: undefined,
  },
  {
    name: "relocation retained plus terminal suffix",
    seed: "draft",
    delta: ":internal",
    raw: ["draft answer\n", "draft:internal!"],
    from: "draft answer\n",
    visible: "draft:internal!",
    bound: 20,
  },
  {
    name: "unextended compacted with later revision",
    prefix: "hide:",
    seed: "A",
    delta: "",
    later: "A+",
    raw: ["hide:A", "A+."],
    from: "hide:A",
    visible: "A+.",
    bound: 80,
  },
  {
    name: "discard trimmed seed and retain duplicate",
    seed: "[tag]answer",
    delta: "/answer",
    raw: "/answer",
    from: "[tag]",
    visible: "/answer",
    bound: undefined,
  },
  {
    name: "retain trimmed seed with later duplicate",
    seed: "[tag]answer",
    delta: "/answer",
    raw: "answer/answer",
    from: "[tag]",
    visible: "answer/answer",
    bound: 20,
  },
  {
    name: "revised sibling with stable truncated prefix",
    prefix: "[draft]",
    seed: "answer",
    delta: ":internal",
    raw: ["[final]", "answer:int"],
    from: "[final]",
    visible: "answer:int",
    bound: 20,
  },
  {
    name: "short shared prefix and revised neighbor",
    seed: "draft",
    delta: ":internal",
    later: ".",
    raw: ["d: draft:internal", "!"],
    from: "d: ",
    visible: "draft:internal!",
    bound: 20,
  },
  {
    name: "full repeated prefix and revised neighbor",
    seed: "draft",
    delta: ":internal",
    later: ".",
    raw: ["draft answer\n", "draft:internal!"],
    from: "draft:internal",
    visible: "draft answer\n!",
    bound: undefined,
  },
  {
    name: "discard unextended duplicate",
    seed: "AB",
    delta: "",
    later: "/AB",
    raw: "/AB",
    from: "/",
    visible: "AB",
    bound: 80,
  },
  {
    name: "discard unextended with shared sibling",
    seed: "AB",
    delta: "",
    later: "/AB",
    raw: "/AB!",
    from: "/",
    visible: "AB!",
    bound: 80,
  },
  ...["draft footer", "footer"].flatMap((later) =>
    [true, false].map((remove) => ({
      name: "relocated before " + later + " remove=" + String(remove),
      seed: "draft",
      delta: ":internal",
      later,
      raw: ["draft public\n", "draft:internal!", later],
      from: remove ? "draft:internal" : "draft public\n",
      visible: (remove ? "draft public\n!" : "draft:internal!") + later,
      bound: remove ? undefined : 20,
    })),
  ),
  ...["assistant: ", "reply: "].flatMap((label) =>
    [true, false].map((retain) => ({
      name: "revised prefix " + label + "retain=" + String(retain),
      seed: "answer",
      delta: ".",
      later: retain ? "" : "answer!",
      raw: label + "answer!",
      from: label,
      visible: "answer!",
      bound: retain ? 20 : undefined,
    })),
  ),
  ...["draft:internal", "draft:int"].flatMap((retained) =>
    [true, false].flatMap((remove) =>
      [true, false].map((split) => ({
        name:
          "stronger source " + retained + " split=" + String(split) + " remove=" + String(remove),
        prefix: split ? "old\n" : "",
        seed: "draft",
        delta: ":internal",
        later: split ? "" : "draft footer",
        raw: split
          ? ["new\n", "draft public\n", retained]
          : ["draft public\n" + retained, "final footer"],
        from: remove ? retained : "draft public\n",
        visible:
          (split ? "new\n" : "") +
          (remove ? "draft public\n" : retained) +
          (split ? "" : "final footer"),
        bound: remove ? undefined : 20,
      })),
    ),
  ),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    [true, false].map((remove) => ({
      name: revision + " done extends original remove=" + String(remove),
      seed: "draft",
      delta: "",
      revision,
      raw: ["draft public\n", "draft:internal"],
      from: remove ? "draft:internal" : "draft public\n",
      visible: remove ? "draft public\n" : "draft:internal",
      bound: remove ? 100 : 20,
    })),
  ),
  ...[true, false].flatMap((remove) => [
    {
      name: "whole copy outside sibling remove=" + String(remove),
      seed: "draft",
      delta: "",
      later: " body",
      raw: ["draft:internal", " body", " | draft body"],
      from: remove ? "draft:internal" : " | draft body",
      visible: remove ? " body | draft body" : "draft:internal body",
      bound: remove ? 80 : 20,
    },
    {
      name: "equal middle siblings remove=" + String(remove),
      prefix: "old",
      seed: "OK",
      delta: "",
      later: "OK",
      trailing: "tail",
      raw: ["new", "OK", "OK", "end"],
      from: remove ? "newOK" : "OKend",
      visible: remove ? "OKend" : "newOK",
      bound: remove ? 80 : 20,
    },
    {
      name: "whole sibling beats shared prefix remove=" + String(remove),
      seed: "draft",
      delta: "",
      later: "draft answer",
      raw: [remove ? "draft answer!" : "draftdraft answer!"],
      from: "!",
      visible: remove ? "draft answer" : "draftdraft answer",
      bound: remove ? 80 : 20,
    },
  ]),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    [true, false].map((remove) => ({
      name: revision + " prepend remove=" + String(remove),
      seed: "draft",
      delta: "",
      revision,
      revised: "private draft",
      raw: ["private draft", "draft"],
      from: remove ? "private draft" : /draft$/u,
      visible: remove ? "draft" : "private draft",
      bound: remove ? 100 : 20,
    })),
  ),
  ...[true, false].flatMap((remove) => [
    {
      name: "zero-offset copy remove=" + String(remove),
      prefix: "x",
      seed: "OK",
      delta: "",
      raw: ["xOK copy ", "OK"],
      from: remove ? /^x|OK$/gu : /^xOK/gu,
      visible: remove ? "OK copy " : " copy OK",
      bound: remove ? 100 : 20,
    },
    {
      name: "adjacent context and punctuation edit remove=" + String(remove),
      seed: "draft",
      delta: "",
      later: ":internal",
      trailing: ".",
      raw: ["draft answer\n", "draft:internal", "!"],
      from: remove ? "draft:internal" : "draft answer\n",
      visible: remove ? "draft answer\n!" : "draft:internal!",
      bound: remove ? 100 : 20,
    },
  ]),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    ["draft:int", "final"].flatMap((revised) =>
      [true, false].map((remove) => ({
        name: revision + " supersedes seed with " + revised + " remove=" + String(remove),
        seed: "draft:internal",
        delta: "",
        revision,
        revised,
        raw: [revised, "draft:internal"],
        from: remove ? revised : /draft:internal$/u,
        visible: remove ? "draft:internal" : revised,
        bound: remove ? 100 : 60,
      })),
    ),
  ),
  ...[true, false].map((remove) => ({
    name: "copy after retained growing siblings remove=" + String(remove),
    seed: "draft",
    delta: "",
    later: " footer",
    raw: ["draft!", " footer.", "draft footer"],
    from: remove ? "draft!" : /draft footer$/u,
    visible: remove ? " footer.draft footer" : "draft! footer.",
    bound: remove ? 80 : 20,
  })),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    [true, false].flatMap((remove) => [
      {
        name: revision + " relocates accumulation remove=" + String(remove),
        seed: "draft",
        delta: ":internal",
        revision,
        revised: "draft public\ndraft:internal",
        raw: "draft public\ndraft:internal",
        from: remove ? "draft:internal" : "draft public\n",
        visible: remove ? "draft public\n" : "draft:internal",
        bound: remove ? undefined : 20,
      },
      {
        name: revision + " superseded before compaction remove=" + String(remove),
        seed: "draft",
        delta: "",
        revision,
        revised: "final",
        later: "draft",
        raw: "finaldraft",
        from: remove ? "final" : "draft",
        visible: remove ? "draft" : "final",
        bound: remove ? 80 : 60,
      },
    ]),
  ),
  ...[true, false].map((suffix) => ({
    name: "overlapping terminal edges suffix=" + String(suffix),
    seed: "draft",
    delta: suffix ? ":internal draft answer" : " answer:internal draft",
    raw: "draft answer",
    from: "unused",
    visible: "draft answer",
    bound: suffix ? undefined : 20,
  })),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    [true, false].map((later) => ({
      name: revision + " clears seed before copy later=" + String(later),
      seed: "draft",
      delta: "",
      revision,
      revised: "",
      later: later ? "draft" : "",
      raw: ["header", "draft"],
      from: "header",
      visible: "draft",
      bound: later ? 80 : 100,
    })),
  ),
  ...[true, false].flatMap((remove) => [
    {
      name: "same-index short word before full copy remove=" + String(remove),
      seed: "OK",
      delta: "",
      later: "OK!",
      raw: ["OK", "Final: OKOK!"],
      from: remove ? /^OK/u : /OKOK!$/u,
      visible: remove ? "Final: OKOK!" : "OKFinal: ",
      bound: remove ? 80 : 20,
    },
    {
      name: "independently shortened parts remove=" + String(remove),
      prefix: "old",
      seed: "answer",
      delta: ":internal",
      later: "answer:public",
      raw: ["new", "answer", "answer:pub"],
      from: remove ? "newanswer" : "new",
      visible: remove ? "answer:pub" : "answeranswer:pub",
      bound: remove ? undefined : 20,
    },
  ]),
  ...(["output_text", "content_part"] as const).map((revision) => ({
    name: revision + " clears before compaction",
    seed: "draft",
    delta: "",
    revision,
    revised: "",
    later: "draft",
    raw: "draft",
    from: "unused",
    visible: "draft",
    bound: 80,
  })),
  ...[true, false].map((suffix) => ({
    name: "split overlapping edges suffix=" + String(suffix),
    seed: "draft",
    delta: suffix ? ":internal draft answer" : " answer:internal draft",
    raw: ["draft", " answer"],
    from: "unused",
    visible: "draft answer",
    bound: suffix ? undefined : 20,
  })),
  ...[["tail"], ["tail!"], ["tail", "!"]].flatMap((tail) =>
    [true, false].map((remove) => ({
      name: "copy adjacent to footer " + tail.join("/") + " remove=" + String(remove),
      seed: "A",
      delta: "+B",
      later: "footer",
      trailing: "tail!",
      raw: ["A+B/A+B", "footer", ...tail],
      from: remove ? "A+B/" : "/A+B",
      visible: "A+Bfooter" + tail.join(""),
      bound: remove ? undefined : 20,
    })),
  ),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    [1, 2].map((revisionIndex) => ({
      name: revision + " sparse completion " + String(revisionIndex),
      seed: "",
      delta: "",
      revision,
      revisionIndex,
      revised: "answer",
      raw: revisionIndex === 1 ? ["header", "answer"] : ["head", "er", "answer"],
      from: "header",
      visible: "answer",
      bound: 60,
    })),
  ),
  ...["", "."].flatMap((ending) =>
    [true, false].map((remove) => ({
      name:
        "compacted repeated sibling extra=" + String(ending.length) + " remove=" + String(remove),
      prefix: "hide:",
      seed: "OK",
      delta: "",
      later: "OK",
      raw: ["hide:OK", "OK", ending],
      from: remove ? "hide:OK" : "hide:",
      visible: (remove ? "OK" : "OKOK") + ending,
      bound: remove ? 80 : 20,
    })),
  ),
  ...[true, false].flatMap((remove) => [
    {
      name: "unchanged middle anchor before punctuation remove=" + String(remove),
      prefix: "heading",
      seed: "OK",
      delta: "",
      later: ".",
      raw: ["OK v1.0 ", "OK", "!"],
      from: remove ? "OK!" : "OK v1.0 ",
      visible: remove ? "OK v1.0 " : "OK!",
      bound: remove ? 100 : 20,
    },
    {
      name: "suffix reserves duplicate remove=" + String(remove),
      seed: "answer",
      delta: " / answer",
      raw: "(answer) / answer",
      from: remove ? " / answer" : "unused",
      visible: remove ? "(answer)" : "(answer) / answer",
      delivered: remove ? "" : " / answer",
      bound: 20,
    },
  ]),
  {
    name: "wire index before arrival position",
    seed: "answer",
    delta: "",
    reversed: true,
    raw: ["header", "answer"],
    from: "header",
    visible: "answer",
    bound: 20,
  },
  ...[true, false].map((remove) => ({
    name: "compacted repeated sequence remove first=" + String(remove),
    seed: "OK\n",
    delta: "",
    later: "OK\n",
    trailing: "draft",
    raw: "Result:\nOK\nOK\nfinal",
    from: remove ? "Result:\nOK\n" : "Result:\n",
    visible: remove ? "OK\nfinal" : "OK\nOK\nfinal",
    bound: remove ? 80 : 20,
  })),
  ...[true, false].flatMap((remove) => [
    {
      name: "single terminal part preserves adjacent context remove=" + String(remove),
      seed: "draft",
      delta: "",
      later: ":internal",
      raw: "draft public\ndraft:internal",
      from: remove ? "draft:internal" : "draft public\n",
      visible: remove ? "draft public\n" : "draft:internal",
      bound: remove ? 100 : 20,
    },
    {
      name: "ambiguous suffix duplicate remove first=" + String(remove),
      seed: "draft",
      delta: "",
      raw: "Final: draft / draft",
      from: remove ? "Final: draft / " : " / draft",
      visible: remove ? "draft" : "Final: draft",
      bound: 100,
    },
    {
      name: "interleaved indexed delta remove=" + String(remove),
      seed: "draft",
      delta: ":internal",
      interleaved: "footer",
      raw: ["draft public\n", "draft:internal", "footer"],
      from: remove ? "draft:internal" : "draft public\n",
      visible: (remove ? "draft public\n" : "draft:internal") + "footer",
      bound: remove ? 40 : 20,
    },
  ]),
  {
    name: "refusal cannot reserve retained output text",
    seed: "answer",
    delta: "",
    later: "answer.",
    refusal: true,
    raw: "answer.",
    from: ".",
    visible: "answer",
    bound: 20,
  },
  ...[
    "hide:OKOKend",
    ["hide:OK", "OK", "end"],
    ["hide:", "OKOK", "end"],
    ["hide:", "OKO", "Kend"],
  ].flatMap((raw, layout) =>
    [true, false].map((hideFirst) => ({
      name: "unchanged raw message layout=" + String(layout) + " hide first=" + String(hideFirst),
      prefix: "hide:OK",
      seed: "OK",
      delta: "",
      later: "end",
      raw,
      from: hideFirst ? "hide:OK" : "OKend",
      visible: hideFirst ? "OKend" : "hide:OK",
      bound: 20,
    })),
  ),
  ...[true, false].map((remove) => ({
    name: "truncated adjacent source remove=" + String(remove),
    seed: "draft",
    delta: "",
    later: ":internal!",
    raw: "draft public\ndraft:internal",
    from: remove ? "draft:internal" : "draft public\n",
    visible: remove ? "draft public\n" : "draft:internal",
    bound: remove ? 100 : 20,
  })),
  ...(["output_text", "content_part"] as const).flatMap((revision) =>
    ["", "other", "draft"].map((revised) => ({
      name: revision + " after confirmed reasoning revised=" + revised,
      seed: "draft",
      delta: "",
      revision,
      revised,
      confirmedReasoning: true,
      raw: ["header", "draft"],
      from: "header",
      visible: "draft",
      bound: revised === "draft" ? 20 : 40,
    })),
  ),
  {
    name: "refusal cannot own a text suffix",
    seed: "answer",
    delta: "",
    later: "answer",
    refusal: true,
    raw: "Final: answer",
    from: "Final: ",
    visible: "answer",
    bound: 20,
  },
  ...[1, 2, 3].map((copies) => ({
    name: "removed accumulated copies=" + String(copies),
    seed: "draft",
    delta: ":internal",
    raw: "draft answer\n" + Array<string>(copies).fill("draft:internal").join(" / ") + "!",
    from: /draft:internal/gu,
    visible: "draft answer\n" + " / ".repeat(copies - 1) + "!",
    bound: undefined,
  })),
  {
    name: "initialize existing seed before delta",
    seed: "answer",
    delta: "!",
    initializeAgain: true,
    raw: "answer!",
    from: "!",
    delivered: "",
    visible: "answer",
    bound: 20,
  },
  ...["Header\nanswer!", ["Header\n", "answer!"]].map((raw, index) => ({
    name: "reordered unique parts " + String(index),
    seed: "answer",
    delta: "!",
    later: "Header\n",
    raw,
    from: "Header\n",
    visible: "answer!",
    bound: 20,
  })),
  ...[true, false].map((remove) => ({
    name: "reordered before dropped sibling remove=" + String(remove),
    seed: "draft",
    delta: ":internal",
    later: "Header",
    trailing: "footer",
    raw: ["draft public", "Header", "draft:internal"],
    from: remove ? "draft:internal" : "draft public",
    visible: remove ? "draft publicHeader" : "Headerdraft:internal",
    bound: remove ? undefined : 20,
  })),
  {
    name: "duplicate terminal refusal is not an output-text match",
    seed: "answer",
    delta: "",
    raw: "Reply: answer",
    terminalRefusal: "answer",
    from: "Reply: ",
    visible: "answeranswer",
    bound: 20,
  },
  ...["answer: ", "answer: answer: "].map((label) => ({
    name: "trim preceding copies " + label,
    seed: label + "answer",
    delta: "!",
    raw: "answer!",
    from: label,
    visible: "answer!",
    bound: 20,
  })),
  {
    name: "reinitialize before delta sharing the seed",
    seed: "A",
    initializeAgain: true,
    delta: "A:tail",
    raw: ["A", "A:tail"],
    from: "A",
    visible: "A:tail",
    delivered: ":tail",
    bound: undefined,
  },
  ...["Headeranswer", ["Header", "answer"]].map((raw, index) => ({
    name: "reordered truncated seed " + String(index),
    seed: "answer",
    delta: "!",
    later: "Header",
    raw,
    from: /Header|!/gu,
    visible: "answer",
    delivered: "",
    bound: 20,
  })),
  {
    name: "longer refusal does not displace truncated output text",
    seed: "answer",
    delta: "!",
    raw: "answer",
    terminalRefusal: "answer!",
    from: "!",
    visible: "answeranswer",
    delivered: "",
    bound: 20,
  },
  ...(["omitted", "null"] as const).flatMap((initialContent) =>
    (["output_text", "content_part"] as const).map((revision) => ({
      name: "visible duplicate after " + initialContent + " " + revision,
      seed: "",
      delta: "",
      initialContent,
      revision,
      revised: "ready",
      raw: "Status: ready / ready.",
      from: "Status: ",
      visible: "ready / ready.",
      bound: 60,
    })),
  ),
  ...(["output_text", "content_part"] as const).map((revision) => ({
    name: "competing finalized sources " + revision,
    seed: "ready",
    delta: "",
    competing: true,
    revision,
    revisionIndex: 1,
    revised: "ready draft",
    raw: "ready",
    from: "unused",
    visible: "ready",
    bound: 80,
  })),
  ...[true, false].map((keep) => ({
    name: "pending part after reasoning confirmation keep=" + String(keep),
    seed: "ready",
    delta: "",
    confirmedReasoning: true,
    later: "job ready",
    raw: keep ? ["ready", "job ready"] : ["job ready"],
    from: "job ",
    visible: keep ? "readyready" : "ready",
    bound: keep ? 20 : 40,
  })),
  {
    name: "near duplicate sibling grows",
    seed: "AB",
    delta: ":internal",
    later: "AB:interna",
    raw: ["AB:int", "AB:internal"],
    from: "AB:int",
    visible: "AB:internal",
    bound: undefined,
  },
  {
    name: "drop sibling then shorten",
    prefix: "header",
    seed: "draft",
    delta: ":internal",
    later: "draft answer",
    raw: ["draft:int", "draft answer"],
    from: "draft:int",
    visible: "draft answer",
    bound: undefined,
  },
  {
    name: "retain unique trimmed seed without suffix",
    seed: "[tag]answer",
    delta: "!",
    raw: "answer",
    from: "[tag]",
    visible: "answer",
    bound: 20,
  },
  {
    name: "retain unique trimmed seed after both ends change",
    seed: "[tag]answer",
    delta: "!",
    raw: "(answer)",
    from: "[tag]",
    visible: "(answer)",
    bound: 20,
  },
  {
    name: "truncated sibling",
    seed: "AB",
    delta: ":internal",
    later: "AB:internal",
    raw: ["AB:int", "AB:internal"],
    from: "AB:int",
    visible: "AB:internal",
    bound: undefined,
  },
  {
    name: "compacted sibling",
    prefix: "hide:",
    seed: "A",
    delta: "+B",
    later: "A+B",
    raw: ["hide:A+B", "A+B"],
    from: "hide:A+B",
    visible: "A+B",
    bound: undefined,
  },
  {
    name: "trimmed visible fragment",
    seed: "[tag]answer",
    delta: "!",
    raw: "answer!",
    from: "[tag]",
    visible: "answer!",
    bound: 20,
  },
  {
    name: "retain unique prefix",
    seed: "AB",
    delta: "/AB",
    raw: "AB/",
    from: "unused",
    visible: "AB/",
    bound: 20,
  },
  {
    name: "trim front of duplicate",
    seed: "AB",
    delta: "/AB",
    raw: "B/AB",
    from: "B/",
    visible: "AB",
    bound: undefined,
  },
  {
    name: "trim to later duplicate",
    seed: "AB",
    delta: "/AB",
    raw: "/AB",
    from: "unused",
    visible: "/AB",
    bound: undefined,
  },
  {
    name: "keep extended duplicate",
    seed: "AB",
    delta: "/AB",
    raw: "AB/AB!",
    from: "unused",
    visible: "AB/AB!",
    bound: 20,
  },
  ...[
    ["draft answer\n", "draft:internal"],
    ["draft answer\n", "draft", ":internal"],
    ["draft answer\ndra", "ft:int", "ernal"],
  ].flatMap((raw, index) =>
    [true, false].map((remove) => ({
      name: "multipart revision " + String(index) + " remove=" + String(remove),
      seed: "draft",
      delta: ":internal",
      raw,
      from: remove ? "draft:internal" : "draft answer\n",
      visible: remove ? "draft answer\n" : "draft:internal",
      bound: remove ? undefined : 20,
    })),
  ),
  {
    name: "prepend copy and erase original",
    seed: "draft",
    delta: ":internal",
    raw: "draft answer\ndraft:internal",
    from: "draft:internal",
    visible: "draft answer\n",
    bound: undefined,
  },
  {
    name: "prepend copy and keep original",
    seed: "draft",
    delta: ":internal",
    raw: "draft answer\ndraft:internal",
    from: "draft answer\n",
    visible: "draft:internal",
    bound: 20,
  },
  {
    name: "shift accumulated part",
    seed: "A",
    delta: "+A",
    raw: " A+A",
    from: " ",
    visible: "A+A",
    bound: 20,
  },
  {
    name: "shift and remove original",
    seed: "A",
    delta: "+A",
    raw: " A+A",
    from: " A",
    visible: "+A",
    bound: undefined,
  },
  {
    name: "unchanged accumulation",
    seed: "A",
    delta: "+A",
    raw: "A+A",
    from: " ",
    visible: "A+A",
    bound: 20,
  },
];
it.each(
  displacedSnapshots.flatMap((example) =>
    ["item", "response"].flatMap((boundary) =>
      [false, true].map((part) => ({ name: example.name, example, boundary, part })),
    ),
  ),
)(
  "Responses displaced original: $name / $boundary part=$part",
  async ({ example, boundary, part }) => {
    const { seed, delta, raw, from, visible, bound, prefix, later, trailing, revision } = example;
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeProviderModelFixture({
      provider: "synthetic",
      baseUrl: "https://example.test/v1",
      id: "test",
      api: "openai-responses",
    });
    let options: Parameters<StreamFn>[2];
    const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnTextTransforms({
        streamFn: (_m, _c, opts) => {
          options = opts;
          return source;
        },
        output: [{ from, to: "" }],
      }),
      callContext(model, "displaced"),
    )(model, { messages: [] });
    const block = (text: string) => ({ type: "output_text", text, annotations: [] });
    const item = (text: string | string[]) => ({
      id: "m",
      type: "message",
      role: "assistant",
      content: Array.isArray(text) ? text.map(block) : text ? [block(text)] : [],
    });
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield {
        type: "response.output_item.added",
        item: example.initialContent
          ? {
              id: "m",
              type: "message",
              role: "assistant",
              ...(example.initialContent === "null" ? { content: null } : {}),
            }
          : example.competing
            ? item(part ? [""] : ["", seed])
            : item(
                example.reversed && !part
                  ? ["header", seed]
                  : [...(prefix ? [prefix] : []), ...(part || !seed ? [] : [seed])],
              ),
        output_index: 0,
      };
      if (part) {
        yield {
          type: "response.content_part.added",
          output_index: 0,
          item_id: "m",
          content_index: prefix || example.reversed || example.competing ? 1 : 0,
          part: block(seed),
        };
        if (example.reversed) {
          clock.mockReturnValue(start + 80);
          yield {
            type: "response.content_part.added",
            output_index: 0,
            item_id: "m",
            content_index: 0,
            part: block("header"),
          };
        }
      }
      if (example.initializeAgain) {
        clock.mockReturnValue(start + 40);
        yield {
          type: "response.content_part.added",
          output_index: 0,
          item_id: "m",
          content_index: 0,
          part: block(""),
        };
      }
      const thought = {
        type: "reasoning",
        id: "r",
        summary: [{ type: "summary_text", text: "considering" }],
      };
      if (example.confirmedReasoning) {
        clock.mockReturnValue(start + 40);
        yield { type: "response.output_item.added", output_index: 1, item: thought };
        clock.mockReturnValue(start + 50);
        yield { type: "response.output_item.done", output_index: 1, item: thought };
      }
      if (example.interleaved) {
        clock.mockReturnValue(start + 40);
        yield {
          type: "response.content_part.added",
          output_index: 0,
          item_id: "m",
          content_index: 1,
          part: block(example.interleaved),
        };
      }
      if (delta) {
        clock.mockReturnValue(start + 60);
        yield {
          type: "response.output_text.delta",
          item_id: "m",
          content_index: prefix ? 1 : 0,
          output_index: 0,
          delta,
        };
      }
      if (revision) {
        clock.mockReturnValue(start + 60);
        const text = example.revised ?? seed + ":internal";
        yield {
          output_index: 0,
          item_id: "m",
          content_index: example.revisionIndex ?? 0,
          ...(revision === "output_text"
            ? { type: "response.output_text.done", text }
            : { type: "response.content_part.done", part: block(text) }),
        };
      }
      if (example.competing) {
        clock.mockReturnValue(start + 80);
        yield {
          type: "response.output_text.done",
          item_id: "m",
          output_index: 0,
          content_index: 0,
          text: "ready",
        };
      }
      for (const [i, sibling] of [later, trailing].entries()) {
        if (!sibling) {
          continue;
        }
        clock.mockReturnValue(start + 80);
        yield {
          type: "response.content_part.added",
          output_index: 0,
          item_id: "m",
          content_index: (prefix ? 2 : 1) + i,
          part: example.refusal ? { type: "refusal", refusal: sibling } : block(sibling),
        };
      }
      clock.mockReturnValue(start + 100);
      const completed = item(raw);
      const terminal = example.terminalRefusal
        ? {
            ...completed,
            content: [...completed.content, { type: "refusal", refusal: example.terminalRefusal }],
          }
        : completed;
      if (boundary === "item") {
        yield { type: "response.output_item.done", output_index: 0, item: terminal };
      }
      yield {
        type: "response.completed",
        response: {
          id: "resp",
          status: "completed",
          output: example.confirmedReasoning ? [terminal, thought] : [terminal],
        },
      };
    }
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
      requestObservation: providerRequestObservation.get(options),
      projectSnapshotText: providerSnapshotText.get(options),
    });
    source.push({ type: "done", reason: "stop", message }, terminalAt);
    source.end(message);
    const seen = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        seen.push(event.delta);
      }
    }
    const terminalReplay =
      boundary === "response" && (!delta || (typeof raw === "string" && raw.startsWith(delta)));
    expect(seen.join("")).toBe(example.delivered ?? (terminalReplay ? visible : delta));
    expect((await stream.result()).content).toMatchObject([
      { type: "text", text: visible },
      ...(example.confirmedReasoning ? [{ type: "thinking", thinking: "considering" }] : []),
    ]);
    expect(await exportedTiming()).toEqual({
      first: bound === undefined ? 60 : undefined,
      generation: bound === undefined ? 40 : undefined,
      bound,
    });
  },
);

const liveRewrites = [
  {
    prefix: "live stacked context",
    from: /at(?=s)/u,
    to: "ow",
    expected: "Cows",
    exact: false,
    chunks: ["cat", "s"],
    outer: [{ from: /^c(?!at)/u, to: "C" }],
  },
  {
    prefix: "live stacked negative context",
    from: /x(?=b)/u,
    to: "y",
    expected: "Qyb",
    exact: false,
    chunks: ["ax", "b"],
    outer: [{ from: /^a(?!x)/u, to: "Q" }],
  },
  {
    prefix: "live delete first",
    from: "DRAFT",
    to: "",
    chunks: ["DRAFT", "Ready"],
    expected: "Ready!",
    exact: true,
  },
  {
    prefix: "live delete first regex",
    from: /^DRAFT/,
    to: "",
    chunks: ["DRAFT", "Ready"],
    expected: "Ready!",
    exact: true,
  },
  {
    prefix: "live stacked",
    from: /x$/,
    to: "",
    expected: "xy",
    exact: false,
    chunks: ["Ax", "B"],
    outer: [
      { from: "A", to: "" },
      { from: "xB", to: "xy" },
    ],
  },
  {
    prefix: "live stacked split",
    from: /x$/,
    to: "",
    expected: "xy",
    exact: false,
    chunks: ["A", "B"],
    outer: [
      { from: "A", to: "" },
      { from: "xB", to: "xy" },
    ],
  },
  {
    prefix: "live stacked common",
    from: /x$/,
    to: "",
    expected: "Axy",
    exact: true,
    chunks: ["Ax", "B"],
    outer: [{ from: "xB", to: "xy" }],
  },
  {
    prefix: "live split code point",
    from: /^(.).+(.)$/,
    to: "$1$2",
    expected: "😀",
    exact: false,
    chunks: ["😀", "😀"],
  },
  {
    prefix: "live whole code point",
    from: /^(.).$/u,
    to: "$1",
    expected: "😀",
    exact: true,
    chunks: ["😀", "😀"],
  },
  {
    prefix: "live pending capture",
    from: /(?<=(x):)\d+/,
    to: "$1",
    expected: "x",
    exact: false,
    chunks: [":1", "2"],
    cleanup: { from: "DRAFTx:", to: "" },
  },
  {
    prefix: "live pending capture cleaned",
    from: /(?<=(x):)\d+/,
    to: "$1$&",
    expected: "12",
    exact: true,
    chunks: [":1", "2"],
    cleanup: { from: "DRAFTx:x", to: "" },
  },
  {
    prefix: "live pending capture suffix",
    from: /(?<=(x):)\d+/,
    to: "$&$1",
    expected: "12x",
    exact: true,
    chunks: [":1", "2"],
    cleanup: { from: "DRAFTx:", to: "" },
  },
  {
    prefix: "live later lookahead capture",
    from: /^col(?=:(col))/,
    to: "$1or",
    expected: "color:col",
    exact: false,
    chunks: ["col:", "col"],
  },
  {
    prefix: "live later named lookahead capture",
    from: /^col(?=:(?<tail>col))/,
    to: "$<tail>or",
    expected: "color:col",
    exact: false,
    chunks: ["col:", "col"],
  },
  {
    prefix: "live escaped dollar",
    from: /\$\d+/,
    to: "$$[amount]",
    expected: "$[amount]",
    exact: true,
    chunks: ["$", "100"],
  },
  {
    prefix: "live literal dollar",
    from: /\$\d+/,
    to: "$[amount]",
    expected: "$[amount]",
    exact: true,
    chunks: ["$", "100"],
  },
  {
    prefix: "live numbered capture",
    from: /(col)our/g,
    to: "$1or",
    expected: "color",
    exact: true,
  },
  {
    prefix: "live named capture",
    from: /(?<stem>col)our/g,
    to: "$<stem>or",
    expected: "color",
    exact: true,
  },
  { prefix: "live later capture", from: /col(col)/, to: "$1or", expected: "color", exact: false },
  { prefix: "live growing match", from: /\d+/g, to: "[number]", expected: "[number]", exact: true },
  {
    prefix: "live complete match",
    from: /\d{3}/g,
    to: "[number]",
    expected: "[number]",
    exact: false,
  },
  { prefix: "live retained regex", from: /colour/g, to: "color", expected: "color", exact: true },
  { prefix: "live replaced regex", from: /colour/g, to: "paint", expected: "paint", exact: false },
  { prefix: "live retained literal", from: "colour", to: "color", expected: "color", exact: true },
  { prefix: "live replaced literal", from: "colour", to: "paint", expected: "paint", exact: false },
  { prefix: "live negative lookahead", from: /A(?!B)/, to: "", expected: "AB", exact: false },
  { prefix: "live end anchor", from: /A$/, to: "", expected: "AB", exact: false },
  { prefix: "live positive lookahead", from: /A(?=B)/, to: "X", expected: "XB", exact: false },
  { prefix: "live standalone", from: /A(?!C)/, to: "X", expected: "XB", exact: true },
  { prefix: "live leading character", from: /A(?!B)/, to: "", expected: "hAB", exact: true },
] as const;

const replaySchedules = (["immediate", "queued"] as const).flatMap((schedule) =>
  (
    [
      "removed",
      "retained",
      "replaced",
      "erase both",
      "rewrite both",
      "regex both",
      "first live removed",
      "two live removed",
      "context lookahead",
      "context leading character",
      "context negative lookahead",
      "context standalone",
      "context sticky",
      "context sticky lookahead",
      "context lookbehind",
      ...liveRewrites.map(({ prefix }) => prefix),
    ] as const
  )
    .filter(
      (prefix) =>
        schedule === "queued" ||
        prefix.startsWith("live delete first") ||
        (!prefix.endsWith("both") && !prefix.startsWith("context") && !prefix.startsWith("live ")),
    )
    .flatMap((prefix) =>
      (["item", "terminal"] as const).flatMap((boundary) =>
        (prefix.startsWith("live ") && !prefix.startsWith("live pending capture")
          ? [true, false]
          : [true]
        ).map((replay) => ({
          schedule,
          prefix,
          boundary,
          replay,
        })),
      ),
    ),
);

it.each(replaySchedules)(
  "Responses $prefix / replay=$replay / $boundary / $schedule reader",
  async ({ schedule, prefix, boundary, replay }) => {
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const model = makeProviderModelFixture({
      provider: "synthetic",
      baseUrl: "https://example.test/v1",
      id: "test",
      api: "openai-responses",
    });
    const source = createAssistantMessageEventStream();
    let options: Parameters<StreamFn>[2];
    const produce: StreamFn = (_model, _context, request) => {
      options = request;
      return source;
    };
    const hiddenLive =
      prefix === "first live removed" ? "X" : prefix === "two live removed" ? "XY" : "";
    const live = liveRewrites.find((rule) => rule.prefix === prefix);
    const deletedFirst = prefix.startsWith("live delete first");
    const [early, late] =
      live && "chunks" in live
        ? live.chunks
        : live?.expected === "[number]"
          ? ["1", "23"]
          : live?.expected === "color" || live?.expected === "paint"
            ? ["col", prefix === "live later capture" ? "col" : "our"]
            : [prefix.endsWith("leading character") ? "hA" : "A", "B"];
    const context = prefix.startsWith("context");
    const leading = prefix.endsWith("leading character");
    const output = [
      { from: "DRAFTy", to: "" },
      ...(context
        ? [
            { from: "DRAFTx", to: "" },
            {
              from:
                prefix === "context sticky"
                  ? /A/y
                  : prefix === "context sticky lookahead"
                    ? /A(?=B)/y
                    : leading || prefix === "context lookahead"
                      ? /A(?=B)/
                      : prefix === "context negative lookahead"
                        ? /A(?!$)/
                        : prefix === "context lookbehind"
                          ? /(?<=A)B/
                          : /A/,
              to: "X",
            },
            { from: /[AB]/g, to: "" },
          ]
        : []),
      ...(hiddenLive ? [{ from: /[XY]/g, to: "" }] : []),
      ...(prefix === "removed" ? [{ from: "DRAFTx", to: "" }] : []),
      ...(prefix.endsWith("both")
        ? [
            {
              from: prefix === "regex both" ? /^DRAFTxReady$/ : "DRAFTxReady",
              to: prefix === "rewrite both" ? "Changed" : "",
            },
          ]
        : []),
    ];
    const transformed = wrapStreamFnTextTransforms({
      streamFn: produce,
      output: live
        ? [
            ...(replay
              ? [
                  { from: "DRAFTy", to: "" },
                  ...("cleanup" in live ? [] : [{ from: "DRAFTx", to: "" }]),
                ]
              : []),
            { from: live.from, to: live.to },
            ...("cleanup" in live ? [live.cleanup] : []),
          ]
        : output,
    });
    const call = wrapStreamFnWithDiagnosticModelCallEvents(
      live && "outer" in live
        ? wrapStreamFnTextTransforms({ streamFn: transformed, output: [...live.outer] })
        : transformed,
      callContext(model, "replay", "model-call"),
    );
    const stream = await call(model, { messages: [] });
    const reader = stream[Symbol.asyncIterator]();
    const seen: string[] = [];
    async function readThroughDelta() {
      for (;;) {
        const next = await reader.next();
        if (next.done) {
          return false;
        }
        if (next.value.type === "text_delta") {
          seen.push(next.value.delta);
          return true;
        }
      }
    }
    const item = (id: string, value: string) => ({
      type: "message",
      role: "assistant",
      id,
      content: value ? [{ type: "output_text", text: value, annotations: [] }] : [],
    });
    const prior = item("prior", "DRAFTy");
    const index = replay ? 1 : 0;
    const final = item(
      "next",
      context || live
        ? (replay ? "DRAFTx" : "") +
            early +
            (prefix === "live stacked split" ? "x" : "") +
            late +
            (deletedFirst ? "!" : "")
        : prefix === "replaced" || hiddenLive
          ? "Ready"
          : "DRAFTxReady",
    );
    async function* wire() {
      now = start + 20;
      if (replay) {
        yield { type: "response.output_item.added", output_index: 0, item: item("prior", "") };
        yield { type: "response.output_item.done", output_index: 0, item: prior };
      }
      yield { type: "response.output_item.added", output_index: index, item: item("next", "") };
      for (const [at, delta] of [
        ...(!replay
          ? []
          : ([
              [40, "DRAFT"],
              [50, "x"],
            ] as const)),
        ...Array.from(hiddenLive, (char, offset) => [60 + offset * 5, char] as const),
        ...(context || live
          ? ([
              [60, early],
              ...(prefix === "live stacked split" ? [[65, "x"] as const] : []),
              [70, late],
              ...(deletedFirst ? [[80, "!"] as const] : []),
            ] as const)
          : ([[hiddenLive ? 70 : 60, "Ready"]] as const)),
      ] as const) {
        now = start + at;
        yield {
          type: "response.output_text.delta",
          output_index: index,
          content_index: 0,
          item_id: "next",
          delta,
        };
        if (schedule === "immediate" && at >= 50) {
          expect(await readThroughDelta()).toBe(true);
        }
      }
      if (boundary === "item") {
        now = start + 90;
        yield { type: "response.output_item.done", output_index: index, item: final };
      }
      now = start + 100;
      yield {
        type: "response.completed",
        response: { id: "resp", status: "completed", output: replay ? [prior, final] : [final] },
      };
    }
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
      requestObservation: providerRequestObservation.get(options),
      projectSnapshotText: providerSnapshotText.get(options),
    });
    source.push({ type: "done", reason: "stop", message }, terminalAt);
    source.end(message);
    while (await readThroughDelta()) {}
    if (live) {
      expect(seen.join("")).toEqual(live.expected);
      if (schedule === "queued") {
        expect(seen).toEqual([live.expected]);
      }
      expect((await stream.result()).content).toMatchObject([
        ...(replay ? [{ type: "text", text: "" }] : []),
        { type: "text", text: live.expected },
      ]);
      expect(await exportedTiming()).toEqual(
        deletedFirst
          ? { first: 70, generation: 30, bound: undefined }
          : live.exact
            ? { first: 60, generation: 40, bound: undefined }
            : { first: undefined, generation: undefined, bound: 70 },
      );
      return;
    }
    const combined = context
      ? leading
        ? "hX"
        : "X"
      : prefix === "rewrite both"
        ? "Changed"
        : prefix.endsWith("both")
          ? ""
          : undefined;
    expect.soft(seen.join("")).toBe(combined ?? (prefix === "removed" ? "Ready" : "DRAFTxReady"));
    expect((await stream.result()).content).toMatchObject([
      { type: "text", text: "" },
      { type: "text", text: combined ?? (prefix === "retained" ? "DRAFTxReady" : "Ready") },
    ]);
    const timing = await exportedTiming();
    if (context) {
      expect(timing).toEqual(
        leading || prefix === "context standalone" || prefix === "context sticky"
          ? { bound: undefined, first: 60, generation: 40 }
          : prefix === "context lookbehind"
            ? { bound: undefined, first: 70, generation: 30 }
            : { bound: 70, first: undefined, generation: undefined },
      );
      return;
    }
    if (hiddenLive) {
      expect(timing).toEqual({ bound: undefined, first: 70, generation: 30 });
      return;
    }
    if (combined !== undefined) {
      expect(timing).toEqual({
        bound: combined ? 60 : undefined,
        first: undefined,
        generation: undefined,
      });
      return;
    }
    expect(timing).toEqual(
      prefix === "retained"
        ? { bound: 50, first: undefined, generation: undefined }
        : { bound: undefined, first: 60, generation: 40 },
    );
  },
);

it.each(matrix)(
  "Responses settlement: $kind / $seed / $boundary / $outcome",
  async ({
    kind,
    seed,
    boundary,
    raw,
    initial,
    initialParts,
    frame,
    terminal,
    prior,
    citation,
    sequential,
    preview,
    literal,
    closed,
    order,
    revision,
    revisionIndex,
    disabled,
    interrupt,
    measure,
    legacy,
    otherIndex,
    finalId,
    partId,
    live,
    later,
    bound,
    transforms,
    delivered,
    parts,
    refusal,
  }) => {
    if (disabled) {
      setDiagnosticsEnabledForProcess(false);
    }
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const text = kind === "text";
    const partDone = seed !== "output_item.added";
    const itemDone = boundary === "output_item.done";
    const model = makeProviderModelFixture({
      provider: "synthetic",
      baseUrl: "https://example.test/v1",
      id: "test",
      api: "openai-responses",
    });
    const item = (id: string, value: string) =>
      text
        ? {
            type: "message",
            role: "assistant",
            id,
            content: value ? [{ type: "output_text", text: value, annotations: [] }] : [],
          }
        : { type: "reasoning", id, summary: value ? [{ type: "summary_text", text: value }] : [] };
    const final = citation
      ? {
          ...item(finalId, raw),
          content: [
            {
              type: "output_text",
              text: raw,
              annotations: [
                { type: "url_citation", url: "https://example.test/ref", title: "Ref" },
              ],
            },
          ],
        }
      : parts || refusal
        ? {
            type: "message",
            role: "assistant",
            id: finalId,
            content: refusal
              ? [{ type: "refusal", refusal: raw }]
              : parts?.map((value) => ({ type: "output_text", text: value, annotations: [] })),
          }
        : item(finalId, raw);
    async function* wire() {
      const separate = prior === "draft";
      const deferred = prior === "intro" || separate;
      const outputIndex = deferred ? 1 : 0;
      const priorIndex = deferred ? 0 : 1;
      now = start + 20;
      if (prior) {
        yield {
          type: "response.output_item.added",
          output_index: priorIndex,
          item: item("prior", separate ? "draft" : ""),
        };
        if (separate) {
          now = start + 30;
        }
        yield {
          type: "response.output_text.delta",
          output_index: priorIndex,
          item_id: "prior",
          content_index: 0,
          delta: order === "earlier live" ? "shown" : prior,
        };
        if (!separate || closed) {
          yield {
            type: "response.output_item.done",
            output_index: priorIndex,
            item: item("prior", order === "earlier live" ? "shown" : prior),
          };
        }
        if (separate) {
          now = start + 60;
        }
      }
      yield {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: initialParts
          ? {
              ...item("m", ""),
              content: initialParts.map((value) => ({
                type: "output_text",
                text: value,
                annotations: [],
              })),
            }
          : item("m", partDone ? "" : initial),
      };
      if (frame) {
        yield { ...frame, item_id: "m", output_index: 0, content_index: 0 };
      }
      if (sequential) {
        for (const [index, value] of sequential.entries()) {
          yield {
            type: "response.output_text.done",
            item_id: "m",
            output_index: 0,
            content_index: index,
            text: value,
          };
        }
      } else if (partDone) {
        yield {
          type: text ? "response.output_text.done" : "response.reasoning_text.done",
          item_id: partId,
          output_index: outputIndex,
          content_index: otherIndex ? 1 : 0,
          text: initial,
        };
      }
      if (preview && !separate && !literal) {
        now = start + 60;
        yield {
          type: "response.content_part.added",
          item_id: "m",
          output_index: 0,
          content_index: 1,
          part: { type: "output_text", text: "answer", annotations: [] },
        };
      }
      if (preview) {
        now = start + 80;
        yield {
          type: "response.output_text.delta",
          item_id: "m",
          output_index: outputIndex,
          content_index: separate ? 0 : literal ? (initialParts?.length ?? 1) - 1 : 1,
          delta: "!",
        };
      }
      if (order === "end") {
        yield { type: "response.output_item.done", output_index: outputIndex, item: final };
      }
      if (live) {
        const liveIndex = separate ? 2 : 1;
        now = start + (separate ? 80 : 60);
        yield {
          type: "response.output_item.added",
          output_index: liveIndex,
          item: text
            ? { type: "reasoning", id: "live", summary: [] }
            : { type: "message", id: "live", content: [] },
        };
        yield {
          type: text ? "response.reasoning_text.delta" : "response.output_text.delta",
          item_id: "live",
          output_index: liveIndex,
          delta: "live",
        };
      }
      if (later) {
        now = start + 70;
        yield {
          type: text ? "response.output_text.done" : "response.reasoning_text.done",
          item_id: "m",
          output_index: 0,
          content_index: revisionIndex,
          text: revision ?? (otherIndex ? "final draft" : "later"),
        };
      }
      now = start + 100;
      if (itemDone && order !== "end") {
        if (separate && !closed) {
          yield {
            type: "response.output_item.done",
            output_index: priorIndex,
            item: item("prior", "draft"),
          };
        }
        yield { type: "response.output_item.done", output_index: outputIndex, item: final };
        if (interrupt) {
          const ends: string[] = [];
          for await (const event of stream) {
            if (event.type === "text_end") {
              ends.push(event.content);
              if (ends.length === (prior ? 2 : 1)) {
                break;
              }
            }
          }
          expect(ends).toEqual([...(prior ? [prior === "shown" ? "shown" : ""] : []), delivered]);
        }
      }
      if (terminal) {
        now = start + 160;
      }
      yield {
        type: "response.completed",
        response: {
          id: "resp",
          status: "completed",
          output: deferred
            ? [
                item("prior", order === "earlier live" ? "shown" : separate ? "draft" : "intro"),
                final,
              ]
            : terminal
              ? [item(finalId, terminal)]
              : raw
                ? [final]
                : [],
        },
      };
    }
    const source = createAssistantMessageEventStream();
    let options: Parameters<StreamFn>[2];
    const produce: StreamFn = (_model, _context, request) => {
      options = request;
      return source;
    };
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      transforms.length
        ? wrapStreamFnTextTransforms({
            streamFn: sequential
              ? wrapStreamFnPromoteStandaloneTextToolCalls(produce, new Set(["read"]))
              : produce,
            output: transforms,
          })
        : produce,
      callContext(model, "settlement", "model-call"),
    );
    const stream = await invoke(model, { messages: [] });
    const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
    const project = providerSnapshotText.get(options);
    let settledProjections = 0;
    let previewPositions = 0;
    let literalSearches = 0;
    const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
      requestObservation: providerRequestObservation.get(options),
      projectSnapshotText: legacy
        ? (value) => value.replace(/draft(?=final)/, "")
        : project &&
          ((value, ends, phase) => {
            if (phase === "settled") {
              settledProjections++;
            } else {
              previewPositions += ends?.length ?? 1;
              if (literal) {
                const search = vi.spyOn(String.prototype, "indexOf");
                try {
                  return project(value, ends, phase);
                } finally {
                  literalSearches += search.mock.calls.filter(
                    ([needle]) => needle === literal,
                  ).length;
                  search.mockRestore();
                }
              }
            }
            return project(value, ends, phase);
          }),
    });
    source.push({ type: "done", reason: "stop", message }, terminalAt);
    source.end(message);
    if (!interrupt) {
      const deltas = [];
      for await (const event of stream) {
        if (preview && event.type === "text_delta" && event.delta) {
          deltas.push([event.delta, getAssistantEventTimes(event)?.snapshotAt]);
        }
      }
      if (preview) {
        expect.soft(deltas).toEqual([["!", start + preview]]);
      }
      const reply = await stream.result();
      expect(reply.stopReason).toBe("stop");
      expect(reply.content).toMatchObject([
        ...(prior
          ? [{ type: "text", text: prior === "shown" || order === "earlier live" ? "shown" : "" }]
          : []),
        text ? { type: "text", text: delivered } : { type: "thinking", thinking: delivered },
        ...(live
          ? [text ? { type: "thinking", thinking: "live" } : { type: "text", text: "live" }]
          : []),
      ]);
    }
    const timing = await exportedTiming(disabled);
    if (disabled) {
      expect({ previewPositions, settledProjections }).toEqual({
        previewPositions: 0,
        settledProjections: 0,
      });
      return;
    }
    expect(timing).toEqual({
      bound,
      first:
        bound !== undefined
          ? undefined
          : order === "earlier live"
            ? 30
            : prior === "shown"
              ? 20
              : live
                ? 60
                : undefined,
      generation:
        interrupt || bound !== undefined
          ? undefined
          : order === "earlier live"
            ? 70
            : prior === "shown"
              ? 140
              : live
                ? terminal
                  ? 100
                  : 40
                : undefined,
    });
    if (measure) {
      expect(settledProjections).toBe(1);
    }
    if (prior === "intro") {
      expect(settledProjections).toBe(2);
    }
    if (literal) {
      expect(literalSearches).toBe(1);
    }
    if (sequential) {
      expect({ previewPositions, settledProjections }).toEqual({
        previewPositions: 0,
        settledProjections: 1,
      });
    }
  },
);
