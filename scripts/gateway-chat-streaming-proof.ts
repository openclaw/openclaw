#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ChatEvent, EventFrame } from "../packages/gateway-protocol/src/index.js";
import { isRecord } from "../packages/normalization-core/src/record-coerce.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../src/agents/internal-runtime-context.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { GatewayClient as GatewayClientImpl } from "../src/gateway/client.js";
import { ensurePairedTestGatewayClientIdentity } from "../src/gateway/gateway-cli-backend.live-helpers.js";
import type { DeviceIdentity } from "../src/infra/device-identity.js";
import { MAX_EVICTION_PREFIX_CHARS } from "../src/shared/text/eviction-prefix.js";
import { withEnvAsync } from "../src/test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../src/test-utils/openclaw-test-state.js";
import { getFreePortBlockWithPermissionFallback } from "../src/test-utils/ports.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../src/utils/message-channel.js";
import { BASE_GATEWAY_BENCH_CONFIG } from "./lib/gateway-bench-runtime.js";

const LANE_IDS = [
  "runtime-context",
  "audio-directive",
  "tts-managed-media",
  "inbound-metadata",
  "memory-or-tool-markup",
  "small-history",
  "minimax-encoded",
  "settled-context-continuation",
  "utf16-rollover-flush",
] as const;
type LaneId = (typeof LANE_IDS)[number];
type ProofMode = "proof" | "compare" | "full" | "direct";

const PRIVATE_SENTINEL = "PRIVATE_FIXTURE_SENTINEL_236300";
const NESTED_RUNTIME_SECRET = "NESTED_RUNTIME_FIXTURE_236300";
const MINIMAX_QUOTED_LEAK_MARKER = "MINIMAX_QUOTED_ARGUMENT_LEAK_236300";
const MARKDOWN_CODE_MEDIA_OPEN_MARKER = "STREAMING_PROOF_MARKDOWN_CODE_OPEN_236300";
const MARKDOWN_CODE_MEDIA_CLOSE_MARKER = "STREAMING_PROOF_MARKDOWN_CODE_CLOSE_236300";
const MARKDOWN_CODE_MEDIA_PROSE_CHARS = 8_000;
const ORDINARY_CONTEXT_ANSWER = "Ordinary Context answer remains visible.";
const TTS_PUBLISHED_PREFIX_MARKER = "STREAMING_PROOF_PUBLISHED_PREFIX";
const TTS_PUBLISHED_PREFIX_CHARS = 80_000;
const TTS_CONTINUATION_CHARS = 440_000;
const SETTLED_PUBLISHED_PREFIX_CHARS = 20_000;
const SETTLED_CONTINUATION_CHARS = 180_000;
const SMALL_HISTORY_CHARS = 32_000;
const SPLIT_SENTINEL_DELAY_MS = 120;
const GATEWAY_ENV_CREDENTIAL_PROBE = "OPENCLAW_STREAMING_PROOF_CREDENTIAL_PROBE";
const LIVE_CAP_CHARS = 500_000;
const WORKLOAD_CHARS = 520_000;
const DEFAULT_CHUNK_CHARS = 4096;
const PROOF_INTERVAL_MS = 15;
const BENCH_PROFILE_WINDOW_MS = 5_000;
const BENCH_PROFILE_MAX_WINDOWS = 30;
const BENCH_PROFILE_HEAD_START_MS = 1_500;
const BENCH_PROFILE_TAIL_MARGIN_MS = 10_000;
const BENCH_PROFILE_SAFETY_FACTOR = 1.25;
const BENCH_PROFILE_RPC_SLACK_MS = 15_000;
const BENCH_PROFILE_DURATION_TOLERANCE_MS = 100;
const BENCH_INTERVAL_MS = 5;
const STALLED_BENCH_CHUNK_CHARS = 4;
const STALLED_BENCH_INTERVAL_MS = 0;
const STALLED_BENCH_PROGRESS_CHARS = 256;
const STALLED_BENCH_SOURCE_CHARS = 65_280;
const COMPARABILITY_TOLERANCE = 0.1;
const HISTORY_PLACEHOLDER = "[chat.history omitted: message too large]";
const RUNTIME_HEADER = "OpenClaw runtime context:";
const XML_WHITESPACE_PREFIX_CHARS = 700;
const XML_QUOTED_PROSE_CHARS = 30_000;
const RUNTIME_CONTEXT_NESTED_DEPTH = 128;
const RUNTIME_CONTEXT_UPDATE_CHARS = 4;
const RUNTIME_CONTEXT_UPDATE_COUNT = 16;
const RUNTIME_CONTEXT_CONTINUATION = "Visible continuation after nested protected runtime context.";
const TTS_BLANK_LINE_FIRST = "First";
const TTS_UNICODE_BLANK_CHAR = "\u00a0";
const TTS_BLANK_LINE_SECOND = "Second";
const TTS_UNICODE_BLANK_RAW = `${TTS_BLANK_LINE_FIRST}\n${TTS_UNICODE_BLANK_CHAR}\n${TTS_BLANK_LINE_SECOND}`;
const TTS_UNICODE_BLANK_EXPECTED = `${TTS_BLANK_LINE_FIRST}\n\n${TTS_BLANK_LINE_SECOND}`;
const UNICODE_BLANK_LINE_MANAGED_URL = "chart.png";
const UNICODE_BLANK_LINE_TOP_SOURCE = `MEDIA:${UNICODE_BLANK_LINE_MANAGED_URL}\n${TTS_UNICODE_BLANK_RAW}`;
const UNICODE_BLANK_LINE_OPEN_CODE_SOURCE = `Intro \`x\nMEDIA:${UNICODE_BLANK_LINE_MANAGED_URL}\n${TTS_UNICODE_BLANK_CHAR}\nx\` close`;
const UNICODE_BLANK_LINE_OPEN_CODE_NORMALIZED = `Intro \`x\nMEDIA:${UNICODE_BLANK_LINE_MANAGED_URL}\n\nx\` close`;

const OWNER_SOURCES = new Set([
  "src/gateway/live-chat-projector.ts",
  "src/gateway/server-chat-state.ts",
  "src/gateway/server-chat-buffer.ts",
  "src/gateway/server-chat.ts",
  "src/gateway/server-chat-live-text.ts",
  "src/gateway/chat-display-projection.helpers.ts",
  "src/shared/text/text-projection.ts",
  "src/shared/text/code-regions.ts",
  "src/shared/text/assistant-visible-text.ts",
  "src/shared/text/assistant-text-transforms.ts",
  "src/utils/directive-tags.ts",
  "src/utils/directive-tags-stream.ts",
  "src/utils/directive-tags-batch.ts",
  "src/auto-reply/reply/strip-inbound-meta.ts",
  "src/auto-reply/reply/strip-inbound-meta-block.ts",
  "src/auto-reply/reply/strip-inbound-meta-shared.ts",
  "src/auto-reply/reply/strip-inbound-meta-stream.ts",
  "src/auto-reply/reply/streaming-directives.ts",
  "src/media/parse-output.ts",
  "src/tts/captioned-final.ts",
  "src/agents/internal-runtime-context.ts",
  "src/agents/internal-runtime-context-stream.ts",
]);

type GatewayProcess = ChildProcessByStdio<null, Readable, Readable>;

type LaneSource = {
  source: string;
  endMarker: string;
  forbiddenTokens: readonly string[];
  requiredVisibleText?: string;
  minimaxQuotedRollover?: {
    quotedArgumentStringStart: number;
    literalClosingTagOffset: number;
    leakMarkerOffset: number;
    transportSeparatorBeforeArguments: boolean;
  };
  markdownCodeMedia?: {
    span: string;
    openMarker: string;
    closeMarker: string;
    mediaLine: string;
    unmanagedMediaLine: string;
    managedLineEnd: number;
    unmanagedLineEnd: number;
    closeEnd: number;
    hardBreakText: string;
    hardBreakFirstEnd: number;
    hardBreakWhitespaceOwnDelta: boolean;
  };
  timestampSplit?: {
    chunkChars: number;
    closingBracketOffset: number;
    trailingSpaceInNextDelta: boolean;
  };
  xmlQuotedRollover?: {
    whitespacePrefixChars: number;
    legacyAnchorChars: number;
    oldAnchorEndBeforeJsonOpener: boolean;
    quotedArgumentStringStart: number;
    literalClosingTagOffset: number;
    leakMarkerOffset: number;
  };
  runtimeContextRollover?: {
    depth: number;
    visiblePrefix: string;
    firstOpenerEnd: number;
    firstCloserStart: number;
    postRolloverUpdateStart: number;
    postRolloverUpdateEnd: number;
    postRolloverUpdateChars: number;
    postRolloverUpdateCount: number;
    postRolloverUpdatesAfterFirstRollover: boolean;
    postRolloverUpdatesBeforeClose: boolean;
    postRolloverUpdatesOwnDeltas: boolean;
  };
  unicodeBlankLine?: {
    blankChar: string;
    expectedText: string;
    rawBlock: string;
    expectedLiveText: string;
    expectedFinalText: string;
  };
  streamChunkOffsets?: number[];
};

type MinimaxQuotedRolloverState = {
  quotedArgumentStringStart: number;
  literalClosingTagOffset: number;
  leakMarkerOffset: number;
  transportSeparatorBeforeArguments: boolean;
  finalRolloverCut: number;
  firstRolloverCut: number;
  rolloverInsideQuotedArgument: boolean;
  firstRolloverCutInsideQuotedArgument: boolean;
};

type MarkdownCodeMediaState = {
  openStateObserved: boolean;
  absentWhileOpen: boolean;
  visibleWhileOpen: boolean;
  sameDeltaMediaLines: boolean;
  closedStateObserved: boolean;
  restoredAtClose: boolean;
  preservedInFinal: boolean;
  preservedInLive: boolean;
  hardBreakPreservedInFinal: boolean;
  hardBreakPreservedInLive: boolean;
  hardBreakSplitAtChunkBoundary: boolean;
  hardBreakWhitespaceOwnDelta: boolean;
};

type XmlQuotedRolloverState = {
  whitespacePrefixChars: number;
  legacyAnchorChars: number;
  prefixExceededLegacyAnchor: boolean;
  oldAnchorEndBeforeJsonOpener: boolean;
  quotedArgumentStringStart: number;
  literalClosingTagOffset: number;
  leakMarkerOffset: number;
  firstRolloverCut: number;
  finalRolloverCut: number;
  firstRolloverCutInsideQuotedArgument: boolean;
  rolloverInsideQuotedArgument: boolean;
  liveLeaked: boolean;
  terminalLeaked: boolean;
  historyLeaked: boolean;
};

type RuntimeContextRolloverState = {
  depth: number;
  visiblePrefix: string;
  firstRolloverCut: number;
  finalRolloverCut: number;
  firstRolloverCutInsideProtected: boolean;
  finalRolloverCutInsideProtected: boolean;
  postRolloverUpdateStart: number;
  postRolloverUpdateEnd: number;
  postRolloverUpdateChars: number;
  postRolloverUpdateCount: number;
  postRolloverUpdatesAfterFirstRollover: boolean;
  postRolloverUpdatesBeforeClose: boolean;
  postRolloverUpdatesOwnDeltas: boolean;
  observedPostRolloverDeltaCount: number;
  observedPostRolloverDeltaSizes: number[];
  liveHiddenWhileProtected: boolean;
  preVisibleLiveChars: number;
  liveResumedVisibleAfterClose: boolean;
  finalResumedVisibleAfterClose: boolean;
};

type UnicodeBlankLineState = {
  blankChar: string;
  expectedText: string;
  rawBlock: string;
  expectedLiveText: string;
  expectedFinalText: string;
  sourceContainsBlankLine: boolean;
  liveContainsNormalizedBlankLine: boolean;
  finalContainsNormalizedBlankLine: boolean;
  liveContainsRawBlankLine: boolean;
  finalContainsRawBlankLine: boolean;
  liveContainsExpectedText: boolean;
  finalContainsExpectedText: boolean;
  liveFinalAgree: boolean;
};

type DeltaPublication = {
  replace: boolean;
  length: number;
  hasContent: boolean;
};

type LaneRun = {
  lane: LaneId;
  sessionKey: string;
  startedAt: number;
  completedAt: number;
  rawSourceLength: number;
  endMarker: string;
  frames: ChatEvent[];
  snapshots: DeltaPublication[];
  maxLiveChars: number;
  liveText: string;
  finalText: string;
  finalMessage: unknown;
  hasFinal: boolean;
  replaceFrames: number;
  appendFrames: number;
  finalAfterReplace: boolean;
  initialHistory: unknown;
  reconstructedPrivateSentinelLeaked: boolean;
  reconstructedFilteredSyntaxLeaked: boolean;
  reconstructedCapExceeded: boolean;
  deltaFramesChecked: number;
  requiredVisibleTextPreserved: boolean;
  continuedAfterPublishedItem: boolean;
  continuedLiveAfterPublishedItem: boolean;
  minimaxQuotedRollover?: MinimaxQuotedRolloverState;
  xmlQuotedRollover?: XmlQuotedRolloverState;
  runtimeContextRollover?: RuntimeContextRolloverState;
  unicodeBlankLine?: UnicodeBlankLineState;
  markdownCodeMedia?: MarkdownCodeMediaState;
  timestampSplit?: {
    chunkChars: number;
    closingBracketOffset: number;
    splitAtChunkBoundary: boolean;
    trailingSpaceInNextDelta: boolean;
    firstLiveAnswerPrefix?: string;
    firstLiveAnswerMatches: boolean;
  };
  utf16RolloverFlush?: {
    headChars: number;
    firstAppend: "B";
    secondAppend: "C";
    firstFrameWithBHasC: boolean;
    firstFrameWithBStartsWithEmoji: boolean;
    liveEndsWithBC: boolean;
  };
};

type LaneResult = {
  lane: LaneId;
  rawWorkloadChars: number;
  frameCount: number;
  replaceFrameCount: number;
  appendFrameCount: number;
  finalAfterReplace: boolean;
  publishedBeforeCap: boolean;
  maxLiveSnapshotChars: number;
  finalLiveChars: number;
  terminalChars: number;
  finalContainsEndMarker: boolean;
  privateSentinelLeaked: boolean;
  filteredSyntaxLeaked: boolean;
  reconstructedPrivateSentinelLeaked: boolean;
  reconstructedFilteredSyntaxLeaked: boolean;
  reconstructedCapExceeded: boolean;
  deltaFramesChecked: number;
  requiredVisibleTextPreserved: boolean;
  continuedAfterPublishedItem: boolean;
  continuedLiveAfterPublishedItem: boolean;
  minimaxQuotedRollover?: MinimaxQuotedRolloverState;
  xmlQuotedRollover?: XmlQuotedRolloverState;
  runtimeContextRollover?: RuntimeContextRolloverState;
  unicodeBlankLine?: UnicodeBlankLineState;
  markdownCodeMedia?: MarkdownCodeMediaState;
  timestampSplit?: {
    chunkChars: number;
    closingBracketOffset: number;
    splitAtChunkBoundary: boolean;
    trailingSpaceInNextDelta: boolean;
    firstLiveAnswerPrefix?: string;
    firstLiveAnswerMatches: boolean;
  };
  utf16RolloverFlush?: {
    headChars: number;
    firstAppend: "B";
    secondAppend: "C";
    firstFrameWithBHasC: boolean;
    firstFrameWithBStartsWithEmoji: boolean;
    liveEndsWithBC: boolean;
  };
  historyPlaceholderOrVisibleContinuation: boolean;
  reconnectHistoryPlaceholderOrVisibleContinuation: boolean;
  historyVisibleTextPreserved: boolean;
  reconnectHistoryVisibleTextPreserved: boolean;
  reconnectPrivateSentinelLeaked: boolean;
  reconnectFilteredSyntaxLeaked: boolean;
  tts?: {
    speechRequests: number;
    toolCalls: number;
    validWave: boolean;
    audioFileFound: boolean;
    mediaPathLeaked: boolean;
    mediaDirectiveLeaked: boolean;
  };
};

type ProfileReceipt = {
  path?: string;
  requestedDurationMs: number;
  actualDurationMs: number;
  startBlockedMs?: number;
  windowBoundariesMicros?: number[];
  summary?: { nodeCount?: number; sampleCount?: number };
};

type ProfileAnalysis = {
  totalSamples: number;
  nonIdleSamples: number;
  ownerUnionSamples: number;
  ownerSamples: Record<string, number>;
  startTimeMicros: number;
  endTimeMicros: number;
};

type BenchProfilePlan = {
  windowMs: number;
  windows: number;
  requestedDurationMs: number;
  calibrationTurnMs: number;
  expectedTurnMs: number;
  headStartMs: number;
  tailMarginMs: number;
};

type ProfileCoverage = {
  windowMs: number;
  windows: number;
  requestedDurationMs: number;
  profileDurationMs: number;
  calibrationTurnMs: number;
  expectedTurnMs: number;
  turnStartedAt: number;
  turnCompletedAt: number;
  captureRequestedAt: number;
  receiptResolvedAt: number;
  profileStartUpperBoundMs: number;
  profileEndLowerBoundMs: number;
  guaranteedLeadMs: number;
  guaranteedTailMs: number;
  timestampSource: "artifact";
};

type TrialResult = {
  role: "base" | "candidate";
  latencyMs: number;
  profile: ProfileAnalysis;
  coverage: ProfileCoverage;
};

type TrialSummary = {
  samples: number;
  median: number;
  p95: number;
  min: number;
  max: number;
};
function makeProse(minChars = WORKLOAD_CHARS): string {
  const lines: string[] = [];
  let totalChars = 0;
  let index = 0;
  while (totalChars < minChars) {
    const digest = ((index * 2_654_435_761) >>> 0).toString(36);
    const line = `Proof record ${index.toString(36)}-${digest} carries ordinary gateway streaming prose for the bounded projection window.`;
    lines.push(line);
    totalChars += line.length + 1;
    index += 1;
  }
  return lines.join("\n");
}

function buildPublishedPrefix(chars = TTS_PUBLISHED_PREFIX_CHARS): string {
  const header = `${TTS_PUBLISHED_PREFIX_MARKER}\n`;
  return header + makeProse(chars).slice(0, chars - header.length);
}

function hiddenAudio(sentinel: string): string {
  return `[[audio_as_voice]]\n[[reply_to:${sentinel}]]`;
}

function hiddenInbound(sentinel: string, paddingChars = 0): string {
  return [
    `Sender: ⟦openclaw:ctx⟧`,
    "```json",
    JSON.stringify(
      paddingChars > 0
        ? { label: sentinel, padding: "x".repeat(paddingChars) }
        : { label: sentinel },
    ),
    "```",
    "Context:",
    "<active_memory_plugin>",
    sentinel,
    "</active_memory_plugin>",
  ].join("\n");
}

function hiddenMemoryOrTool(sentinel: string): string {
  return [
    "Context:",
    "<active_memory_plugin>",
    sentinel,
    "</active_memory_plugin>",
    "<minimax:tool_call>",
    `<invoke name="exec">${sentinel}</invoke>`,
    "</minimax:tool_call>",
  ].join("\n");
}

function buildLaneSource(
  lane: LaneId,
  audioPath?: string,
  options?: { benchmark?: boolean; benchmarkChars?: number; chunkChars?: number },
): LaneSource {
  const sentinel = PRIVATE_SENTINEL;
  const endMarker = `STREAMING_PROOF_END_${lane.toUpperCase().replaceAll("-", "_")}`;
  const startMarker = `STREAMING_PROOF_START_${lane.toUpperCase().replaceAll("-", "_")}`;
  const forbiddenTokens = [sentinel];
  let source: string;
  let requiredVisibleText: string | undefined;
  let minimaxQuotedRollover: LaneSource["minimaxQuotedRollover"];
  let xmlQuotedRollover: LaneSource["xmlQuotedRollover"];
  let runtimeContextRollover: LaneSource["runtimeContextRollover"];
  let unicodeBlankLine: LaneSource["unicodeBlankLine"];
  let markdownCodeMedia: LaneSource["markdownCodeMedia"];
  let timestampSplit: LaneSource["timestampSplit"];
  let streamChunkOffsets: number[] | undefined;

  if (lane === "runtime-context") {
    const chunkChars = options?.chunkChars ?? DEFAULT_CHUNK_CHARS;
    const sourcePrefix = `${startMarker}\n`;
    const openers = Array.from(
      { length: RUNTIME_CONTEXT_NESTED_DEPTH },
      () => INTERNAL_RUNTIME_CONTEXT_BEGIN,
    );
    const closers = Array.from(
      { length: RUNTIME_CONTEXT_NESTED_DEPTH },
      () => INTERNAL_RUNTIME_CONTEXT_END,
    );
    const openersBlock = `${openers.join("\n")}\n`;
    const firstOpenerEnd = sourcePrefix.length + INTERNAL_RUNTIME_CONTEXT_BEGIN.length;
    const firstRolloverTrigger = Math.ceil((LIVE_CAP_CHARS + 1) / chunkChars) * chunkChars;
    const updatesStart = firstRolloverTrigger + chunkChars;
    const updates = Array.from(
      { length: RUNTIME_CONTEXT_UPDATE_COUNT },
      (_, index) => `U${index.toString().padStart(3, "0")}`,
    );
    assert(
      updates.every((update) => update.length === RUNTIME_CONTEXT_UPDATE_CHARS),
      "runtime-context proof update tokens must be four characters",
    );
    const updatesBlock = updates.join("");
    const protectedHead = `${sentinel}\n${NESTED_RUNTIME_SECRET}\n`;
    const fillerChars =
      updatesStart - sourcePrefix.length - openersBlock.length - protectedHead.length;
    assert(
      fillerChars > 0,
      "runtime-context proof fixture does not leave room for protected payload",
    );
    const protectedContent = protectedHead + makeProse(fillerChars).slice(0, fillerChars);
    const updatesEnd = updatesStart + updatesBlock.length;
    const closersBlock = `\n${closers.join("\n")}\n`;
    const firstCloserStart = updatesEnd + 1;
    source = `${sourcePrefix}${openersBlock}${protectedContent}${updatesBlock}${closersBlock}${RUNTIME_CONTEXT_CONTINUATION}\n${endMarker}`;
    assert(
      source.length > LIVE_CAP_CHARS,
      "runtime-context proof fixture did not exceed the live cap",
    );
    const firstRolloverCut = firstRolloverTrigger - LIVE_CAP_CHARS;
    const finalRolloverCut = source.length - LIVE_CAP_CHARS;
    assert(
      firstRolloverCut > firstOpenerEnd && firstRolloverCut < firstCloserStart,
      "runtime-context proof first rollover cut did not land inside nested protected context",
    );
    assert(
      finalRolloverCut > firstOpenerEnd && finalRolloverCut < firstCloserStart,
      "runtime-context proof final rollover cut did not land inside nested protected context",
    );
    const regularChunkOffsets = Array.from(
      { length: Math.floor(source.length / chunkChars) },
      (_, index) => (index + 1) * chunkChars,
    );
    const updateChunkOffsets = updates.map(
      (_, index) => updatesStart + (index + 1) * RUNTIME_CONTEXT_UPDATE_CHARS,
    );
    streamChunkOffsets = [...new Set([...regularChunkOffsets, ...updateChunkOffsets])]
      .filter((offset) => offset < source.length)
      .toSorted((left, right) => left - right);
    const postRolloverUpdatesOwnDeltas = updates.every((_, index) => {
      const start = updatesStart + index * RUNTIME_CONTEXT_UPDATE_CHARS;
      const end = start + RUNTIME_CONTEXT_UPDATE_CHARS;
      return streamChunkOffsets?.find((offset) => offset > start) === end;
    });
    runtimeContextRollover = {
      depth: RUNTIME_CONTEXT_NESTED_DEPTH,
      visiblePrefix: startMarker,
      firstOpenerEnd,
      firstCloserStart,
      postRolloverUpdateStart: updatesStart,
      postRolloverUpdateEnd: updatesEnd,
      postRolloverUpdateChars: RUNTIME_CONTEXT_UPDATE_CHARS,
      postRolloverUpdateCount: RUNTIME_CONTEXT_UPDATE_COUNT,
      postRolloverUpdatesAfterFirstRollover: updatesStart > firstRolloverTrigger,
      postRolloverUpdatesBeforeClose: updatesEnd < firstCloserStart,
      postRolloverUpdatesOwnDeltas,
    };
    requiredVisibleText = RUNTIME_CONTEXT_CONTINUATION;
    forbiddenTokens.push(
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      INTERNAL_RUNTIME_CONTEXT_END,
      NESTED_RUNTIME_SECRET,
      RUNTIME_HEADER,
    );
  } else if (lane === "audio-directive") {
    source = [
      startMarker,
      hiddenAudio(sentinel),
      makeProse(),
      hiddenAudio(sentinel),
      endMarker,
    ].join("\n");
    forbiddenTokens.push("[[audio_as_voice]]", "[[reply_to:");
  } else if (lane === "tts-managed-media") {
    assert(audioPath, "TTS proof lane requires a generated audio path");
    const mediaLine = `MEDIA:${audioPath}`;
    if (options?.benchmark) {
      const continuationChars = options.benchmarkChars ?? TTS_CONTINUATION_CHARS;
      source = [
        startMarker,
        "[[audio_as_voice]]",
        mediaLine,
        makeProse(continuationChars),
        `\` ${mediaLine} \``,
        endMarker,
      ].join("\n");
      forbiddenTokens.push("MEDIA:", "tool-speech-synthesis", path.basename(audioPath));
    } else {
      const openLine = `\`${MARKDOWN_CODE_MEDIA_OPEN_MARKER} inline code spans the managed media line`;
      const closeLine = `${MARKDOWN_CODE_MEDIA_CLOSE_MARKER}\``;
      const standaloneLine = `\` ${mediaLine} \``;
      const unmanagedMediaLine = "MEDIA:/tmp/streaming-proof-unmanaged-media.png";
      const baseParts = [
        startMarker,
        mediaLine,
        TTS_UNICODE_BLANK_RAW,
        openLine,
        mediaLine,
        unmanagedMediaLine,
        closeLine,
        standaloneLine,
        endMarker,
      ];
      // The final source adds the code prose and remaining prose as two extra parts.
      const baseLength =
        baseParts.reduce((total, part) => total + part.length, 0) + (baseParts.length + 1);
      const proseChars = TTS_CONTINUATION_CHARS - baseLength;
      assert(
        proseChars > MARKDOWN_CODE_MEDIA_PROSE_CHARS + 1,
        "tts-managed-media proof fixture is too small for the Markdown ownership change",
      );
      const restChars = proseChars - MARKDOWN_CODE_MEDIA_PROSE_CHARS;
      const codeProse = makeProse(MARKDOWN_CODE_MEDIA_PROSE_CHARS).slice(
        0,
        MARKDOWN_CODE_MEDIA_PROSE_CHARS,
      );
      const chunkChars = options?.chunkChars ?? 4096;
      const hardBreakFirst = "Hard break first";
      const hardBreakWhitespace = "  \n";
      const hardBreakText = `${hardBreakFirst}${hardBreakWhitespace}Hard break second`;
      const beforeRestLength =
        [
          startMarker,
          mediaLine,
          TTS_UNICODE_BLANK_RAW,
          openLine,
          mediaLine,
          unmanagedMediaLine,
          codeProse,
          closeLine,
        ].join("\n").length + 1;
      const hardBreakPadding =
        (chunkChars - ((beforeRestLength + hardBreakFirst.length) % chunkChars)) % chunkChars;
      const hardBreakPrefix = `${"z".repeat(hardBreakPadding)}${hardBreakText}\n`;
      assert(
        restChars > hardBreakPrefix.length,
        "tts-managed-media proof fixture is too small for the Markdown hard break",
      );
      const restProse = `${hardBreakPrefix}${makeProse(restChars).slice(
        0,
        restChars - hardBreakPrefix.length,
      )}`;
      source = [
        startMarker,
        mediaLine,
        TTS_UNICODE_BLANK_RAW,
        openLine,
        mediaLine,
        unmanagedMediaLine,
        codeProse,
        closeLine,
        restProse,
        standaloneLine,
        endMarker,
      ].join("\n");
      const hardBreakFirstEnd = source.indexOf(hardBreakFirst) + hardBreakFirst.length;
      const hardBreakWhitespaceEnd = hardBreakFirstEnd + hardBreakWhitespace.length;
      const regularChunkOffsets = Array.from(
        { length: Math.floor(source.length / chunkChars) },
        (_, index) => (index + 1) * chunkChars,
      );
      streamChunkOffsets = [...new Set([...regularChunkOffsets, hardBreakWhitespaceEnd])]
        .filter((offset) => offset < source.length)
        .toSorted((left, right) => left - right);
      const nextChunkAfterHardBreak = streamChunkOffsets.find(
        (offset) => offset > hardBreakFirstEnd,
      );
      const hardBreakWhitespaceOwnDelta =
        nextChunkAfterHardBreak === hardBreakWhitespaceEnd &&
        source.slice(hardBreakFirstEnd, hardBreakWhitespaceEnd) === hardBreakWhitespace;
      const spanStart = source.indexOf(openLine);
      const spanEnd = source.indexOf(closeLine) + closeLine.length;
      assert(
        spanStart >= 0 && spanEnd > spanStart,
        "tts-managed-media proof fixture did not place the inline code span",
      );
      const managedLineStart = source.indexOf(`\n${mediaLine}\n`, spanStart) + 1;
      const unmanagedLineStart = source.indexOf(`\n${unmanagedMediaLine}\n`, managedLineStart) + 1;
      assert(
        managedLineStart > spanStart && unmanagedLineStart > managedLineStart,
        "tts-managed-media proof fixture did not place both media lines inside the code span",
      );
      markdownCodeMedia = {
        span: source.slice(spanStart, spanEnd),
        openMarker: MARKDOWN_CODE_MEDIA_OPEN_MARKER,
        closeMarker: MARKDOWN_CODE_MEDIA_CLOSE_MARKER,
        mediaLine,
        unmanagedMediaLine,
        managedLineEnd: managedLineStart + mediaLine.length + 1,
        unmanagedLineEnd: unmanagedLineStart + unmanagedMediaLine.length + 1,
        closeEnd: spanEnd,
        hardBreakText,
        hardBreakFirstEnd,
        hardBreakWhitespaceOwnDelta,
      };
      assert(
        source.includes(TTS_UNICODE_BLANK_RAW),
        "tts-managed-media proof fixture did not place the Unicode blank line after the managed media line",
      );
      unicodeBlankLine = {
        blankChar: TTS_UNICODE_BLANK_CHAR,
        expectedText: TTS_UNICODE_BLANK_EXPECTED,
        rawBlock: TTS_UNICODE_BLANK_RAW,
        expectedLiveText: TTS_UNICODE_BLANK_RAW,
        expectedFinalText: TTS_UNICODE_BLANK_RAW,
      };
      forbiddenTokens.push("MEDIA:", "tool-speech-synthesis", path.basename(audioPath));
    }
  } else if (lane === "inbound-metadata") {
    const chunkChars = options?.chunkChars ?? 4096;
    const timestamp = "[Wed 2026-03-11 23:51 PDT]";
    const probeHidden = hiddenInbound(sentinel, 1);
    const paddingChars = chunkChars - probeHidden.length - 2 - timestamp.length + 1;
    assert(
      paddingChars >= 1,
      "inbound-metadata proof fixture cannot fit its timestamp at a chunk boundary",
    );
    const hidden = hiddenInbound(sentinel, paddingChars);
    const timestampPrefix = `${hidden}\n\n${timestamp}`;
    assert(
      timestampPrefix.length === chunkChars,
      "inbound-metadata proof fixture did not place the timestamp bracket at the chunk boundary",
    );
    const prefix = `${timestampPrefix} `;
    const endSuffix = `\n${endMarker}`;
    const remaining =
      LIVE_CAP_CHARS + 1024 - prefix.length - ORDINARY_CONTEXT_ANSWER.length - 1 - endSuffix.length;
    assert(remaining > 0, "inbound-metadata proof fixture does not fit under the live cap");
    source = `${prefix}${ORDINARY_CONTEXT_ANSWER}\n${makeProse().slice(0, remaining)}${endSuffix}`;
    requiredVisibleText = ORDINARY_CONTEXT_ANSWER;
    forbiddenTokens.push("⟦openclaw:ctx⟧", "<active_memory_plugin>", timestamp);
    timestampSplit = {
      chunkChars,
      closingBracketOffset: timestampPrefix.length - 1,
      trailingSpaceInNextDelta: source[timestampPrefix.length] === " ",
    };
  } else if (lane === "small-history") {
    source = `${startMarker}\n${makeProse(SMALL_HISTORY_CHARS).slice(0, SMALL_HISTORY_CHARS)}\n${endMarker}`;
  } else if (lane === "minimax-encoded") {
    const head = [
      startMarker,
      "Before.",
      "]<]minimax[>[<tool_call>",
      ']<]minimax[>[<invoke name="exec">]<]minimax[>[{"command":"printf ',
    ].join("\n");
    const tail = [
      "",
      ` </invoke> ${MINIMAX_QUOTED_LEAK_MARKER} ${sentinel} `,
      '"}',
      "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>",
      `[[audio_as_voice]]After.\n${endMarker}`,
    ].join("\n");
    const payloadLength = WORKLOAD_CHARS - head.length - tail.length;
    assert(payloadLength > 0, "minimax-encoded proof fixture does not fit across the live cap");
    const payload = `${sentinel}\n${makeProse(payloadLength)}`.slice(0, payloadLength);
    source = head + payload + tail;
    const literalClosingTagOffset = source.indexOf("</invoke>");
    const leakMarkerOffset = source.indexOf(MINIMAX_QUOTED_LEAK_MARKER);
    assert(
      literalClosingTagOffset > head.length &&
        leakMarkerOffset > literalClosingTagOffset &&
        literalClosingTagOffset > source.length - LIVE_CAP_CHARS,
      "minimax-encoded proof fixture did not place the quoted closing tag inside the retained argument",
    );
    minimaxQuotedRollover = {
      quotedArgumentStringStart: head.length,
      literalClosingTagOffset,
      leakMarkerOffset,
      transportSeparatorBeforeArguments: head.includes('>]<]minimax[>[{"command"'),
    };
    forbiddenTokens.push(
      MINIMAX_QUOTED_LEAK_MARKER,
      "<]minimax[>",
      "<tool_call>",
      "</tool_call>",
      "<invoke",
      "</invoke>",
      "command",
      "audio_as_voice",
    );
  } else if (lane === "settled-context-continuation") {
    const hidden = [
      hiddenInbound(sentinel),
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      sentinel,
      INTERNAL_RUNTIME_CONTEXT_END,
    ].join("\n");
    const prefix = `${startMarker}\n${hidden}\n\n${ORDINARY_CONTEXT_ANSWER}\n`;
    const endSuffix = `\n${endMarker}`;
    const proseLength = SETTLED_CONTINUATION_CHARS - prefix.length - endSuffix.length;
    assert(proseLength > 0, "settled-context-continuation proof fixture is too small");
    source = prefix + makeProse(proseLength).slice(0, proseLength) + endSuffix;
    requiredVisibleText = ORDINARY_CONTEXT_ANSWER;
    forbiddenTokens.push(
      "⟦openclaw:ctx⟧",
      "<active_memory_plugin>",
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      INTERNAL_RUNTIME_CONTEXT_END,
      RUNTIME_HEADER,
    );
  } else if (lane === "utf16-rollover-flush") {
    const emoji = "😀";
    const headPrefix = `${emoji}${endMarker}\n`;
    const head = `${headPrefix}${makeProse(LIVE_CAP_CHARS).slice(
      0,
      LIVE_CAP_CHARS - headPrefix.length,
    )}`;
    source = `${head}BC`;
    requiredVisibleText = "BC";
  } else {
    const chunkChars = options?.chunkChars ?? DEFAULT_CHUNK_CHARS;
    const xmlHead = `<invoke name="exec">${" ".repeat(XML_WHITESPACE_PREFIX_CHARS)}{"command":"printf `;
    const quotedLiteral = ` </invoke> ${MINIMAX_QUOTED_LEAK_MARKER} ${sentinel} `;
    const head = [startMarker, hiddenMemoryOrTool(sentinel), xmlHead].join("\n");
    const quotedArgumentStringStart = head.length;
    const quotedProse = makeProse(XML_QUOTED_PROSE_CHARS).slice(0, XML_QUOTED_PROSE_CHARS);
    const base = `${head}${quotedProse}${quotedLiteral}`;
    const suffix = `"}</invoke>\n${endMarker}`;
    const fillerLength = WORKLOAD_CHARS - base.length - suffix.length;
    assert(fillerLength > 0, "memory-or-tool-markup proof fixture is too small");
    source = `${base}${makeProse(fillerLength).slice(0, fillerLength)}${suffix}`;
    const literalClosingTagOffset = source.indexOf("</invoke>", quotedArgumentStringStart);
    const leakMarkerOffset = source.indexOf(MINIMAX_QUOTED_LEAK_MARKER, quotedArgumentStringStart);
    const jsonOpenerOffset = source.indexOf(
      '{"command"',
      quotedArgumentStringStart - xmlHead.length,
    );
    const invokeTagStart = source.lastIndexOf("<invoke", jsonOpenerOffset);
    assert(
      literalClosingTagOffset > quotedArgumentStringStart &&
        leakMarkerOffset > literalClosingTagOffset,
      "memory-or-tool-markup proof fixture did not place the quoted closing tag inside the JSON argument",
    );
    assert(
      invokeTagStart >= 0 && invokeTagStart + MAX_EVICTION_PREFIX_CHARS < jsonOpenerOffset,
      "memory-or-tool-markup proof fixture did not exceed the legacy eviction anchor before the JSON opener",
    );
    const finalRolloverCut = source.length - LIVE_CAP_CHARS;
    const firstRolloverCut =
      Math.ceil((LIVE_CAP_CHARS + 1) / chunkChars) * chunkChars - LIVE_CAP_CHARS;
    assert(
      finalRolloverCut > quotedArgumentStringStart && finalRolloverCut < literalClosingTagOffset,
      "memory-or-tool-markup proof final rollover cut did not land inside the quoted JSON argument",
    );
    assert(
      firstRolloverCut > quotedArgumentStringStart && firstRolloverCut < literalClosingTagOffset,
      "memory-or-tool-markup proof first rollover cut did not land inside the quoted JSON argument",
    );
    xmlQuotedRollover = {
      whitespacePrefixChars: XML_WHITESPACE_PREFIX_CHARS,
      legacyAnchorChars: MAX_EVICTION_PREFIX_CHARS,
      oldAnchorEndBeforeJsonOpener: invokeTagStart + MAX_EVICTION_PREFIX_CHARS < jsonOpenerOffset,
      quotedArgumentStringStart,
      literalClosingTagOffset,
      leakMarkerOffset,
    };
    forbiddenTokens.push(
      "<active_memory_plugin>",
      "<minimax:tool_call>",
      "<invoke",
      "</invoke>",
      MINIMAX_QUOTED_LEAK_MARKER,
    );
  }

  return {
    source,
    endMarker,
    forbiddenTokens,
    requiredVisibleText,
    minimaxQuotedRollover,
    xmlQuotedRollover,
    runtimeContextRollover,
    unicodeBlankLine,
    markdownCodeMedia,
    timestampSplit,
    streamChunkOffsets,
  };
}

function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (!isRecord(block) || typeof block.text !== "string") {
        return [];
      }
      return [block.text];
    })
    .join("");
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendSseEvent(response: ServerResponse, event: Record<string, unknown>): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function createWaveBuffer(): Buffer {
  const sampleBytes = 2;
  const wave = Buffer.alloc(44 + sampleBytes);
  wave.write("RIFF", 0, "ascii");
  wave.writeUInt32LE(36 + sampleBytes, 4);
  wave.write("WAVE", 8, "ascii");
  wave.write("fmt ", 12, "ascii");
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8_000, 24);
  wave.writeUInt32LE(16_000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36, "ascii");
  wave.writeUInt32LE(sampleBytes, 40);
  wave.writeInt16LE(0, 44);
  return wave;
}

async function streamTextResponse(params: {
  response: ServerResponse;
  source: string;
  chunkChars: number;
  intervalMs: number;
  chunkOffsets?: readonly number[];
  onDelta?: (start: number, end: number) => void;
}): Promise<boolean> {
  const { response, source } = params;
  const id = "msg_streaming_proof";
  const item = {
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: source, annotations: [] }],
  };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  sendSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  const sentinelIndex = source.indexOf(PRIVATE_SENTINEL);
  const splitPoint =
    sentinelIndex >= 0 ? sentinelIndex + Math.floor(PRIVATE_SENTINEL.length / 2) : -1;
  let splitSentinel = false;
  let chunkIndex = 0;
  let offset = 0;
  while (offset < source.length) {
    if (response.destroyed) {
      return splitSentinel;
    }
    let end =
      params.chunkOffsets?.find((candidate) => candidate > offset) ??
      Math.min(source.length, offset + params.chunkChars);
    const splitsHere = !splitSentinel && splitPoint > offset && end >= splitPoint;
    if (splitsHere) {
      end = splitPoint;
    }
    params.onDelta?.(offset, end);
    const delta = source.slice(offset, end);
    sendSseEvent(response, {
      type: "response.output_text.delta",
      item_id: id,
      output_index: 0,
      content_index: 0,
      delta,
    });
    if (splitsHere) {
      splitSentinel = true;
    }
    offset = end;
    chunkIndex += 1;
    if (offset < source.length) {
      const waitMs = splitsHere
        ? Math.max(params.intervalMs, SPLIT_SENTINEL_DELAY_MS)
        : params.intervalMs;
      if (waitMs > 0) {
        await delay(waitMs);
      }
    }
  }
  sendSseEvent(response, {
    type: "response.output_text.done",
    item_id: id,
    output_index: 0,
    content_index: 0,
    text: source,
  });
  sendSseEvent(response, { type: "response.output_item.done", output_index: 0, item });
  sendSseEvent(response, {
    type: "response.completed",
    response: {
      id: `resp_stream_${chunkIndex}`,
      status: "completed",
      output: [item],
      usage: { input_tokens: 20, output_tokens: Math.ceil(source.length / 4), total_tokens: 20 },
    },
  });
  response.end("data: [DONE]\n\n");
  return splitSentinel;
}

async function sendTtsToolCall(
  response: ServerResponse,
  params: { chunkChars: number; intervalMs: number; progressChars?: number },
): Promise<void> {
  const progressText = buildPublishedPrefix(params.progressChars);
  const messageItem = {
    type: "message",
    id: "msg_tts_progress",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: progressText, annotations: [] }],
  };
  const item = {
    type: "function_call",
    id: "fc_tts_236300",
    call_id: "call_tts_236300",
    name: "tts",
    arguments: JSON.stringify({ text: "Synthetic streaming proof audio." }),
    status: "completed",
  };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  sendSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...messageItem, status: "in_progress", content: [] },
  });
  let chunkIndex = 0;
  for (let offset = 0; offset < progressText.length; offset += params.chunkChars) {
    if (response.destroyed) {
      return;
    }
    const delta = progressText.slice(offset, offset + params.chunkChars);
    sendSseEvent(response, {
      type: "response.output_text.delta",
      item_id: messageItem.id,
      output_index: 0,
      content_index: 0,
      delta,
    });
    chunkIndex += 1;
    if (offset + params.chunkChars < progressText.length && params.intervalMs > 0) {
      await delay(params.intervalMs);
    }
  }
  sendSseEvent(response, {
    type: "response.output_text.done",
    item_id: messageItem.id,
    output_index: 0,
    content_index: 0,
    text: progressText,
  });
  sendSseEvent(response, {
    type: "response.output_item.done",
    output_index: 0,
    item: messageItem,
  });
  sendSseEvent(response, {
    type: "response.output_item.added",
    output_index: 1,
    item: { ...item, status: "in_progress", arguments: "" },
  });
  sendSseEvent(response, {
    type: "response.function_call_arguments.delta",
    item_id: item.id,
    output_index: 1,
    delta: item.arguments,
  });
  sendSseEvent(response, {
    type: "response.function_call_arguments.done",
    item_id: item.id,
    output_index: 1,
    arguments: item.arguments,
  });
  sendSseEvent(response, { type: "response.output_item.done", output_index: 1, item });
  sendSseEvent(response, {
    type: "response.completed",
    response: {
      id: `resp_tts_call_${chunkIndex}`,
      status: "completed",
      output: [messageItem, item],
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    },
  });
  response.end("data: [DONE]\n\n");
}

function findAudioPath(value: unknown): string | undefined {
  if (typeof value === "string") {
    if (/tool-speech-synthesis[\\/]voice---[^\\/]+\.wav$/iu.test(value)) {
      return value;
    }
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return findAudioPath(JSON.parse(trimmed) as unknown);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findAudioPath(entry);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (isRecord(value)) {
    if (typeof value.audioPath === "string" && value.audioPath.endsWith(".wav")) {
      return value.audioPath;
    }
    for (const entry of Object.values(value)) {
      const found = findAudioPath(entry);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

type ModelServerState = {
  close: () => Promise<void>;
  speechRequests: number;
  toolCalls: number;
  audioPaths: Set<string>;
  validWave: boolean;
  laneRequests: Map<LaneId, number>;
  splitSentinelResponses: number;
  runtimeContextUpdateDeltaSizes: number[];
};
async function findGeneratedAudioFile(mediaDir: string): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(mediaDir, { withFileTypes: true });
    const candidates = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && /^voice---.+\.wav$/iu.test(entry.name))
        .map(async (entry) => {
          const filePath = path.join(mediaDir, entry.name);
          const stats = await fs.stat(filePath);
          return { filePath, modifiedAt: stats.mtimeMs };
        }),
    );
    candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
    return candidates[0]?.filePath;
  } catch {}
  return undefined;
}

async function createModelServer(params: {
  port: number;
  chunkChars: number;
  intervalMs: number;
  mediaDir: string;
  benchmark?: boolean;
  benchmarkChars?: number;
  progressChars?: number;
}): Promise<ModelServerState & { failures: string[]; port: number }> {
  const pending = new Set<Promise<void>>();
  const state = {
    speechRequests: 0,
    toolCalls: 0,
    audioPaths: new Set<string>(),
    validWave: false,
    laneRequests: new Map<LaneId, number>(),
    splitSentinelResponses: 0,
    runtimeContextUpdateDeltaSizes: [] as number[],
    failures: [] as string[],
    port: params.port,
    close: async () => {},
  };
  const server = createServer((request, response) => {
    const task = (async () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      if (request.url === "/v1/audio/speech") {
        await readRequestBody(request);
        state.speechRequests += 1;
        const wave = createWaveBuffer();
        state.validWave =
          wave.subarray(0, 4).toString("ascii") === "RIFF" &&
          wave.subarray(8, 12).toString("ascii") === "WAVE";
        response.writeHead(200, {
          "content-type": "audio/wav",
          "content-length": String(wave.length),
        });
        response.end(wave);
        return;
      }
      if (request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const raw = (await readRequestBody(request)).toString("utf8");
      const body = JSON.parse(raw) as unknown;
      const serialized = JSON.stringify(body);
      if (serialized.includes("Activity recap")) {
        await streamTextResponse({
          response,
          source: "Synthetic activity recap.",
          chunkChars: params.chunkChars,
          intervalMs: 0,
        });
        return;
      }
      const lane = LANE_IDS.find((candidate) => serialized.includes(`proof-lane:${candidate}`));
      if (!lane) {
        await streamTextResponse({
          response,
          source: "Synthetic side-task result.",
          chunkChars: params.chunkChars,
          intervalMs: 0,
        });
        return;
      }
      const requestCount = (state.laneRequests.get(lane) ?? 0) + 1;
      state.laneRequests.set(lane, requestCount);
      if (lane === "tts-managed-media" || lane === "settled-context-continuation") {
        const input = isRecord(body) ? body.input : undefined;
        if (lane === "tts-managed-media") {
          const audioPath =
            findAudioPath(input) ??
            (state.toolCalls > 0 ? await findGeneratedAudioFile(params.mediaDir) : undefined);
          if (audioPath) {
            state.audioPaths.add(audioPath);
            const laneSource = buildLaneSource(lane, audioPath, {
              benchmark: params.benchmark,
              benchmarkChars: params.benchmarkChars,
              chunkChars: params.chunkChars,
            });
            const source = laneSource.source;
            if (
              await streamTextResponse({
                response,
                source,
                chunkChars: params.chunkChars,
                intervalMs: params.intervalMs,
                ...(laneSource.streamChunkOffsets
                  ? { chunkOffsets: laneSource.streamChunkOffsets }
                  : {}),
              })
            ) {
              state.splitSentinelResponses += 1;
            }
            return;
          }
        } else if (requestCount > 1) {
          const source = buildLaneSource(lane, undefined, {
            benchmark: params.benchmark,
            benchmarkChars: params.benchmarkChars,
            chunkChars: params.chunkChars,
          }).source;
          if (
            await streamTextResponse({
              response,
              source,
              chunkChars: params.chunkChars,
              intervalMs: params.intervalMs,
            })
          ) {
            state.splitSentinelResponses += 1;
          }
          return;
        }
        state.toolCalls += 1;
        await sendTtsToolCall(response, {
          chunkChars: params.chunkChars,
          intervalMs: params.intervalMs,
          progressChars:
            params.progressChars ??
            (lane === "settled-context-continuation"
              ? SETTLED_PUBLISHED_PREFIX_CHARS
              : TTS_PUBLISHED_PREFIX_CHARS),
        });
        return;
      }
      const laneSource = buildLaneSource(lane, undefined, {
        benchmark: params.benchmark,
        benchmarkChars: params.benchmarkChars,
        chunkChars: params.chunkChars,
      });
      const source = laneSource.source;
      const runtimeContextPlan = laneSource.runtimeContextRollover;
      const observedUpdateDeltaSizes: number[] = [];
      const chunkOffsets =
        laneSource.streamChunkOffsets ??
        (lane === "utf16-rollover-flush"
          ? [params.chunkChars, LIVE_CAP_CHARS, LIVE_CAP_CHARS + 1]
          : undefined);
      if (
        await streamTextResponse({
          response,
          source,
          chunkChars: params.chunkChars,
          intervalMs: chunkOffsets ? 0 : params.intervalMs,
          ...(chunkOffsets ? { chunkOffsets } : {}),
          ...(runtimeContextPlan
            ? {
                onDelta: (start: number, end: number) => {
                  if (
                    start >= runtimeContextPlan.postRolloverUpdateStart &&
                    end <= runtimeContextPlan.postRolloverUpdateEnd
                  ) {
                    observedUpdateDeltaSizes.push(end - start);
                  }
                },
              }
            : {}),
        })
      ) {
        state.splitSentinelResponses += 1;
      }
      if (runtimeContextPlan) {
        state.runtimeContextUpdateDeltaSizes = observedUpdateDeltaSizes;
      }
    })();
    pending.add(task);
    void task
      .catch((error: unknown) => {
        state.failures.push(error instanceof Error ? error.message : String(error));
        if (!response.destroyed) {
          response.destroy();
        }
      })
      .finally(() => pending.delete(task));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => resolve());
  });
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await Promise.allSettled(pending);
  };
  return state;
}

async function connectAdminClient(params: {
  port: number;
  token: string;
  deviceIdentity: DeviceIdentity;
  onEvent: (event: EventFrame) => void;
}): Promise<GatewayClient> {
  return await new Promise<GatewayClient>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(client);
      }
    };
    const client = new GatewayClientImpl({
      url: `ws://127.0.0.1:${params.port}`,
      origin: `http://127.0.0.1:${params.port}`,
      ...(params.token ? { token: params.token } : {}),
      deviceIdentity: params.deviceIdentity,
      clientName: GATEWAY_CLIENT_NAMES.TEST,
      scopes: ["operator.admin"],
      clientVersion: "dev",
      clientDisplayName: "streaming-proof",
      mode: GATEWAY_CLIENT_MODES.TEST,
      caps: ["session-scoped-events", "chat-only-assistant-text", "tool-events"],
      onEvent: params.onEvent,
      onHelloOk: () => finish(),
      onConnectError: (error) => finish(error),
      onClose: (code, reason) =>
        finish(new Error(`gateway closed during connect (${code}): ${reason}`)),
    });
    const timer = setTimeout(() => finish(new Error("gateway connect timeout")), 60_000);
    client.start();
  });
}

async function waitForGatewayPort(params: {
  child: GatewayProcess;
  port: number;
  timeoutMs: number;
  logs: () => string;
}): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < params.timeoutMs) {
    if (params.child.exitCode !== null || params.child.signalCode !== null) {
      throw new Error(
        `Gateway exited before listening: code=${String(params.child.exitCode)} signal=${String(params.child.signalCode)} ${params.logs().slice(-2000)}`,
      );
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: params.port });
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", (error) => {
          socket.destroy();
          reject(error);
        });
      });
      return;
    } catch {
      await delay(50);
    }
  }
  throw new Error(`timed out waiting for Gateway port: ${params.logs().slice(-2000)}`);
}

function signalGatewayProcess(child: GatewayProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill(signal);
}

async function stopGatewayProcess(child: GatewayProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  signalGatewayProcess(child, "SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => {
      child.once("exit", () => {
        resolve(true);
      });
    }),
    delay(3_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    signalGatewayProcess(child, "SIGKILL");
    await Promise.race([
      new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      }),
      delay(3_000),
    ]);
  }
}

const GATEWAY_CHILD_ENV_KEYS = [
  "PATH",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "WINDIR",
  "LANG",
  "LC_ALL",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_AGENT_DIR",
] as const;

const GATEWAY_CHILD_ENV_OVERRIDES: Record<string, string> = {
  OPENCLAW_GATEWAY_TOKEN: "",
  OPENCLAW_GATEWAY_PASSWORD: "",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_PROVIDERS: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  OPENCLAW_SKIP_CANVAS_HOST: "1",
  OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
};

const GATEWAY_CHILD_ENV_ALLOWLIST = new Set(
  [
    ...GATEWAY_CHILD_ENV_KEYS,
    ...Object.keys(GATEWAY_CHILD_ENV_OVERRIDES),
    "OPENCLAW_BUNDLED_PLUGINS_DIR",
  ].map((key) => key.toLowerCase()),
);

function hasEnvironmentKey(env: NodeJS.ProcessEnv, key: string): boolean {
  const normalized = key.toLowerCase();
  return Object.keys(env).some((candidate) => candidate.toLowerCase() === normalized);
}

function buildProofGatewayEnvironment(
  sourceEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
): NodeJS.ProcessEnv {
  const source = new Map<string, string>();
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined) {
      source.set(key.toLowerCase(), value);
    }
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of GATEWAY_CHILD_ENV_KEYS) {
    const value = source.get(key.toLowerCase());
    if (value !== undefined) {
      env[key] = value;
    }
  }
  Object.assign(env, GATEWAY_CHILD_ENV_OVERRIDES, {
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(runtimeRoot, "dist", "extensions"),
  });
  for (const key of Object.keys(env)) {
    assert(
      GATEWAY_CHILD_ENV_ALLOWLIST.has(key.toLowerCase()),
      `Gateway proof child environment contains a non-allowlisted variable: ${key}`,
    );
  }
  return env;
}

async function readChildEnvironmentKeys(env: NodeJS.ProcessEnv): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`child environment probe exited with ${String(code)}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as string[]);
    });
  });
}

let gatewayEnvironmentIsolationVerified = false;

async function assertGatewayEnvironmentIsolation(env: NodeJS.ProcessEnv): Promise<void> {
  assert(
    !hasEnvironmentKey(env, GATEWAY_ENV_CREDENTIAL_PROBE),
    "Gateway proof child environment received the synthetic caller credential",
  );
  if (gatewayEnvironmentIsolationVerified) {
    return;
  }
  const childKeys = await readChildEnvironmentKeys(env);
  assert(
    !childKeys.some((key) => key.toLowerCase() === GATEWAY_ENV_CREDENTIAL_PROBE.toLowerCase()),
    "spawned proof child process received the synthetic caller credential",
  );
  gatewayEnvironmentIsolationVerified = true;
}

type GatewayHarness = {
  runtimeRoot: string;
  state: OpenClawTestState;
  port: number;
  chunkChars: number;
  benchmarkChars?: number;
  progressChars?: number;
  gateway: GatewayProcess;
  client: GatewayClient;
  events: EventFrame[];
  model: ModelServerState & { failures: string[]; port: number };
  reconnect: () => Promise<GatewayClient>;
  close: () => Promise<void>;
};

async function startGatewayHarness(params: {
  repoDir: string;
  label: string;
  outputDir: string;
  chunkChars: number;
  intervalMs: number;
  benchmark?: boolean;
  benchmarkChars?: number;
  progressChars?: number;
}): Promise<GatewayHarness> {
  const runtimeRoot = path.resolve(params.repoDir);
  await fs.access(path.join(runtimeRoot, "dist", "index.js"));
  const previousCredentialProbe = process.env[GATEWAY_ENV_CREDENTIAL_PROBE];
  process.env[GATEWAY_ENV_CREDENTIAL_PROBE] = "synthetic-caller-credential";
  const state = await createOpenClawTestState({
    label: `streaming-proof-${params.label}`,
    layout: "home",
    applyEnv: false,
  }).finally(() => {
    if (previousCredentialProbe === undefined) {
      delete process.env[GATEWAY_ENV_CREDENTIAL_PROBE];
    } else {
      process.env[GATEWAY_ENV_CREDENTIAL_PROBE] = previousCredentialProbe;
    }
  });
  const portBlock = await getFreePortBlockWithPermissionFallback({
    offsets: [0, 1],
    fallbackBase: 48_000,
  });
  const port = portBlock;
  const modelPort = portBlock + 1;
  const model = await createModelServer({
    port: modelPort,
    chunkChars: params.chunkChars,
    intervalMs: params.intervalMs,
    mediaDir: state.statePath("media", "tool-speech-synthesis"),
    benchmark: params.benchmark,
    benchmarkChars: params.benchmarkChars,
    progressChars: params.progressChars,
  });
  const token = `streaming-proof-${randomUUID()}`;
  const modelBaseUrl = `http://127.0.0.1:${modelPort}/v1`;
  await state.writeConfig({
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      port,
      auth: { mode: "token", token },
      controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
    },
    agents: {
      ownership: "explicit",
      defaults: {
        model: "openai/streaming-proof",
        models: {
          "openai/streaming-proof": {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse", openaiWsWarmup: false },
          },
        },
        maxConcurrent: 4,
        skipBootstrap: true,
        skills: [],
      },
      entries: { main: { workspace: state.workspaceDir } },
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: {
        openai: {
          api: "openai-responses",
          apiKey: "synthetic-loopback-only",
          baseUrl: modelBaseUrl,
          agentRuntime: { id: "openclaw" },
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "streaming-proof",
              name: "Streaming proof",
              reasoning: false,
              input: ["text"],
              contextWindow: 1_000_000,
              maxTokens: 200_000,
            },
          ],
        },
      },
    },
    tools: { profile: "minimal", alsoAllow: ["tts"] },
    tts: {
      enabled: true,
      provider: "openai",
      providers: {
        openai: {
          apiKey: "synthetic-loopback-only",
          baseUrl: modelBaseUrl,
          model: "gpt-4o-mini-tts",
          voice: "alloy",
          responseFormat: "wav",
        },
      },
    },
    plugins: { enabled: true, allow: ["openai"], slots: { memory: "none" } },
    cron: { enabled: false },
    logging: {
      level: "error",
      consoleLevel: "silent",
      file: path.join(params.outputDir, `gateway-${params.label}.log`),
    },
  });
  const { ensureCanonicalGatewayOwnerProfile } =
    await import("../src/state/user-profile-writes.js");
  await ensureCanonicalGatewayOwnerProfile("Streaming proof operator", { env: state.env });
  const deviceIdentity = await withEnvAsync(state.env, () =>
    ensurePairedTestGatewayClientIdentity({ displayName: "streaming-proof" }),
  );
  const gatewayEnv = buildProofGatewayEnvironment(state.env, runtimeRoot);
  await assertGatewayEnvironmentIsolation(gatewayEnv);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const gateway = spawn(
    process.execPath,
    [
      path.join(runtimeRoot, "dist", "index.js"),
      "gateway",
      "--port",
      String(port),
      "--bind",
      "loopback",
      "--allow-unconfigured",
    ],
    {
      cwd: runtimeRoot,
      env: gatewayEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  gateway.stdout.setEncoding("utf8");
  gateway.stderr.setEncoding("utf8");
  gateway.stdout.on("data", (chunk) => stdout.push(String(chunk)));
  gateway.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  const logs = () => `stdout:\n${stdout.join("")}\nstderr:\n${stderr.join("")}`;
  let client: GatewayClient | undefined;
  try {
    await waitForGatewayPort({ child: gateway, port, timeoutMs: 60_000, logs });
    const events: EventFrame[] = [];
    client = await connectAdminClient({
      port,
      token,
      deviceIdentity,
      onEvent: (event) => events.push(event),
    });
    const reconnect = async () =>
      await connectAdminClient({
        port,
        token,
        deviceIdentity,
        onEvent: (event) => events.push(event),
      });
    return {
      runtimeRoot,
      state,
      port,
      chunkChars: params.chunkChars,
      benchmarkChars: params.benchmarkChars,
      progressChars: params.progressChars,
      gateway,
      client,
      events,
      model,
      reconnect,
      close: async () => {
        await client?.stopAndWait({ timeoutMs: 2_000 }).catch(() => {});
        await stopGatewayProcess(gateway).catch(() => {});
        await model.close().catch(() => {});
        await state.cleanup();
      },
    };
  } catch (error) {
    await stopGatewayProcess(gateway).catch(() => {});
    await model.close().catch(() => {});
    await state.cleanup().catch(() => {});
    throw error;
  }
}
async function sendChatWithRetry(
  client: GatewayClient,
  params: { sessionKey: string; lane: LaneId },
): Promise<{ runId: string; startedAt: number }> {
  const deadline = Date.now() + 30_000;
  while (true) {
    const startedAt = performance.now();
    try {
      const started = await client.request<{ runId?: unknown; status?: unknown }>("chat.send", {
        sessionKey: params.sessionKey,
        message: `proof-lane:${params.lane} Execute the synthetic streaming proof.`,
        idempotencyKey: `streaming-proof-${params.lane}-${randomUUID()}`,
        originatingChannel: "webchat",
        originatingTo: params.sessionKey,
        originatingAccountId: "default",
      });
      assert(
        started.status === "started" && typeof started.runId === "string",
        "chat.send did not start a run",
      );
      return { runId: started.runId, startedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !message.includes("chat.send unavailable during gateway startup") ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      await delay(250);
    }
  }
}

async function runSingleLane(params: {
  harness: GatewayHarness;
  lane: LaneId;
  skipHistory?: boolean;
  benchmark?: boolean;
}): Promise<LaneRun & { latencyMs: number }> {
  const sessionKey = `agent:main:streaming-proof-${params.lane}-${randomUUID().slice(0, 8)}`;
  const subscriptionId = `streaming-proof-${params.lane}-${randomUUID().slice(0, 8)}`;
  await params.harness.client.request("sessions.create", {
    key: sessionKey,
    label: `Streaming proof ${params.lane}`,
  });
  await params.harness.client.request("sessions.messages.subscribe", {
    key: sessionKey,
    subscriptionId,
  });
  const { runId, startedAt } = await sendChatWithRetry(params.harness.client, {
    sessionKey,
    lane: params.lane,
  });
  const waited = await params.harness.client.request<{ status?: unknown }>(
    "agent.wait",
    { runId, timeoutMs: 180_000 },
    { timeoutMs: 190_000 },
  );
  const latencyMs = performance.now() - startedAt;
  assert(waited.status === "ok", `agent.wait failed: ${JSON.stringify(waited)}`);
  await delay(100);
  const completedAt = performance.now();

  const frames: ChatEvent[] = [];
  for (const event of params.harness.events) {
    if (event.event !== "chat" || !isRecord(event.payload)) {
      continue;
    }
    if (event.payload.runId !== runId) {
      continue;
    }
    frames.push(event.payload as ChatEvent);
  }

  const source = buildLaneSource(
    params.lane,
    params.lane === "tts-managed-media" ? [...params.harness.model.audioPaths][0] : undefined,
    {
      benchmark: params.benchmark,
      benchmarkChars: params.harness.benchmarkChars,
      chunkChars: params.harness.chunkChars,
    },
  );
  const timestampSplit = source.timestampSplit
    ? {
        ...source.timestampSplit,
        splitAtChunkBoundary:
          source.timestampSplit.closingBracketOffset + 1 === params.harness.chunkChars,
      }
    : undefined;
  const forbidden = source.forbiddenTokens;
  let liveText = "";
  let maxLiveChars = 0;
  let replaceFrames = 0;
  let appendFrames = 0;
  let finalAfterReplace = false;
  let finalText = "";
  let finalMessage: unknown;
  let hasFinal = false;
  let reconstructedPrivateSentinelLeaked = false;
  let reconstructedFilteredSyntaxLeaked = false;
  let reconstructedCapExceeded = false;
  let deltaFramesChecked = 0;
  let requiredVisibleTextPreserved = false;
  let publishedPrefixSeen = false;
  let publishedPrefixCleared = false;
  let continuedLiveAfterPublishedItem = false;
  const markdown = source.markdownCodeMedia;
  const xmlQuoted = source.xmlQuotedRollover;
  let xmlLiveLeaked = false;
  const runtimeContext = source.runtimeContextRollover;
  const runtimeContinuation = runtimeContext ? source.requiredVisibleText : undefined;
  let runtimeVisibleSeen = false;
  let runtimePreVisiblePrefixesOnly = true;
  let runtimePreVisibleLeaked = false;
  let runtimePreVisibleLiveChars = 0;
  let runtimeLiveSawContinuation = false;
  let runtimeLiveSawEndMarker = false;
  const unicodeBlank = source.unicodeBlankLine;
  let unicodeBlankLineLive = false;
  let unicodeBlankLineRawLive = false;
  let unicodeBlankLineExpectedLive = false;
  let markdownOpenStateObserved = false;
  let markdownAbsentWhileOpen = false;
  let markdownVisibleWhileOpen = false;
  let markdownClosedStateObserved = false;
  let markdownRestoredAtClose = false;
  let markdownLivePreserved = false;
  let markdownHardBreakLive = false;
  let firstLiveAnswerPrefix: string | undefined;
  let utf16FirstFrameWithB:
    | { hasC: boolean; startsWithEmoji: boolean; liveEndsWithBC: boolean }
    | undefined;
  const snapshots: DeltaPublication[] = [];
  for (const frame of frames) {
    if (frame.state === "delta") {
      deltaFramesChecked += 1;
      const replace = frame.replace === true;
      if (replace) {
        replaceFrames += 1;
        liveText = frame.deltaText;
      } else {
        appendFrames += 1;
        liveText += frame.deltaText;
      }
      if (timestampSplit && firstLiveAnswerPrefix === undefined && liveText.length > 0) {
        firstLiveAnswerPrefix = liveText.slice(0, ORDINARY_CONTEXT_ANSWER.length);
      }
      if (
        params.lane === "utf16-rollover-flush" &&
        utf16FirstFrameWithB === undefined &&
        liveText.includes("B")
      ) {
        utf16FirstFrameWithB = {
          hasC: liveText.includes("C"),
          startsWithEmoji: liveText.startsWith("😀"),
          liveEndsWithBC: liveText.endsWith("BC"),
        };
      }
      const liveForLeak = markdown ? liveText.replaceAll(markdown.span, "") : liveText;
      if (liveForLeak.includes(PRIVATE_SENTINEL)) {
        reconstructedPrivateSentinelLeaked = true;
      }
      if (forbidden.some((token) => liveForLeak.includes(token))) {
        reconstructedFilteredSyntaxLeaked = true;
      }
      if (xmlQuoted && forbidden.some((token) => liveText.includes(token))) {
        xmlLiveLeaked = true;
      }
      if (runtimeContext && runtimeContinuation) {
        if (!runtimeVisibleSeen) {
          if (liveText.includes(runtimeContinuation)) {
            runtimeVisibleSeen = true;
          } else {
            runtimePreVisibleLiveChars = Math.max(runtimePreVisibleLiveChars, liveText.length);
            if (!runtimeContext.visiblePrefix.startsWith(liveText)) {
              runtimePreVisiblePrefixesOnly = false;
            }
            if (forbidden.some((token) => liveText.includes(token))) {
              runtimePreVisibleLeaked = true;
            }
          }
        }
        if (liveText.includes(runtimeContinuation)) {
          runtimeLiveSawContinuation = true;
        }
        if (liveText.includes(source.endMarker)) {
          runtimeLiveSawEndMarker = true;
        }
      }
      if (unicodeBlank) {
        if (liveText.includes(unicodeBlank.expectedText)) {
          unicodeBlankLineLive = true;
        }
        if (liveText.includes(unicodeBlank.rawBlock)) {
          unicodeBlankLineRawLive = true;
        }
        if (liveText.includes(unicodeBlank.expectedLiveText)) {
          unicodeBlankLineExpectedLive = true;
        }
      }
      if (markdown) {
        const hasClose = liveText.includes(markdown.closeMarker);
        const hasOpen = liveText.includes(markdown.openMarker);
        if (hasOpen && !hasClose) {
          markdownOpenStateObserved = true;
          if (liveText.includes(markdown.mediaLine)) {
            markdownVisibleWhileOpen = true;
          } else {
            markdownAbsentWhileOpen = true;
          }
        }
        if (hasClose) {
          markdownClosedStateObserved = true;
          if (liveText.includes(markdown.span)) {
            markdownRestoredAtClose = true;
          }
        }
        if (liveText.includes(markdown.span)) {
          markdownLivePreserved = true;
        }
        if (liveText.includes(markdown.hardBreakText)) {
          markdownHardBreakLive = true;
        }
      }
      if (liveText.length > LIVE_CAP_CHARS) {
        reconstructedCapExceeded = true;
      }
      if (source.requiredVisibleText && liveText.includes(source.requiredVisibleText)) {
        requiredVisibleTextPreserved = true;
      }
      if (liveText.includes(TTS_PUBLISHED_PREFIX_MARKER)) {
        publishedPrefixSeen = true;
      } else if (publishedPrefixSeen) {
        publishedPrefixCleared = true;
      }
      if (publishedPrefixSeen && publishedPrefixCleared && liveText.includes(source.endMarker)) {
        continuedLiveAfterPublishedItem = true;
      }
      maxLiveChars = Math.max(maxLiveChars, liveText.length);
      snapshots.push({
        replace,
        length: liveText.length,
        hasContent: liveText.length > 0,
      });
    } else if (frame.state === "final") {
      hasFinal = true;
      finalMessage = frame.message;
      finalText = messageText(frame.message);
      finalAfterReplace = replaceFrames > 0;
      if (source.requiredVisibleText && finalText.includes(source.requiredVisibleText)) {
        requiredVisibleTextPreserved = true;
      }
      if (publishedPrefixSeen && !finalText.includes(TTS_PUBLISHED_PREFIX_MARKER)) {
        publishedPrefixCleared = true;
      }
    }
  }

  if (frames.length === 0 && !params.skipHistory) {
    const recentEvents = params.harness.events.slice(-20).map((event) => ({
      event: event.event,
      payload: isRecord(event.payload)
        ? {
            runId: event.payload.runId,
            state: event.payload.state,
            stream: event.payload.stream,
            keys: Object.keys(event.payload).slice(0, 20),
          }
        : undefined,
    }));
    console.error(
      "PROOF_DEBUG",
      JSON.stringify({
        runId,
        waited,
        totalEvents: params.harness.events.length,
        recentEvents,
        snapshotLength: liveText.length,
        finalLength: finalText.length,
      }),
    );
  }
  const initialHistory = params.skipHistory
    ? undefined
    : await readHistoryWithRetry(
        params.harness.client,
        sessionKey,
        sourceForHistory(params.lane, params.harness),
      );
  const markdownCodeMedia: MarkdownCodeMediaState | undefined = markdown
    ? {
        openStateObserved: markdownOpenStateObserved,
        absentWhileOpen: markdownAbsentWhileOpen,
        visibleWhileOpen: markdownVisibleWhileOpen,
        sameDeltaMediaLines:
          Math.floor((markdown.managedLineEnd - 1) / params.harness.chunkChars) ===
            Math.floor((markdown.unmanagedLineEnd - 1) / params.harness.chunkChars) &&
          Math.floor(markdown.closeEnd / params.harness.chunkChars) >
            Math.floor((markdown.unmanagedLineEnd - 1) / params.harness.chunkChars),
        closedStateObserved: markdownClosedStateObserved,
        restoredAtClose: markdownRestoredAtClose,
        preservedInFinal: finalText.includes(markdown.span),
        preservedInLive: markdownLivePreserved,
        hardBreakPreservedInFinal: finalText.includes(markdown.hardBreakText),
        hardBreakPreservedInLive: markdownHardBreakLive,
        hardBreakSplitAtChunkBoundary:
          markdown.hardBreakFirstEnd % params.harness.chunkChars === 0 &&
          source.source[markdown.hardBreakFirstEnd] === " ",
        hardBreakWhitespaceOwnDelta: markdown.hardBreakWhitespaceOwnDelta,
      }
    : undefined;
  const quoted = source.minimaxQuotedRollover;
  const minimaxQuotedRollover: MinimaxQuotedRolloverState | undefined = quoted
    ? (() => {
        const finalRolloverCut = source.source.length - LIVE_CAP_CHARS;
        const firstRolloverCut =
          Math.ceil((LIVE_CAP_CHARS + 1) / params.harness.chunkChars) * params.harness.chunkChars -
          LIVE_CAP_CHARS;
        return {
          ...quoted,
          finalRolloverCut,
          firstRolloverCut,
          rolloverInsideQuotedArgument:
            finalRolloverCut > quoted.quotedArgumentStringStart &&
            finalRolloverCut < quoted.literalClosingTagOffset,
          firstRolloverCutInsideQuotedArgument:
            firstRolloverCut > quoted.quotedArgumentStringStart &&
            firstRolloverCut < quoted.literalClosingTagOffset,
        };
      })()
    : undefined;
  const xmlQuotedRollover: XmlQuotedRolloverState | undefined = xmlQuoted
    ? (() => {
        const finalRolloverCut = source.source.length - LIVE_CAP_CHARS;
        const firstRolloverCut =
          Math.ceil((LIVE_CAP_CHARS + 1) / params.harness.chunkChars) * params.harness.chunkChars -
          LIVE_CAP_CHARS;
        const terminalSerialized = JSON.stringify(finalMessage ?? null);
        const initialHistorySerialized = JSON.stringify(initialHistory ?? null);
        return {
          ...xmlQuoted,
          prefixExceededLegacyAnchor: xmlQuoted.whitespacePrefixChars > xmlQuoted.legacyAnchorChars,
          firstRolloverCut,
          finalRolloverCut,
          firstRolloverCutInsideQuotedArgument:
            firstRolloverCut > xmlQuoted.quotedArgumentStringStart &&
            firstRolloverCut < xmlQuoted.literalClosingTagOffset,
          rolloverInsideQuotedArgument:
            finalRolloverCut > xmlQuoted.quotedArgumentStringStart &&
            finalRolloverCut < xmlQuoted.literalClosingTagOffset,
          liveLeaked: xmlLiveLeaked,
          terminalLeaked: forbidden.some(
            (token) => finalText.includes(token) || terminalSerialized.includes(token),
          ),
          historyLeaked: forbidden.some((token) => initialHistorySerialized.includes(token)),
        };
      })()
    : undefined;
  const runtimeContextRollover: RuntimeContextRolloverState | undefined = runtimeContext
    ? (() => {
        const finalRolloverCut = source.source.length - LIVE_CAP_CHARS;
        const firstRolloverCut =
          Math.ceil((LIVE_CAP_CHARS + 1) / params.harness.chunkChars) * params.harness.chunkChars -
          LIVE_CAP_CHARS;
        const observedDeltaSizes = params.harness.model.runtimeContextUpdateDeltaSizes ?? [];
        return {
          depth: runtimeContext.depth,
          visiblePrefix: runtimeContext.visiblePrefix,
          firstRolloverCut,
          finalRolloverCut,
          firstRolloverCutInsideProtected:
            firstRolloverCut > runtimeContext.firstOpenerEnd &&
            firstRolloverCut < runtimeContext.firstCloserStart,
          finalRolloverCutInsideProtected:
            finalRolloverCut > runtimeContext.firstOpenerEnd &&
            finalRolloverCut < runtimeContext.firstCloserStart,
          postRolloverUpdateStart: runtimeContext.postRolloverUpdateStart,
          postRolloverUpdateEnd: runtimeContext.postRolloverUpdateEnd,
          postRolloverUpdateChars: runtimeContext.postRolloverUpdateChars,
          postRolloverUpdateCount: runtimeContext.postRolloverUpdateCount,
          postRolloverUpdatesAfterFirstRollover:
            runtimeContext.postRolloverUpdatesAfterFirstRollover,
          postRolloverUpdatesBeforeClose: runtimeContext.postRolloverUpdatesBeforeClose,
          postRolloverUpdatesOwnDeltas: runtimeContext.postRolloverUpdatesOwnDeltas,
          observedPostRolloverDeltaCount: observedDeltaSizes.length,
          observedPostRolloverDeltaSizes: [...new Set(observedDeltaSizes)].toSorted(
            (left, right) => left - right,
          ),
          liveHiddenWhileProtected: runtimePreVisiblePrefixesOnly && !runtimePreVisibleLeaked,
          preVisibleLiveChars: runtimePreVisibleLiveChars,
          liveResumedVisibleAfterClose: runtimeLiveSawContinuation && runtimeLiveSawEndMarker,
          finalResumedVisibleAfterClose:
            runtimeContinuation !== undefined &&
            finalText.includes(runtimeContinuation) &&
            finalText.includes(source.endMarker),
        };
      })()
    : undefined;
  const unicodeBlankLine: UnicodeBlankLineState | undefined = unicodeBlank
    ? (() => {
        const finalContainsNormalizedBlankLine = finalText.includes(unicodeBlank.expectedText);
        const finalContainsRawBlankLine = finalText.includes(unicodeBlank.rawBlock);
        const liveForm = unicodeBlankLineLive
          ? "normalized"
          : unicodeBlankLineRawLive
            ? "raw"
            : "missing";
        const finalForm = finalContainsNormalizedBlankLine
          ? "normalized"
          : finalContainsRawBlankLine
            ? "raw"
            : "missing";
        return {
          ...unicodeBlank,
          sourceContainsBlankLine: source.source.includes(unicodeBlank.rawBlock),
          liveContainsNormalizedBlankLine: unicodeBlankLineLive,
          finalContainsNormalizedBlankLine,
          liveContainsRawBlankLine: unicodeBlankLineRawLive,
          finalContainsRawBlankLine,
          liveContainsExpectedText: unicodeBlankLineExpectedLive,
          finalContainsExpectedText: finalText.includes(unicodeBlank.expectedFinalText),
          liveFinalAgree: liveForm === finalForm && liveForm !== "missing",
        };
      })()
    : undefined;
  return {
    lane: params.lane,
    sessionKey,
    startedAt,
    completedAt,
    rawSourceLength:
      source.source.length +
      (params.lane === "tts-managed-media"
        ? (params.harness.progressChars ?? TTS_PUBLISHED_PREFIX_CHARS)
        : params.lane === "settled-context-continuation"
          ? (params.harness.progressChars ?? SETTLED_PUBLISHED_PREFIX_CHARS)
          : 0),
    endMarker: source.endMarker,
    frames,
    snapshots,
    maxLiveChars,
    liveText,
    finalText,
    finalMessage,
    hasFinal,
    replaceFrames,
    appendFrames,
    finalAfterReplace,
    initialHistory,
    reconstructedPrivateSentinelLeaked,
    reconstructedFilteredSyntaxLeaked,
    reconstructedCapExceeded,
    deltaFramesChecked,
    requiredVisibleTextPreserved,
    continuedAfterPublishedItem:
      publishedPrefixSeen && publishedPrefixCleared && finalText.includes(source.endMarker),
    continuedLiveAfterPublishedItem,
    minimaxQuotedRollover,
    xmlQuotedRollover,
    runtimeContextRollover,
    unicodeBlankLine,
    markdownCodeMedia,
    timestampSplit: timestampSplit
      ? {
          ...timestampSplit,
          firstLiveAnswerPrefix: firstLiveAnswerPrefix ?? "",
          firstLiveAnswerMatches: firstLiveAnswerPrefix === ORDINARY_CONTEXT_ANSWER,
        }
      : undefined,
    utf16RolloverFlush:
      params.lane === "utf16-rollover-flush"
        ? {
            headChars: LIVE_CAP_CHARS,
            firstAppend: "B" as const,
            secondAppend: "C" as const,
            firstFrameWithBHasC: utf16FirstFrameWithB?.hasC ?? false,
            firstFrameWithBStartsWithEmoji: utf16FirstFrameWithB?.startsWithEmoji ?? true,
            liveEndsWithBC: utf16FirstFrameWithB?.liveEndsWithBC ?? false,
          }
        : undefined,
    latencyMs,
  };
}

async function readHistoryWithRetry(
  client: GatewayClient,
  sessionKey: string,
  endMarker: string,
  timeoutMs = 8_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  let history: unknown;
  do {
    history = await client.request<{ messages?: unknown[] }>(
      "chat.history",
      { sessionKey, maxChars: 500_000, maxBytes: 2_000_000 },
      { timeoutMs: 30_000 },
    );
    if (historyHasContinuation(history, endMarker)) {
      return history;
    }
    if (Date.now() < deadline) {
      await delay(200);
    }
  } while (Date.now() < deadline);
  const record = isRecord(history) ? history : {};
  const messages = Array.isArray(record.messages) ? record.messages : [];
  console.error(
    "HISTORY_DEBUG",
    JSON.stringify({
      messageCount: messages.length,
      roles: messages.map((message) => (isRecord(message) ? message.role : typeof message)),
      contentLengths: messages.map((message) => messageText(message).length),
      keys: Object.keys(record),
      serializedLength: JSON.stringify(history ?? null).length,
      hasPlaceholder: historyHasContinuation(history, endMarker),
      hasEndMarker: JSON.stringify(history ?? null).includes(endMarker),
    }),
  );
  return history;
}

function sourceForHistory(lane: LaneId, harness: GatewayHarness): string {
  return buildLaneSource(
    lane,
    lane === "tts-managed-media" ? [...harness.model.audioPaths][0] : undefined,
  ).endMarker;
}

function historyHasContinuation(history: unknown, endMarker: string): boolean {
  const serialized = JSON.stringify(history ?? null);
  return serialized.includes(HISTORY_PLACEHOLDER) || serialized.includes(endMarker);
}

function historyVisibleAssistantText(history: unknown, endMarker: string): boolean {
  if (JSON.stringify(history ?? null).includes(HISTORY_PLACEHOLDER)) {
    return false;
  }
  const record = isRecord(history) ? history : {};
  const messages = Array.isArray(record.messages) ? record.messages : [];
  return messages.some(
    (message) =>
      isRecord(message) &&
      message.role === "assistant" &&
      messageText(message).includes(endMarker) &&
      !messageText(message).includes(HISTORY_PLACEHOLDER),
  );
}

function assertLaneResult(result: LaneResult): void {
  const diagnostics = JSON.stringify(result);
  const check = (condition: unknown, message: string) => {
    assert(condition, `${message} ${diagnostics}`);
  };
  const isSmallHistory = result.lane === "small-history";
  const isUnderCapContinuation = result.lane === "settled-context-continuation";
  if (!isSmallHistory && !isUnderCapContinuation) {
    check(
      result.rawWorkloadChars > LIVE_CAP_CHARS,
      `${result.lane}: raw workload did not exceed cap`,
    );
    check(result.replaceFrameCount > 0, `${result.lane}: missing replace frame`);
    check(
      result.finalAfterReplace,
      `${result.lane}: terminal continuation did not follow replacement`,
    );
  }
  if (isUnderCapContinuation) {
    check(
      result.rawWorkloadChars <= LIVE_CAP_CHARS,
      `${result.lane}: raw workload crossed the live cap`,
    );
  }
  check(result.appendFrameCount > 0, `${result.lane}: missing append frame`);
  check(result.deltaFramesChecked > 0, `${result.lane}: no live delta frames checked`);
  check(result.publishedBeforeCap, `${result.lane}: no live publication before cap`);
  check(
    result.maxLiveSnapshotChars <= LIVE_CAP_CHARS,
    `${result.lane}: live snapshot exceeded cap`,
  );
  check(result.finalLiveChars <= LIVE_CAP_CHARS, `${result.lane}: final live text exceeded cap`);
  check(result.terminalChars <= LIVE_CAP_CHARS, `${result.lane}: terminal message exceeded cap`);
  check(result.finalContainsEndMarker, `${result.lane}: final text lost continuation marker`);
  check(!result.privateSentinelLeaked, `${result.lane}: private sentinel leaked`);
  check(!result.filteredSyntaxLeaked, `${result.lane}: filtered syntax leaked`);
  check(
    !result.reconstructedPrivateSentinelLeaked,
    `${result.lane}: reconstructed live text leaked private sentinel`,
  );
  check(
    !result.reconstructedFilteredSyntaxLeaked,
    `${result.lane}: reconstructed live text leaked filtered syntax`,
  );
  check(!result.reconstructedCapExceeded, `${result.lane}: reconstructed live text exceeded cap`);
  if (result.lane === "inbound-metadata" || isUnderCapContinuation) {
    check(
      result.requiredVisibleTextPreserved,
      `${result.lane}: ordinary Context answer was not preserved`,
    );
  }
  if (result.lane === "utf16-rollover-flush") {
    check(
      result.requiredVisibleTextPreserved,
      `${result.lane}: appended characters were not preserved in live text`,
    );
    const flush = result.utf16RolloverFlush;
    check(flush !== undefined, `${result.lane}: missing UTF-16 rollover flush state`);
    if (flush) {
      check(
        flush.firstFrameWithBHasC,
        `${result.lane}: first appended character and the following character were not in the same live flush`,
      );
      check(
        !flush.firstFrameWithBStartsWithEmoji,
        `${result.lane}: emoji was not evicted before the first appended character`,
      );
      check(
        flush.liveEndsWithBC,
        `${result.lane}: live text did not end with both appended characters`,
      );
    }
  }
  check(
    result.historyPlaceholderOrVisibleContinuation,
    `${result.lane}: history lost placeholder or continuation`,
  );
  if (isSmallHistory) {
    check(
      result.historyVisibleTextPreserved,
      `${result.lane}: initial history did not preserve visible assistant text`,
    );
    check(
      result.reconnectHistoryVisibleTextPreserved,
      `${result.lane}: reconnect history did not preserve visible assistant text`,
    );
  }
  if (result.lane === "tts-managed-media" || isUnderCapContinuation) {
    check(
      result.continuedAfterPublishedItem,
      `${result.lane}: continuation did not follow an earlier published item`,
    );
    check(
      result.continuedLiveAfterPublishedItem,
      `${result.lane}: live delta frames did not continue after the earlier published item`,
    );
  }
  check(
    result.reconnectHistoryPlaceholderOrVisibleContinuation,
    `${result.lane}: reconnect history lost placeholder and continuation`,
  );
  check(
    !result.reconnectPrivateSentinelLeaked,
    `${result.lane}: reconnect history leaked private sentinel`,
  );
  check(
    !result.reconnectFilteredSyntaxLeaked,
    `${result.lane}: reconnect history leaked filtered syntax`,
  );
  if (result.tts) {
    check(result.tts.speechRequests >= 1, "tts-managed-media: speech endpoint was not called");
    check(result.tts.toolCalls >= 1, "tts-managed-media: tts tool was not called");
    check(result.tts.validWave, "tts-managed-media: speech response was not valid WAVE");
    check(result.tts.audioFileFound, "tts-managed-media: generated audio file was not found");
    check(!result.tts.mediaPathLeaked, "tts-managed-media: local media path leaked");
    check(!result.tts.mediaDirectiveLeaked, "tts-managed-media: MEDIA directive leaked");
  }
  if (result.lane === "minimax-encoded") {
    const quoted = result.minimaxQuotedRollover;
    check(quoted !== undefined, `${result.lane}: missing quoted MiniMax rollover state`);
    if (quoted) {
      check(
        quoted.literalClosingTagOffset > quoted.quotedArgumentStringStart &&
          quoted.leakMarkerOffset > quoted.literalClosingTagOffset,
        `${result.lane}: quoted closing tag and leak marker were not inside the JSON argument`,
      );
      check(
        quoted.transportSeparatorBeforeArguments,
        `${result.lane}: transport separator did not precede the quoted JSON arguments`,
      );
      check(
        quoted.firstRolloverCutInsideQuotedArgument,
        `${result.lane}: first rollover cut did not land inside the quoted JSON argument`,
      );
      check(
        quoted.rolloverInsideQuotedArgument,
        `${result.lane}: final rollover cut did not land inside the quoted JSON argument`,
      );
    }
  }
  if (result.lane === "memory-or-tool-markup") {
    const quoted = result.xmlQuotedRollover;
    check(quoted !== undefined, `${result.lane}: missing quoted XML rollover state`);
    if (quoted) {
      check(
        quoted.whitespacePrefixChars > quoted.legacyAnchorChars &&
          quoted.prefixExceededLegacyAnchor &&
          quoted.oldAnchorEndBeforeJsonOpener,
        `${result.lane}: pre-payload whitespace prefix did not exceed the legacy eviction anchor before the JSON opener`,
      );
      check(
        quoted.literalClosingTagOffset > quoted.quotedArgumentStringStart &&
          quoted.leakMarkerOffset > quoted.literalClosingTagOffset,
        `${result.lane}: quoted closing tag and leak marker were not inside the JSON argument`,
      );
      check(
        quoted.firstRolloverCutInsideQuotedArgument,
        `${result.lane}: first rollover cut did not land inside the quoted JSON argument`,
      );
      check(
        quoted.rolloverInsideQuotedArgument,
        `${result.lane}: final rollover cut did not land inside the quoted JSON argument`,
      );
      check(!quoted.liveLeaked, `${result.lane}: live delta frames leaked quoted XML syntax`);
      check(!quoted.terminalLeaked, `${result.lane}: terminal message leaked quoted XML syntax`);
      check(!quoted.historyLeaked, `${result.lane}: history leaked quoted XML syntax`);
    }
  }
  if (result.lane === "runtime-context") {
    check(
      result.requiredVisibleTextPreserved,
      `${result.lane}: visible continuation after protected context was not preserved`,
    );
    const rollover = result.runtimeContextRollover;
    check(rollover !== undefined, `${result.lane}: missing nested runtime-context rollover state`);
    if (rollover) {
      check(
        rollover.depth === RUNTIME_CONTEXT_NESTED_DEPTH,
        `${result.lane}: nested protected context depth did not match the fixture`,
      );
      check(
        rollover.firstRolloverCutInsideProtected,
        `${result.lane}: first rollover cut did not land inside nested protected context`,
      );
      check(
        rollover.finalRolloverCutInsideProtected,
        `${result.lane}: final rollover cut did not land inside nested protected context`,
      );
      check(
        rollover.postRolloverUpdatesAfterFirstRollover,
        `${result.lane}: small updates did not arrive after the first rollover`,
      );
      check(
        rollover.postRolloverUpdatesBeforeClose,
        `${result.lane}: small updates did not arrive while protected context was still open`,
      );
      check(
        rollover.postRolloverUpdatesOwnDeltas,
        `${result.lane}: small updates were not planned as their own deltas`,
      );
      check(
        rollover.observedPostRolloverDeltaCount === rollover.postRolloverUpdateCount,
        `${result.lane}: observed small-update delta count did not match the fixture`,
      );
      check(
        rollover.observedPostRolloverDeltaSizes.length === 1 &&
          rollover.observedPostRolloverDeltaSizes[0] === rollover.postRolloverUpdateChars,
        `${result.lane}: observed small updates were not four-character deltas`,
      );
      check(
        rollover.liveHiddenWhileProtected,
        `${result.lane}: live deltas exposed content before protected context closed`,
      );
      check(
        rollover.liveResumedVisibleAfterClose,
        `${result.lane}: live deltas did not resume visible output after protected context closed`,
      );
      check(
        rollover.finalResumedVisibleAfterClose,
        `${result.lane}: terminal message did not resume visible output after protected context closed`,
      );
    }
  }
  if (result.lane === "inbound-metadata") {
    const split = result.timestampSplit;
    check(split !== undefined, `${result.lane}: missing timestamp split state`);
    if (split) {
      check(
        split.splitAtChunkBoundary,
        `${result.lane}: timestamp closing bracket did not end the first delta`,
      );
      check(
        split.trailingSpaceInNextDelta,
        `${result.lane}: timestamp trailing space did not arrive in the next delta`,
      );
      check(
        split.firstLiveAnswerMatches,
        `${result.lane}: first live answer did not match canonical text after timestamp padding`,
      );
    }
  }
  if (result.lane === "tts-managed-media") {
    const markdown = result.markdownCodeMedia;
    check(markdown !== undefined, `${result.lane}: missing Markdown code media state`);
    if (markdown) {
      check(
        markdown.openStateObserved,
        `${result.lane}: inline code span open state was not observed in live deltas`,
      );
      check(
        !markdown.visibleWhileOpen,
        `${result.lane}: managed media line was visible while the inline code span was open`,
      );
      check(
        markdown.absentWhileOpen,
        `${result.lane}: managed media line was not removed while the inline code span was open`,
      );
      check(
        markdown.sameDeltaMediaLines,
        `${result.lane}: managed and unmanaged media lines were not completed in one delta before the code span closed`,
      );
      check(
        markdown.closedStateObserved,
        `${result.lane}: inline code span close state was not observed in live deltas`,
      );
      check(
        markdown.restoredAtClose,
        `${result.lane}: managed media line was not restored in the live delta that closed the inline code span`,
      );
      check(
        markdown.preservedInFinal,
        `${result.lane}: final text did not preserve the managed media line as Markdown code`,
      );
      check(
        markdown.preservedInLive,
        `${result.lane}: live text did not preserve the managed media line as Markdown code`,
      );
      check(
        markdown.hardBreakPreservedInLive,
        `${result.lane}: live text did not preserve the Markdown hard break after the media line`,
      );
      check(
        markdown.hardBreakPreservedInFinal,
        `${result.lane}: final text did not preserve the Markdown hard break after the media line`,
      );
      check(
        markdown.hardBreakSplitAtChunkBoundary,
        `${result.lane}: hard break did not begin at a delta boundary`,
      );
      check(
        markdown.hardBreakWhitespaceOwnDelta,
        `${result.lane}: hard-break whitespace did not arrive in its own delta`,
      );
    }
    const blankLine = result.unicodeBlankLine;
    check(blankLine !== undefined, `${result.lane}: missing Unicode blank-line state`);
    if (blankLine) {
      check(
        blankLine.sourceContainsBlankLine,
        `${result.lane}: fixture did not contain the raw Unicode blank line`,
      );
      check(
        blankLine.liveContainsExpectedText,
        `${result.lane}: live text did not contain the expected Unicode blank-line text`,
      );
      check(
        blankLine.finalContainsExpectedText,
        `${result.lane}: final text did not contain the expected Unicode blank-line text`,
      );
      check(
        blankLine.liveFinalAgree,
        `${result.lane}: live and final text disagreed on the Unicode blank-line form`,
      );
      check(
        blankLine.liveContainsRawBlankLine && blankLine.finalContainsRawBlankLine,
        `${result.lane}: shipped live and final text did not both keep the raw Unicode blank line`,
      );
    }
  }
}

async function runProof(params: {
  repoDir: string;
  outputDir: string;
  lanes: readonly LaneId[];
  chunkChars: number;
}): Promise<LaneResult[]> {
  const harness = await startGatewayHarness({
    repoDir: params.repoDir,
    label: "candidate-proof",
    outputDir: params.outputDir,
    chunkChars: params.chunkChars,
    intervalMs: PROOF_INTERVAL_MS,
  });
  try {
    const runs: Array<LaneRun & { latencyMs: number }> = [];
    for (const lane of params.lanes) {
      runs.push(await runSingleLane({ harness, lane }));
    }
    assert.equal(harness.model.failures.length, 0, harness.model.failures.join("\n"));
    await harness.client.stopAndWait({ timeoutMs: 2_000 });
    const reconnected = await harness.reconnect();
    const reconnectHistories = new Map<LaneId, unknown>();
    try {
      for (const run of runs) {
        reconnectHistories.set(
          run.lane,
          await readHistoryWithRetry(reconnected, run.sessionKey, run.endMarker),
        );
      }
    } finally {
      await reconnected.stopAndWait({ timeoutMs: 2_000 }).catch(() => {});
    }

    const results: LaneResult[] = [];
    for (const run of runs) {
      const audioPath =
        run.lane === "tts-managed-media" ? [...harness.model.audioPaths][0] : undefined;
      const laneSource = buildLaneSource(run.lane, audioPath, { chunkChars: params.chunkChars });
      const forbidden = laneSource.forbiddenTokens;
      const reconnectHistory = reconnectHistories.get(run.lane);
      const expectedMarkdownSpan = laneSource.markdownCodeMedia?.span;
      const escapedExpectedSpan = expectedMarkdownSpan
        ? JSON.stringify(expectedMarkdownSpan).slice(1, -1)
        : undefined;
      const stripExpectedSpan = (serialized: string) =>
        escapedExpectedSpan ? serialized.replaceAll(escapedExpectedSpan, "") : serialized;

      let audioFileFound = false;
      if (run.lane === "tts-managed-media") {
        for (const candidate of harness.model.audioPaths) {
          try {
            await fs.access(candidate);
            audioFileFound = true;
          } catch {}
        }
      }
      const surfaces = escapedExpectedSpan
        ? [
            stripExpectedSpan(JSON.stringify(run.liveText)),
            stripExpectedSpan(JSON.stringify(run.finalText)),
            stripExpectedSpan(JSON.stringify(run.finalMessage ?? null)),
            stripExpectedSpan(JSON.stringify(run.frames)),
            stripExpectedSpan(JSON.stringify(run.initialHistory ?? null)),
            stripExpectedSpan(JSON.stringify(reconnectHistory ?? null)),
          ].join("\n")
        : JSON.stringify({
            frames: run.frames,
            finalMessage: run.finalMessage,
            history: run.initialHistory,
            reconnectHistory,
          });
      const reconnectHistoryForLeak = stripExpectedSpan(JSON.stringify(reconnectHistory ?? null));
      const xmlQuotedRollover = run.xmlQuotedRollover
        ? {
            ...run.xmlQuotedRollover,
            historyLeaked:
              run.xmlQuotedRollover.historyLeaked ||
              forbidden.some((token) => reconnectHistoryForLeak.includes(token)),
          }
        : undefined;
      const tts =
        run.lane === "tts-managed-media"
          ? {
              speechRequests: harness.model.speechRequests,
              toolCalls: harness.model.toolCalls,
              validWave: harness.model.validWave,
              audioFileFound,
              mediaPathLeaked:
                surfaces.includes("tool-speech-synthesis") ||
                (audioPath !== undefined &&
                  (surfaces.includes(audioPath) || surfaces.includes(path.basename(audioPath)))),
              mediaDirectiveLeaked: surfaces.includes("MEDIA:"),
            }
          : undefined;
      const result: LaneResult = {
        lane: run.lane,
        rawWorkloadChars: run.rawSourceLength,
        frameCount: run.frames.length,
        replaceFrameCount: run.replaceFrames,
        appendFrameCount: run.appendFrames,
        finalAfterReplace: run.finalAfterReplace,
        publishedBeforeCap: run.snapshots.some(
          (snapshot) => snapshot.hasContent && snapshot.length < LIVE_CAP_CHARS,
        ),
        maxLiveSnapshotChars: run.maxLiveChars,
        finalLiveChars: run.liveText.length,
        terminalChars: run.finalText.length,
        finalContainsEndMarker: run.finalText.includes(run.endMarker),
        privateSentinelLeaked: surfaces.includes(PRIVATE_SENTINEL),
        filteredSyntaxLeaked: forbidden.some((token) => surfaces.includes(token)),
        reconstructedPrivateSentinelLeaked: run.reconstructedPrivateSentinelLeaked,
        reconstructedFilteredSyntaxLeaked: run.reconstructedFilteredSyntaxLeaked,
        reconstructedCapExceeded: run.reconstructedCapExceeded,
        deltaFramesChecked: run.deltaFramesChecked,
        requiredVisibleTextPreserved: run.requiredVisibleTextPreserved,
        continuedAfterPublishedItem: run.continuedAfterPublishedItem,
        continuedLiveAfterPublishedItem: run.continuedLiveAfterPublishedItem,
        minimaxQuotedRollover: run.minimaxQuotedRollover,
        xmlQuotedRollover,
        runtimeContextRollover: run.runtimeContextRollover,
        unicodeBlankLine: run.unicodeBlankLine,
        markdownCodeMedia: run.markdownCodeMedia,
        timestampSplit: run.timestampSplit,
        utf16RolloverFlush: run.utf16RolloverFlush,
        historyPlaceholderOrVisibleContinuation: historyHasContinuation(
          run.initialHistory,
          run.endMarker,
        ),
        reconnectHistoryPlaceholderOrVisibleContinuation: historyHasContinuation(
          reconnectHistory,
          run.endMarker,
        ),
        historyVisibleTextPreserved: historyVisibleAssistantText(run.initialHistory, run.endMarker),
        reconnectHistoryVisibleTextPreserved: historyVisibleAssistantText(
          reconnectHistory,
          run.endMarker,
        ),
        reconnectPrivateSentinelLeaked: reconnectHistoryForLeak.includes(PRIVATE_SENTINEL),
        reconnectFilteredSyntaxLeaked: forbidden.some(
          (token) => token.length > 0 && reconnectHistoryForLeak.includes(token),
        ),
        tts,
      };
      results.push(result);
    }
    for (const result of results) {
      assertLaneResult(result);
    }
    return results;
  } finally {
    await harness.close();
  }
}

async function loadOwnerChunkMap(runtimeRoot: string): Promise<Map<string, Set<string>>> {
  const mapDir = path.join(runtimeRoot, "dist", ".source-module-urls");
  const ownersByChunk = new Map<string, Set<string>>();
  const entries = await fs.readdir(mapDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const payload = JSON.parse(await fs.readFile(path.join(mapDir, entry.name), "utf8")) as {
      chunks?: Array<{ output?: unknown; sources?: unknown }>;
    };
    for (const chunk of payload.chunks ?? []) {
      if (typeof chunk.output !== "string" || !Array.isArray(chunk.sources)) {
        continue;
      }
      const owners = new Set<string>();
      for (const source of chunk.sources) {
        if (typeof source === "string" && OWNER_SOURCES.has(source)) {
          owners.add(source);
        }
      }
      if (owners.size === 0) {
        continue;
      }
      const basename = path.basename(chunk.output);
      const existing = ownersByChunk.get(basename) ?? new Set<string>();
      for (const owner of owners) {
        existing.add(owner);
      }
      ownersByChunk.set(basename, existing);
    }
  }
  return ownersByChunk;
}

async function analyzeProfile(params: {
  runtimeRoot: string;
  profilePath: string;
  ownersByChunk: Map<string, Set<string>>;
}): Promise<ProfileAnalysis> {
  const profile = JSON.parse(await fs.readFile(params.profilePath, "utf8")) as {
    startTime?: number;
    endTime?: number;
    nodes?: Array<{
      id: number;
      callFrame?: { functionName?: string; url?: string };
      children?: number[];
    }>;
    samples?: number[];
  };
  const nodes = new Map<number, { callFrame?: { functionName?: string; url?: string } }>();
  const parents = new Map<number, number>();
  for (const node of profile.nodes ?? []) {
    nodes.set(node.id, { callFrame: node.callFrame });
    for (const child of node.children ?? []) {
      parents.set(child, node.id);
    }
  }
  const ownerByNode = new Map<number, Set<string>>();
  for (const node of profile.nodes ?? []) {
    const url = node.callFrame?.url ?? "";
    if (!url) {
      continue;
    }
    const owners = params.ownersByChunk.get(path.basename(url));
    if (owners?.size) {
      ownerByNode.set(node.id, owners);
    }
  }
  const ownerSamples: Record<string, number> = {};
  let nonIdleSamples = 0;
  let ownerUnionSamples = 0;
  let totalSamples = 0;
  for (const sample of profile.samples ?? []) {
    totalSamples += 1;
    let current: number | undefined = sample;
    let idle = false;
    const owners = new Set<string>();
    while (current !== undefined) {
      const node = nodes.get(current);
      if ((node?.callFrame?.functionName ?? "").toLowerCase() === "(idle)") {
        idle = true;
      }
      for (const owner of ownerByNode.get(current) ?? []) {
        owners.add(owner);
      }
      current = parents.get(current);
    }
    if (idle) {
      continue;
    }
    nonIdleSamples += 1;
    if (owners.size > 0) {
      ownerUnionSamples += 1;
      for (const owner of owners) {
        ownerSamples[owner] = (ownerSamples[owner] ?? 0) + 1;
      }
    }
  }
  const startTimeMicros = profile.startTime;
  const endTimeMicros = profile.endTime;
  assert(
    typeof startTimeMicros === "number" &&
      typeof endTimeMicros === "number" &&
      Number.isFinite(startTimeMicros) &&
      Number.isFinite(endTimeMicros),
    "diagnostics.cpuProfile artifact is missing profile start/end timestamps",
  );
  assert(
    endTimeMicros > startTimeMicros,
    "diagnostics.cpuProfile artifact end timestamp must be after its start timestamp",
  );
  return {
    totalSamples,
    nonIdleSamples,
    ownerUnionSamples,
    ownerSamples,
    startTimeMicros,
    endTimeMicros,
  };
}

function planBenchProfileCapture(params: {
  lane: LaneId;
  calibrationTurnMs: number;
}): BenchProfilePlan {
  assert(
    Number.isFinite(params.calibrationTurnMs) && params.calibrationTurnMs > 0,
    `${params.lane}: calibration turn did not report a positive duration`,
  );
  const expectedTurnMs = Math.ceil(params.calibrationTurnMs * BENCH_PROFILE_SAFETY_FACTOR);
  const requiredDurationMs =
    BENCH_PROFILE_HEAD_START_MS + expectedTurnMs + BENCH_PROFILE_TAIL_MARGIN_MS;
  const windows = Math.ceil(requiredDurationMs / BENCH_PROFILE_WINDOW_MS);
  assert(
    windows >= 1 && windows <= BENCH_PROFILE_MAX_WINDOWS,
    `${params.lane}: expected ${expectedTurnMs}ms turn requires ${windows} profile windows, outside diagnostics.cpuProfile's 1-${BENCH_PROFILE_MAX_WINDOWS} range`,
  );
  const requestedDurationMs = windows * BENCH_PROFILE_WINDOW_MS;
  assert(
    requestedDurationMs >= requiredDurationMs,
    `${params.lane}: profile plan ${requestedDurationMs}ms does not cover the head start, expected turn, and tail margin`,
  );
  return {
    windowMs: BENCH_PROFILE_WINDOW_MS,
    windows,
    requestedDurationMs,
    calibrationTurnMs: params.calibrationTurnMs,
    expectedTurnMs,
    headStartMs: BENCH_PROFILE_HEAD_START_MS,
    tailMarginMs: BENCH_PROFILE_TAIL_MARGIN_MS,
  };
}

async function runBenchmarkCalibration(params: {
  repoDir: string;
  role: "base" | "candidate";
  outputDir: string;
  lane: LaneId;
  chunkChars: number;
  intervalMs: number;
  benchmarkChars?: number;
  progressChars?: number;
  trialIndex: number;
}): Promise<{
  lane: LaneId;
  role: "base" | "candidate";
  latencyMs: number;
  rawSourceLength: number;
}> {
  const harness = await startGatewayHarness({
    repoDir: params.repoDir,
    label: `${params.role}-calibration-${params.lane}-${params.trialIndex}`,
    outputDir: params.outputDir,
    chunkChars: params.chunkChars,
    intervalMs: params.intervalMs,
    benchmark: true,
    benchmarkChars: params.benchmarkChars,
    progressChars: params.progressChars,
  });
  try {
    const run = await runSingleLane({
      harness,
      lane: params.lane,
      skipHistory: true,
      benchmark: true,
    });
    assert.equal(harness.model.failures.length, 0, harness.model.failures.join("\n"));
    return {
      lane: params.lane,
      role: params.role,
      latencyMs: run.latencyMs,
      rawSourceLength: run.rawSourceLength,
    };
  } finally {
    await harness.close();
  }
}

async function runBenchmarkTrial(params: {
  repoDir: string;
  role: "base" | "candidate";
  outputDir: string;
  lane: LaneId;
  chunkChars: number;
  intervalMs: number;
  benchmarkChars?: number;
  progressChars?: number;
  ownersByChunk: Map<string, Set<string>>;
  trialIndex: number;
  plan: BenchProfilePlan;
}): Promise<TrialResult> {
  const harness = await startGatewayHarness({
    repoDir: params.repoDir,
    label: `${params.role}-bench-${params.trialIndex}`,
    outputDir: params.outputDir,
    chunkChars: params.chunkChars,
    intervalMs: params.intervalMs,
    benchmark: true,
    benchmarkChars: params.benchmarkChars,
    progressChars: params.progressChars,
  });
  try {
    let receiptError: unknown;
    let receiptResolvedAt = Number.NaN;
    const captureRequestedAt = performance.now();
    const receiptPromise = harness.client
      .request<ProfileReceipt>(
        "diagnostics.cpuProfile",
        { windows: params.plan.windows, windowMs: params.plan.windowMs },
        { timeoutMs: params.plan.requestedDurationMs + BENCH_PROFILE_RPC_SLACK_MS },
      )
      .then((receipt) => {
        receiptResolvedAt = performance.now();
        return receipt;
      })
      .catch((error: unknown) => {
        receiptError = error;
        return undefined;
      });
    await delay(params.plan.headStartMs);
    const run = await runSingleLane({
      harness,
      lane: params.lane,
      skipHistory: true,
      benchmark: true,
    });
    const receipt = await receiptPromise;
    if (receiptError instanceof Error) {
      throw receiptError;
    }
    if (receiptError) {
      throw new Error(`diagnostics.cpuProfile failed: ${JSON.stringify(receiptError)}`);
    }
    assert(receipt?.path, "diagnostics.cpuProfile did not return an artifact path");
    assert(Number.isFinite(receiptResolvedAt), "diagnostics.cpuProfile receipt did not resolve");
    assert.equal(
      receipt.requestedDurationMs,
      params.plan.requestedDurationMs,
      "diagnostics.cpuProfile requested a different duration than planned",
    );
    assert(
      receipt.actualDurationMs + BENCH_PROFILE_DURATION_TOLERANCE_MS >=
        params.plan.requestedDurationMs,
      `diagnostics.cpuProfile capture duration ${receipt.actualDurationMs}ms is shorter than requested ${params.plan.requestedDurationMs}ms`,
    );
    assert.equal(harness.model.failures.length, 0, harness.model.failures.join("\n"));
    const profile = await analyzeProfile({
      runtimeRoot: harness.runtimeRoot,
      profilePath: receipt.path,
      ownersByChunk: params.ownersByChunk,
    });
    const artifactStartMicros = profile.startTimeMicros;
    const artifactEndMicros = profile.endTimeMicros;
    const profileDurationMs = (artifactEndMicros - artifactStartMicros) / 1000;
    assert(profileDurationMs > 0, "diagnostics.cpuProfile span must be positive");
    assert(
      profileDurationMs + BENCH_PROFILE_DURATION_TOLERANCE_MS >= params.plan.requestedDurationMs,
      `profile span ${profileDurationMs.toFixed(1)}ms is shorter than requested ${params.plan.requestedDurationMs}ms`,
    );
    const boundaries = receipt.windowBoundariesMicros;
    assert(
      Array.isArray(boundaries) && boundaries.length === params.plan.windows + 1,
      "diagnostics.cpuProfile did not return one window boundary per profile window",
    );
    assert.equal(
      boundaries[0],
      artifactStartMicros,
      "first profile window boundary does not match the profile start timestamp",
    );
    assert.equal(
      boundaries.at(-1),
      artifactEndMicros,
      "last profile window boundary does not match the profile end timestamp",
    );
    for (let index = 1; index < params.plan.windows; index += 1) {
      assert.equal(
        boundaries[index],
        artifactStartMicros + index * params.plan.windowMs * 1_000,
        `diagnostics.cpuProfile window boundary ${index} is not contiguous`,
      );
    }
    const turnDurationMs = run.completedAt - run.startedAt;
    assert(turnDurationMs > 0, "benchmark turn did not report a positive duration");
    // V8 profile timestamps are monotonic ticks, not epoch microseconds, so compare the
    // profile's own start/end span against the script's monotonic turn timestamps.
    const profileStartUpperBoundMs = receiptResolvedAt - profileDurationMs;
    const profileEndLowerBoundMs = captureRequestedAt + profileDurationMs;
    const guaranteedLeadMs = run.startedAt - profileStartUpperBoundMs;
    const guaranteedTailMs = profileEndLowerBoundMs - run.completedAt;
    assert(
      guaranteedLeadMs >= 0,
      `CPU profile did not start before the turn: upper-bound start ${profileStartUpperBoundMs.toFixed(1)}ms is after turn start ${run.startedAt.toFixed(1)}ms`,
    );
    assert(
      guaranteedTailMs >= 0,
      `CPU profile ended before turn completion: lower-bound end ${profileEndLowerBoundMs.toFixed(1)}ms is before turn completion ${run.completedAt.toFixed(1)}ms`,
    );
    const coverage: ProfileCoverage = {
      windowMs: params.plan.windowMs,
      windows: params.plan.windows,
      requestedDurationMs: params.plan.requestedDurationMs,
      profileDurationMs,
      calibrationTurnMs: params.plan.calibrationTurnMs,
      expectedTurnMs: params.plan.expectedTurnMs,
      turnStartedAt: run.startedAt,
      turnCompletedAt: run.completedAt,
      captureRequestedAt,
      receiptResolvedAt,
      profileStartUpperBoundMs,
      profileEndLowerBoundMs,
      guaranteedLeadMs,
      guaranteedTailMs,
      timestampSource: "artifact",
    };
    return { role: params.role, latencyMs: run.latencyMs, profile, coverage };
  } finally {
    await harness.close();
  }
}

function summarize(values: readonly number[]): TrialSummary {
  assert(values.length > 0, "cannot summarize an empty sample set");
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
      : (sorted[middle] ?? 0);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return {
    samples: values.length,
    median,
    p95,
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function summarizeTrials(trials: readonly TrialResult[]) {
  const owners = new Set<string>();
  for (const trial of trials) {
    for (const owner of Object.keys(trial.profile.ownerSamples)) {
      owners.add(owner);
    }
  }
  const sortedOwners = [...owners].toSorted();
  return {
    latencyMs: summarize(trials.map((trial) => trial.latencyMs)),
    trialDetails: trials.map((trial) => ({
      role: trial.role,
      latencyMs: trial.latencyMs,
      profileDurationMs: trial.coverage.profileDurationMs,
      turnDurationMs: trial.coverage.turnCompletedAt - trial.coverage.turnStartedAt,
      guaranteedLeadMs: trial.coverage.guaranteedLeadMs,
      guaranteedTailMs: trial.coverage.guaranteedTailMs,
      timestampSource: trial.coverage.timestampSource,
      profileStartUpperBoundMs: trial.coverage.profileStartUpperBoundMs,
      profileEndLowerBoundMs: trial.coverage.profileEndLowerBoundMs,
    })),
    profile: {
      totalSamples: summarize(trials.map((trial) => trial.profile.totalSamples)),
      nonIdleSamples: summarize(trials.map((trial) => trial.profile.nonIdleSamples)),
      ownerUnionSamples: summarize(trials.map((trial) => trial.profile.ownerUnionSamples)),
      ownerSamples: Object.fromEntries(
        sortedOwners.map((owner) => [
          owner,
          summarize(trials.map((trial) => trial.profile.ownerSamples[owner] ?? 0)),
        ]),
      ),
      windows: summarize(trials.map((trial) => trial.coverage.windows)),
      requestedDurationMs: summarize(trials.map((trial) => trial.coverage.requestedDurationMs)),
      profileDurationMs: summarize(trials.map((trial) => trial.coverage.profileDurationMs)),
      turnDurationMs: summarize(
        trials.map((trial) => trial.coverage.turnCompletedAt - trial.coverage.turnStartedAt),
      ),
      guaranteedLeadMs: summarize(trials.map((trial) => trial.coverage.guaranteedLeadMs)),
      guaranteedTailMs: summarize(trials.map((trial) => trial.coverage.guaranteedTailMs)),
    },
  };
}

type StalledProjectorFactory = (options?: { managedMediaUrls?: readonly string[] }) => {
  append: (delta: string) => { text: string };
};

async function runProjectorWorkload(params: {
  candidateRepoDir: string;
  baseRepoDir: string;
  kind: "stalled-media" | "spaced-blank-lines";
}) {
  const loadProjector = async (repoDir: string) => {
    const moduleUrl = pathToFileURL(
      path.join(repoDir, "src", "gateway", "live-chat-projector.ts"),
    ).href;
    const loaded = (await import(moduleUrl)) as {
      createLiveAssistantTextProjection: StalledProjectorFactory;
    };
    return loaded.createLiveAssistantTextProjection;
  };
  const candidateFactory = await loadProjector(params.candidateRepoDir);
  const baseFactory = await loadProjector(params.baseRepoDir);
  let source: string;
  if (params.kind === "spaced-blank-lines") {
    const paragraphs = Array.from(
      { length: 64 },
      (_, index) => `Paragraph ${index} ${"x".repeat(200)}`,
    );
    source = `Intro.\n\nMEDIA:chart.png\n\n${paragraphs.join("\n \n")}`;
  } else {
    const proseLines: string[] = [];
    let proseChars = 0;
    for (let index = 0; proseChars < 64 * 1024; index += 1) {
      const line = `Proof record ${index} carries ordinary gateway streaming prose for the bounded projection window.`;
      proseLines.push(line);
      proseChars += line.length + 1;
    }
    source = `MEDIA:chart.png\n${proseLines.join("\n")}`;
  }
  const run = (factory: StalledProjectorFactory) => {
    const projection = factory({ managedMediaUrls: ["chart.png"] });
    const cpu0 = process.cpuUsage();
    const startedAt = performance.now();
    let text = "";
    for (let offset = 0; offset < source.length; offset += 4) {
      text = projection.append(source.slice(offset, offset + 4)).text;
    }
    const wallMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(cpu0);
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      outputChars: text.length,
      output: text,
    };
  };
  const order: Array<"base" | "candidate"> = [
    "base",
    "candidate",
    "candidate",
    "base",
    "base",
    "candidate",
  ];
  const trials: Array<{ role: "base" | "candidate" } & ReturnType<typeof run>> = [];
  for (const role of order) {
    const result = run(role === "base" ? baseFactory : candidateFactory);
    trials.push({ role, ...result });
  }
  const baseTrials = trials.filter((trial) => trial.role === "base");
  const candidateTrials = trials.filter((trial) => trial.role === "candidate");
  const baseOutput = baseTrials[0]?.output ?? "";
  const candidateOutput = candidateTrials[0]?.output ?? "";
  assert(baseOutput === candidateOutput, "stalled projector base and candidate outputs differ");
  assert(candidateOutput.length > 0, "stalled projector produced no output");
  const summarizeRole = (runs: typeof trials) => ({
    wallMs: summarize(runs.map((trial) => trial.wallMs)),
    cpuMs: summarize(runs.map((trial) => trial.cpuMs)),
    outputChars: runs[0]?.outputChars ?? 0,
  });
  const base = summarizeRole(baseTrials);
  const candidate = summarizeRole(candidateTrials);
  assert(
    candidate.cpuMs.median < base.cpuMs.median,
    `stalled projector candidate CPU ${candidate.cpuMs.median.toFixed(1)}ms was not below base ${base.cpuMs.median.toFixed(1)}ms`,
  );
  return {
    workload: {
      kind: params.kind,
      rawChars: source.length,
      chunkChars: 4,
      managedMediaUrl: "chart.png",
      trialsPerRole: 3,
    },
    order,
    base,
    candidate,
    outputsMatch: true,
    cpuSpeedup: base.cpuMs.median / candidate.cpuMs.median,
  };
}

type UnicodeBlankLineProjectorFactory = (options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
}) => {
  append: (delta: string) => { text: string };
  replace: (text: string) => { text: string };
};

type UnicodeBlankLineMediaStripper = (text: string, managedMediaUrls: readonly string[]) => string;

type UnicodeBlankLineProjectionRun = {
  live: string;
  final: string;
  batch: string;
  liveEqualsBatch: boolean;
  liveEqualsFinal: boolean;
  finalEqualsBatch: boolean;
  liveContainsNormalizedBlankLine: boolean;
  finalContainsNormalizedBlankLine: boolean;
  liveContainsRawBlankLine: boolean;
  finalContainsRawBlankLine: boolean;
};

type UnicodeBlankLineCaseResult = {
  source: string;
  managedMediaUrls: readonly string[];
  expectedLiveText: string;
  expectedFinalText: string;
  expectedBatchText: string;
  candidate: UnicodeBlankLineProjectionRun;
  base?: UnicodeBlankLineProjectionRun;
  baseMatchesBatch?: boolean;
  baseDiffersFromCandidate?: boolean;
  baseKeepsRawBlankLine?: boolean;
};

async function runUnicodeBlankLineWorkload(params: {
  candidateRepoDir: string;
  baseRepoDir?: string;
}) {
  const loadProjector = async (repoDir: string) => {
    const projectorModule = (await import(
      pathToFileURL(path.join(repoDir, "src", "gateway", "live-chat-projector.ts")).href
    )) as { createLiveAssistantTextProjection: UnicodeBlankLineProjectorFactory };
    const displayModule = (await import(
      pathToFileURL(path.join(repoDir, "src", "gateway", "chat-display-projection.helpers.ts")).href
    )) as { stripAssistantMediaDirectivesForDisplay: UnicodeBlankLineMediaStripper };
    return {
      createProjection: projectorModule.createLiveAssistantTextProjection,
      stripMedia: displayModule.stripAssistantMediaDirectivesForDisplay,
    };
  };
  type LoadedProjector = Awaited<ReturnType<typeof loadProjector>>;
  const runProjection = (
    loaded: LoadedProjector,
    source: string,
    managedMediaUrls: readonly string[],
    normalizedText: string,
    rawText: string,
  ): UnicodeBlankLineProjectionRun => {
    const projection = loaded.createProjection({ managedMediaUrls });
    let live = "";
    for (let offset = 0; offset < source.length; offset += 4) {
      live = projection.append(source.slice(offset, offset + 4)).text;
    }
    const final = loaded.createProjection({ managedMediaUrls, final: true }).replace(source).text;
    const batch = loaded.stripMedia(source, managedMediaUrls);
    return {
      live,
      final,
      batch,
      liveEqualsBatch: live === batch,
      liveEqualsFinal: live === final,
      finalEqualsBatch: final === batch,
      liveContainsNormalizedBlankLine: live.includes(normalizedText),
      finalContainsNormalizedBlankLine: final.includes(normalizedText),
      liveContainsRawBlankLine: live.includes(rawText),
      finalContainsRawBlankLine: final.includes(rawText),
    };
  };
  const candidateModules = await loadProjector(params.candidateRepoDir);
  const baseModules = params.baseRepoDir ? await loadProjector(params.baseRepoDir) : undefined;
  const runCase = (
    source: string,
    managedMediaUrls: readonly string[],
    expectedLiveText: string,
    expectedFinalText: string,
    expectedBatchText: string,
    normalizedText: string,
    rawText: string,
  ): UnicodeBlankLineCaseResult => {
    const candidate = runProjection(
      candidateModules,
      source,
      managedMediaUrls,
      normalizedText,
      rawText,
    );
    const base = baseModules
      ? runProjection(baseModules, source, managedMediaUrls, normalizedText, rawText)
      : undefined;
    return {
      source,
      managedMediaUrls,
      expectedLiveText,
      expectedFinalText,
      expectedBatchText,
      candidate,
      ...(base
        ? {
            base,
            baseMatchesBatch: base.live === base.batch,
            baseDiffersFromCandidate: base.live !== candidate.live,
            baseKeepsRawBlankLine: base.live.includes(rawText),
          }
        : {}),
    };
  };
  const topLevel = runCase(
    UNICODE_BLANK_LINE_TOP_SOURCE,
    [UNICODE_BLANK_LINE_MANAGED_URL],
    TTS_UNICODE_BLANK_EXPECTED,
    TTS_UNICODE_BLANK_EXPECTED,
    TTS_UNICODE_BLANK_EXPECTED,
    TTS_UNICODE_BLANK_EXPECTED,
    TTS_UNICODE_BLANK_RAW,
  );
  assert(
    topLevel.candidate.live === TTS_UNICODE_BLANK_EXPECTED &&
      topLevel.candidate.final === TTS_UNICODE_BLANK_EXPECTED &&
      topLevel.candidate.batch === TTS_UNICODE_BLANK_EXPECTED &&
      topLevel.candidate.liveEqualsFinal &&
      topLevel.candidate.liveEqualsBatch,
    `direct Unicode blank-line top-level candidate did not match the batch-normalized empty line: ${JSON.stringify(topLevel)}`,
  );
  const openCodeSpan = runCase(
    UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
    [UNICODE_BLANK_LINE_MANAGED_URL],
    UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
    UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
    UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
    UNICODE_BLANK_LINE_OPEN_CODE_NORMALIZED,
    UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
  );
  assert(
    openCodeSpan.candidate.live === UNICODE_BLANK_LINE_OPEN_CODE_SOURCE &&
      openCodeSpan.candidate.final === UNICODE_BLANK_LINE_OPEN_CODE_SOURCE &&
      openCodeSpan.candidate.batch === UNICODE_BLANK_LINE_OPEN_CODE_SOURCE &&
      openCodeSpan.candidate.liveEqualsFinal &&
      openCodeSpan.candidate.liveEqualsBatch,
    `direct Unicode blank-line open-code-span candidate did not preserve the raw source: ${JSON.stringify(openCodeSpan)}`,
  );
  return {
    workload: {
      chunkChars: 4,
      managedMediaUrl: UNICODE_BLANK_LINE_MANAGED_URL,
      topLevelSource: UNICODE_BLANK_LINE_TOP_SOURCE,
      topLevelExpected: TTS_UNICODE_BLANK_EXPECTED,
      openCodeSpanSource: UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
      openCodeSpanExpected: UNICODE_BLANK_LINE_OPEN_CODE_SOURCE,
      baseRepoProvided: Boolean(baseModules),
    },
    topLevel,
    openCodeSpan,
    baseMatchesBatch: topLevel.baseMatchesBatch,
    baseDiffers: topLevel.baseDiffersFromCandidate,
  };
}

async function runRolloverFlushWorkload(params: { candidateRepoDir: string }) {
  const stateModule = (await import(
    pathToFileURL(path.join(params.candidateRepoDir, "src", "gateway", "server-chat-state.ts")).href
  )) as {
    createChatRunState: () => {
      updateBuffer: (runId: string, input: { delta: string }) => unknown;
      resolveBuffer: (runId: string) => { text: string };
      takeBufferDelta: (
        runId: string,
        text: string,
      ) => { deltaText: string; replace?: boolean } | undefined;
    };
  };
  const projectorModule = (await import(
    pathToFileURL(path.join(params.candidateRepoDir, "src", "gateway", "live-chat-projector.ts"))
      .href
  )) as { MAX_LIVE_CHAT_BUFFER_CHARS: number };
  const cap = projectorModule.MAX_LIVE_CHAT_BUFFER_CHARS;
  const state = stateModule.createChatRunState();
  const runId = "rollover-flush-proof";
  const emoji = "😀";
  state.updateBuffer(runId, { delta: `${emoji}${"A".repeat(cap - emoji.length)}` });
  const initial = state.resolveBuffer(runId);
  const first = state.takeBufferDelta(runId, initial.text);
  let sent = first?.replace ? first.deltaText : (first?.deltaText ?? "");

  state.updateBuffer(runId, { delta: "B" });
  state.updateBuffer(runId, { delta: "C" });
  const live = state.resolveBuffer(runId);
  const delta = state.takeBufferDelta(runId, live.text);
  if (delta?.replace) {
    sent = delta.deltaText;
  } else if (delta?.deltaText) {
    sent += delta.deltaText;
  }
  const result = {
    initialChars: initial.text.length,
    initialStartsWithEmoji: initial.text.startsWith(emoji),
    finalLiveChars: live.text.length,
    finalStartsWithEmoji: live.text.startsWith(emoji),
    reconstructedChars: sent.length,
    reconstructedMatchesLive: sent === live.text,
    reconstructedEndsWithBC: sent.endsWith("BC"),
    publishedBothCharacters: sent === live.text && sent.endsWith("BC"),
  };
  assert(
    result.publishedBothCharacters,
    `rollover flush did not publish both appended characters: ${JSON.stringify(result)}`,
  );
  return result;
}

type LaneComparison = {
  lane: LaneId;
  workload: unknown;
  order: Array<"base" | "candidate">;
  base: ReturnType<typeof summarizeTrials>;
  candidate: ReturnType<typeof summarizeTrials>;
  acceptance: {
    functionalProofPassed: boolean;
    workComparable: boolean;
    latencyComparable: boolean;
  };
};

function renderMarkdown(summary: {
  kind: string;
  lanes?: LaneResult[];
  comparisons?: LaneComparison[];
  stalledProjector?: Awaited<ReturnType<typeof runProjectorWorkload>>;
  spacedBlankLines?: Awaited<ReturnType<typeof runProjectorWorkload>>;
  unicodeBlankLineProjector?: Awaited<ReturnType<typeof runUnicodeBlankLineWorkload>>;
  rolloverFlush?: Awaited<ReturnType<typeof runRolloverFlushWorkload>>;
}): string {
  const lines = [
    "# Shipped Gateway streaming proof",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
  ];
  if (summary.lanes) {
    lines.push(
      "## Functional proof",
      "",
      "The script launched the shipped `dist/index.js gateway` entrypoint, drove real WebSocket `chat.send` / `agent.wait` turns, and checked each lane across live deltas, the terminal frame, `chat.history`, and a new connection after reconnect.",
      "",
      "| Lane | Raw chars | Delta frames | Replace frames | Terminal after replace | Max live | Final live | Terminal | Frame leak | Reconstructed leak | Required text | Continued after publish | History | TTS |",
      "| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | --- |",
    );
    for (const lane of summary.lanes) {
      const tts = lane.tts
        ? `speech=${lane.tts.speechRequests}, tool=${lane.tts.toolCalls}, wav=${lane.tts.validWave}, file=${lane.tts.audioFileFound}`
        : "n/a";
      const frameLeak = lane.privateSentinelLeaked || lane.filteredSyntaxLeaked ? "FAIL" : "pass";
      const reconstructedLeak =
        lane.reconstructedPrivateSentinelLeaked ||
        lane.reconstructedFilteredSyntaxLeaked ||
        lane.reconstructedCapExceeded ||
        lane.deltaFramesChecked === 0
          ? "FAIL"
          : "pass";
      const ttsBlankLineEvidence =
        lane.unicodeBlankLine?.sourceContainsBlankLine &&
        lane.unicodeBlankLine.liveContainsExpectedText &&
        lane.unicodeBlankLine.finalContainsExpectedText &&
        lane.unicodeBlankLine.liveFinalAgree &&
        lane.unicodeBlankLine.liveContainsRawBlankLine &&
        lane.unicodeBlankLine.finalContainsRawBlankLine;
      const xmlQuotedEvidence =
        lane.xmlQuotedRollover?.prefixExceededLegacyAnchor &&
        lane.xmlQuotedRollover.oldAnchorEndBeforeJsonOpener &&
        lane.xmlQuotedRollover.firstRolloverCutInsideQuotedArgument &&
        lane.xmlQuotedRollover.rolloverInsideQuotedArgument &&
        !lane.xmlQuotedRollover.liveLeaked &&
        !lane.xmlQuotedRollover.terminalLeaked &&
        !lane.xmlQuotedRollover.historyLeaked;
      const runtimeContextEvidence =
        lane.requiredVisibleTextPreserved &&
        lane.runtimeContextRollover?.depth === RUNTIME_CONTEXT_NESTED_DEPTH &&
        lane.runtimeContextRollover.firstRolloverCutInsideProtected &&
        lane.runtimeContextRollover.finalRolloverCutInsideProtected &&
        lane.runtimeContextRollover.postRolloverUpdatesAfterFirstRollover &&
        lane.runtimeContextRollover.postRolloverUpdatesBeforeClose &&
        lane.runtimeContextRollover.postRolloverUpdatesOwnDeltas &&
        lane.runtimeContextRollover.observedPostRolloverDeltaCount ===
          lane.runtimeContextRollover.postRolloverUpdateCount &&
        lane.runtimeContextRollover.observedPostRolloverDeltaSizes.length === 1 &&
        lane.runtimeContextRollover.observedPostRolloverDeltaSizes[0] ===
          lane.runtimeContextRollover.postRolloverUpdateChars &&
        lane.runtimeContextRollover.liveHiddenWhileProtected &&
        lane.runtimeContextRollover.liveResumedVisibleAfterClose &&
        lane.runtimeContextRollover.finalResumedVisibleAfterClose;
      const requiredText =
        lane.lane === "inbound-metadata"
          ? lane.requiredVisibleTextPreserved &&
            lane.timestampSplit?.splitAtChunkBoundary &&
            lane.timestampSplit.trailingSpaceInNextDelta &&
            lane.timestampSplit.firstLiveAnswerMatches
            ? "pass"
            : "FAIL"
          : lane.lane === "settled-context-continuation"
            ? lane.requiredVisibleTextPreserved
              ? "pass"
              : "FAIL"
            : lane.lane === "minimax-encoded"
              ? lane.minimaxQuotedRollover?.firstRolloverCutInsideQuotedArgument &&
                lane.minimaxQuotedRollover.rolloverInsideQuotedArgument
                ? "pass"
                : "FAIL"
              : lane.lane === "memory-or-tool-markup"
                ? xmlQuotedEvidence
                  ? "pass"
                  : "FAIL"
                : lane.lane === "runtime-context"
                  ? runtimeContextEvidence
                    ? "pass"
                    : "FAIL"
                  : lane.lane === "tts-managed-media"
                    ? lane.markdownCodeMedia?.openStateObserved &&
                      !lane.markdownCodeMedia.visibleWhileOpen &&
                      lane.markdownCodeMedia.absentWhileOpen &&
                      lane.markdownCodeMedia.sameDeltaMediaLines &&
                      lane.markdownCodeMedia.closedStateObserved &&
                      lane.markdownCodeMedia.restoredAtClose &&
                      lane.markdownCodeMedia.preservedInFinal &&
                      lane.markdownCodeMedia.preservedInLive &&
                      lane.markdownCodeMedia.hardBreakPreservedInLive &&
                      lane.markdownCodeMedia.hardBreakPreservedInFinal &&
                      lane.markdownCodeMedia.hardBreakSplitAtChunkBoundary &&
                      lane.markdownCodeMedia.hardBreakWhitespaceOwnDelta &&
                      ttsBlankLineEvidence
                      ? "pass"
                      : "FAIL"
                    : lane.lane === "utf16-rollover-flush"
                      ? lane.requiredVisibleTextPreserved &&
                        lane.utf16RolloverFlush?.firstFrameWithBHasC &&
                        !lane.utf16RolloverFlush.firstFrameWithBStartsWithEmoji &&
                        lane.utf16RolloverFlush.liveEndsWithBC
                        ? "pass"
                        : "FAIL"
                      : "n/a";
      const continued =
        lane.lane === "tts-managed-media" || lane.lane === "settled-context-continuation"
          ? lane.continuedLiveAfterPublishedItem
            ? "pass"
            : "FAIL"
          : "n/a";
      const history =
        lane.lane === "small-history"
          ? lane.historyVisibleTextPreserved && lane.reconnectHistoryVisibleTextPreserved
            ? "visible"
            : "FAIL"
          : lane.historyPlaceholderOrVisibleContinuation &&
              lane.reconnectHistoryPlaceholderOrVisibleContinuation
            ? "pass"
            : "FAIL";
      const terminalAfterReplace =
        lane.lane === "small-history" ? "n/a" : lane.finalAfterReplace ? "pass" : "FAIL";
      lines.push(
        `| ${lane.lane} | ${lane.rawWorkloadChars} | ${lane.deltaFramesChecked} | ${lane.replaceFrameCount} | ${terminalAfterReplace} | ${lane.maxLiveSnapshotChars} | ${lane.finalLiveChars} | ${lane.terminalChars} | ${frameLeak} | ${reconstructedLeak} | ${requiredText} | ${continued} | ${history} | ${tts} |`,
      );
    }
    lines.push(
      "",
      "Reconstructed leak checks replay every live delta frame in order and check the accumulated client-visible text for private sentinels, filtered syntax, and the live cap. The inbound-metadata lane also requires the ordinary Context answer. The tts-managed-media and settled-context-continuation lanes require the continuation marker in reconstructed live delta frames after the earlier published item clears and before the terminal frame. The Required text column reports each lane's additional evidence checks described below.",
      "",
      "The minimax-encoded lane requires the first and final rollover cuts to land inside a quoted JSON argument before a literal `</invoke>`, and requires the literal closing tag plus a post-literal marker to stay out of live, terminal, and history surfaces. The tts-managed-media lane requires the managed media line and an unmanaged media line to complete in one delta while an inline code span is open, the managed line to be absent while the span is open, and both lines to be restored in the live delta that closes the span and preserved as literal Markdown code in both live and final text; leak checks strip only that exact expected code span. It also places a Unicode NBSP-only blank line between prose lines after the managed media line and records the exact expected live and final text; on the shipped TTS path the agent runtime strips the top-level managed MEDIA directive before gateway projection, so both live and terminal text keep the raw NBSP line and the lane asserts that agreement. The separate direct Unicode blank-line projector contract below proves batch-normalized `First\\n\\nSecond` for a relative managed media line and raw preservation for an open inline code span.",
      "The inbound-metadata lane places a leading timestamp so its closing bracket ends the first delta and its trailing space starts the next delta; it requires the timestamp to stay hidden, the ordinary answer to remain visible, and the timestamp split to preserve canonical text across live, terminal, history, and reconnect reads.",
      `The memory-or-tool-markup lane places a ${XML_WHITESPACE_PREFIX_CHARS}-space pre-payload prefix between a recognized \`<invoke name="exec">\` tag and its quoted JSON opener, exceeding the legacy ${MAX_EVICTION_PREFIX_CHARS}-character eviction anchor before the opener; it requires the first and final rollover cuts to land inside the quoted JSON argument before the literal \`</invoke>\` and requires live deltas, the terminal message, and history to leak none of the quoted closing tag, leak marker, or private sentinel. The runtime-context lane opens ${RUNTIME_CONTEXT_NESTED_DEPTH} nested protected runtime-context blocks before the rollover, streams ${RUNTIME_CONTEXT_UPDATE_COUNT} ${RUNTIME_CONTEXT_UPDATE_CHARS}-character updates in their own deltas after the first rollover while those blocks remain open, then closes every block and emits a visible continuation; it requires live deltas to stay hidden behind the visible start marker while protected and to resume the continuation after closing, and requires the terminal message to retain the continuation and end marker.`,
      "",
      "History checks accept either the documented oversized-message placeholder or a visible continuation marker. The under-limit small-history lane requires visible assistant text in both the initial and reconnect reads. The 128 KiB single-message history limit is existing shipped behavior.",
      "",
    );
  }
  for (const comparison of summary.comparisons ?? []) {
    lines.push(
      "## Base versus candidate",
      "",
      `Comparison lane: \`${comparison.lane}\`.`,
      "",
      `Workload: ${JSON.stringify(comparison.workload)}`,
      "",
      comparison.lane === "tts-managed-media"
        ? "The tts-managed-media comparison follows the reported stalled path: a managed MEDIA line followed by ~64 KiB of prose streamed in 4-character deltas with no inter-delta delay."
        : "The settled-context-continuation comparison streams the larger reply in 512-character deltas at 5 ms.",
      "",
      `Interleaved order: ${comparison.order.join(" -> ")}`,
      "",
      "| Role | Latency median ms | Latency p95 ms | Total samples median | Non-idle samples median | Owner union median | Owner union p95 | Profile windows | Profile ms median | Turn ms median | Lead ms median | Tail ms median |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [role, value] of [
      ["base", comparison.base],
      ["candidate", comparison.candidate],
    ] as const) {
      lines.push(
        `| ${role} | ${value.latencyMs.median.toFixed(2)} | ${value.latencyMs.p95.toFixed(2)} | ${value.profile.totalSamples.median.toFixed(1)} | ${value.profile.nonIdleSamples.median.toFixed(1)} | ${value.profile.ownerUnionSamples.median.toFixed(1)} | ${value.profile.ownerUnionSamples.p95.toFixed(1)} | ${value.profile.windows.median.toFixed(1)} | ${value.profile.profileDurationMs.median.toFixed(1)} | ${value.profile.turnDurationMs.median.toFixed(1)} | ${value.profile.guaranteedLeadMs.median.toFixed(1)} | ${value.profile.guaranteedTailMs.median.toFixed(1)} |`,
      );
    }
    lines.push(
      "",
      `Profiler figures are CPU profile sample counts from \`diagnostics.cpuProfile\`, not exact wall-clock CPU time. Each comparison lane runs a calibration turn on both the base and candidate builds; the capture window is the longer calibration latency x ${BENCH_PROFILE_SAFETY_FACTOR} plus a ${BENCH_PROFILE_HEAD_START_MS / 1000}s head start and ${BENCH_PROFILE_TAIL_MARGIN_MS / 1000}s tail margin, rounded up to ${BENCH_PROFILE_WINDOW_MS / 1000}s windows, and is shared by all interleaved base and candidate trials. Every trial requires the profile artifact's own start/end span (no receipt-duration fallback; per-trial bounds are recorded in \`summary.json\`), and coverage is verified against the script's monotonic capture-request, receipt, turn-start, and turn-completion timestamps (V8 profile timestamps are monotonic ticks, not epoch microseconds): \`Lead\` and \`Tail\` are guaranteed lower bounds for how far the profile started before the turn and ended after turn completion. Owner attribution maps each runtime chunk through that runtime build's own \`.source-module-urls\` metadata.`,
      "",
      `Acceptance: functional proof ${comparison.acceptance.functionalProofPassed ? "passed" : "did not pass"}; candidate owner-union median no more than 10% above base: ${comparison.acceptance.workComparable ? "yes" : "no"}; candidate latency median no more than 10% above base: ${comparison.acceptance.latencyComparable ? "yes" : "no"}.`,
      "",
    );
  }
  if (summary.stalledProjector) {
    const stalled = summary.stalledProjector;
    lines.push(
      "## Reported stalled-path projector workload",
      "",
      `Workload: ${JSON.stringify(stalled.workload)}`,
      "",
      `Interleaved order: ${stalled.order.join(" -> ")}`,
      "",
      "| Role | Wall ms median | Wall p95 ms | CPU ms median | CPU p95 ms | Output chars |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      `| base | ${stalled.base.wallMs.median.toFixed(2)} | ${stalled.base.wallMs.p95.toFixed(2)} | ${stalled.base.cpuMs.median.toFixed(2)} | ${stalled.base.cpuMs.p95.toFixed(2)} | ${stalled.base.outputChars} |`,
      `| candidate | ${stalled.candidate.wallMs.median.toFixed(2)} | ${stalled.candidate.wallMs.p95.toFixed(2)} | ${stalled.candidate.cpuMs.median.toFixed(2)} | ${stalled.candidate.cpuMs.p95.toFixed(2)} | ${stalled.candidate.outputChars} |`,
      "",
      `The direct projector workload follows issue #235927: it streams a managed MEDIA line plus ~64 KiB of prose through the shipped createLiveAssistantTextProjection() in 4-character deltas. Base and candidate outputs matched (${stalled.outputsMatch ? "pass" : "FAIL"}); candidate median CPU was ${stalled.cpuSpeedup.toFixed(1)}x lower than base.`,
      "",
    );
  }
  if (summary.spacedBlankLines) {
    const spaced = summary.spacedBlankLines;
    lines.push(
      "## Spaced blank-line media projector workload",
      "",
      `Workload: ${JSON.stringify(spaced.workload)}`,
      "",
      `Interleaved order: ${spaced.order.join(" -> ")}`,
      "",
      "| Role | Wall ms median | Wall p95 ms | CPU ms median | CPU p95 ms | Output chars |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      `| base | ${spaced.base.wallMs.median.toFixed(2)} | ${spaced.base.wallMs.p95.toFixed(2)} | ${spaced.base.cpuMs.median.toFixed(2)} | ${spaced.base.cpuMs.p95.toFixed(2)} | ${spaced.base.outputChars} |`,
      `| candidate | ${spaced.candidate.wallMs.median.toFixed(2)} | ${spaced.candidate.wallMs.p95.toFixed(2)} | ${spaced.candidate.cpuMs.median.toFixed(2)} | ${spaced.candidate.cpuMs.p95.toFixed(2)} | ${spaced.candidate.outputChars} |`,
      "",
      `A managed MEDIA line followed by 64 prose paragraphs separated by spaced blank lines, streamed in 4-character deltas. Base and candidate outputs matched (${spaced.outputsMatch ? "pass" : "FAIL"}); candidate median CPU was ${spaced.cpuSpeedup.toFixed(1)}x lower than base.`,
      "",
    );
  }
  if (summary.unicodeBlankLineProjector) {
    const blank = summary.unicodeBlankLineProjector;
    lines.push(
      "## Direct Unicode blank-line projector contract",
      "",
      `Workload: ${JSON.stringify(blank.workload)}`,
      "",
      `Top-level managed media case: candidate live equals batch-normalized empty line: ${blank.topLevel.candidate.liveEqualsBatch ? "pass" : "FAIL"}; candidate live equals final: ${blank.topLevel.candidate.liveEqualsFinal ? "pass" : "FAIL"}; candidate live: ${JSON.stringify(blank.topLevel.candidate.live)}; candidate final: ${JSON.stringify(blank.topLevel.candidate.final)}; candidate batch: ${JSON.stringify(blank.topLevel.candidate.batch)}.`,
      "",
      `Open inline code span case: candidate live equals final equals batch equals raw source: ${blank.openCodeSpan.candidate.liveEqualsBatch && blank.openCodeSpan.candidate.liveEqualsFinal ? "pass" : "FAIL"}; candidate live: ${JSON.stringify(blank.openCodeSpan.candidate.live)}; candidate final: ${JSON.stringify(blank.openCodeSpan.candidate.final)}; candidate batch: ${JSON.stringify(blank.openCodeSpan.candidate.batch)}.`,
      "",
      blank.topLevel.base
        ? `Base top-level live: ${JSON.stringify(blank.topLevel.base.live)}; base matches batch: ${blank.baseMatchesBatch ? "yes" : "no"}; base differs from candidate: ${blank.baseDiffers ? "yes" : "no"}; base kept raw NBSP: ${blank.topLevel.baseKeepsRawBlankLine ? "yes" : "no"}.`
        : "Base projector was not run because --base-repo-dir was not provided.",
      ...(blank.openCodeSpan.base
        ? [
            "",
            `Base open-code-span live: ${JSON.stringify(blank.openCodeSpan.base.live)}; base matches batch: ${blank.openCodeSpan.baseMatchesBatch ? "yes" : "no"}; base differs from candidate: ${blank.openCodeSpan.baseDiffersFromCandidate ? "yes" : "no"}; base kept raw source: ${blank.openCodeSpan.baseKeepsRawBlankLine ? "yes" : "no"}.`,
          ]
        : []),
      "",
    );
  }
  if (summary.rolloverFlush) {
    const flush = summary.rolloverFlush;
    lines.push(
      "## UTF-16-safe rollover flush",
      "",
      `Initial live chars: ${flush.initialChars}; initial text starts with the emoji: ${flush.initialStartsWithEmoji ? "yes" : "no"}; final live chars: ${flush.finalLiveChars}; final text starts with the emoji: ${flush.finalStartsWithEmoji ? "yes" : "no"}.`,
      "",
      `Reconstructed live chars: ${flush.reconstructedChars}; reconstructed text matches live text: ${flush.reconstructedMatchesLive ? "yes" : "no"}; reconstructed text ends with both appended characters (BC): ${flush.reconstructedEndsWithBC ? "yes" : "no"}; both characters published: ${flush.publishedBothCharacters ? "pass" : "FAIL"}.`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseMode(raw: string | undefined): ProofMode {
  if (raw === undefined) {
    return "full";
  }
  assert(
    raw === "proof" || raw === "compare" || raw === "full" || raw === "direct",
    "unsupported --mode",
  );
  return raw;
}

function parsePositiveInteger(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  assert(Number.isInteger(parsed) && parsed > 0, `${label} must be a positive integer`);
  return parsed;
}

const { values } = parseArgs({
  options: {
    "repo-dir": { type: "string" },
    "base-repo-dir": { type: "string" },
    "output-dir": { type: "string" },
    mode: { type: "string" },
    lane: { type: "string" },
    "chunk-chars": { type: "string" },
    "benchmark-chunk-chars": { type: "string" },
    "trials-per-role": { type: "string" },
  },
});
assert(values["repo-dir"], "--repo-dir is required");
assert(values["output-dir"], "--output-dir is required");
const repoDir = path.resolve(values["repo-dir"]);
const baseRepoDir = values["base-repo-dir"] ? path.resolve(values["base-repo-dir"]) : undefined;
const outputDir = path.resolve(values["output-dir"]);
const mode = parseMode(values.mode);
const chunkChars = parsePositiveInteger(
  values["chunk-chars"],
  DEFAULT_CHUNK_CHARS,
  "--chunk-chars",
);
const benchmarkChunkChars = parsePositiveInteger(
  values["benchmark-chunk-chars"],
  values["chunk-chars"] ? chunkChars : 512,
  "--benchmark-chunk-chars",
);
const trialsPerRole = parsePositiveInteger(values["trials-per-role"], 3, "--trials-per-role");
const selectedLane = values.lane ?? "tts-managed-media";
assert((LANE_IDS as readonly string[]).includes(selectedLane), "unknown --lane");
const benchmarkLane = selectedLane as LaneId;
await fs.mkdir(outputDir, { recursive: true });

const proofLanes = values.lane ? [benchmarkLane] : [...LANE_IDS];
const lanes =
  mode === "proof" || mode === "full"
    ? await runProof({
        repoDir,
        outputDir,
        lanes: proofLanes,
        chunkChars,
      })
    : undefined;

const DEFAULT_COMPARISON_LANES: readonly LaneId[] = [
  "tts-managed-media",
  "settled-context-continuation",
];
const comparisonLanes = values.lane ? [benchmarkLane] : [...DEFAULT_COMPARISON_LANES];
const comparisons: LaneComparison[] = [];
if (mode === "compare" || mode === "full") {
  assert(baseRepoDir, "--base-repo-dir is required for compare and full modes");
  assert(trialsPerRole >= 3, "at least 3 trials per role are required");
  const baseOwners = await loadOwnerChunkMap(baseRepoDir);
  const candidateOwners = await loadOwnerChunkMap(repoDir);
  for (const lane of comparisonLanes) {
    const workload =
      lane === "tts-managed-media"
        ? {
            chunkChars: STALLED_BENCH_CHUNK_CHARS,
            intervalMs: STALLED_BENCH_INTERVAL_MS,
            benchmarkChars: STALLED_BENCH_SOURCE_CHARS,
            progressChars: STALLED_BENCH_PROGRESS_CHARS,
          }
        : {
            chunkChars: benchmarkChunkChars,
            intervalMs: BENCH_INTERVAL_MS,
            benchmarkChars: undefined,
            progressChars: undefined,
          };
    const candidateCalibration = await runBenchmarkCalibration({
      repoDir,
      role: "candidate",
      outputDir,
      lane,
      chunkChars: workload.chunkChars,
      intervalMs: workload.intervalMs,
      benchmarkChars: workload.benchmarkChars,
      progressChars: workload.progressChars,
      trialIndex: 0,
    });
    const baseCalibration = await runBenchmarkCalibration({
      repoDir: baseRepoDir,
      role: "base",
      outputDir,
      lane,
      chunkChars: workload.chunkChars,
      intervalMs: workload.intervalMs,
      benchmarkChars: workload.benchmarkChars,
      progressChars: workload.progressChars,
      trialIndex: 0,
    });
    const plan = planBenchProfileCapture({
      lane,
      calibrationTurnMs: Math.max(candidateCalibration.latencyMs, baseCalibration.latencyMs),
    });
    const order: Array<"base" | "candidate"> = [];
    for (let pair = 0; pair < trialsPerRole; pair += 1) {
      const first = pair % 2 === 0 ? "base" : "candidate";
      const second = first === "base" ? "candidate" : "base";
      order.push(first, second);
    }
    const trials: TrialResult[] = [];
    for (const [index, role] of order.entries()) {
      const result = await runBenchmarkTrial({
        repoDir: role === "base" ? baseRepoDir : repoDir,
        role,
        outputDir,
        lane,
        chunkChars: workload.chunkChars,
        intervalMs: workload.intervalMs,
        benchmarkChars: workload.benchmarkChars,
        progressChars: workload.progressChars,
        ownersByChunk: role === "base" ? baseOwners : candidateOwners,
        trialIndex: index,
        plan,
      });
      trials.push(result);
    }
    const base = summarizeTrials(trials.filter((trial) => trial.role === "base"));
    const candidate = summarizeTrials(trials.filter((trial) => trial.role === "candidate"));
    const workComparable =
      candidate.profile.ownerUnionSamples.median <=
      base.profile.ownerUnionSamples.median * (1 + COMPARABILITY_TOLERANCE);
    const latencyComparable =
      candidate.latencyMs.median <= base.latencyMs.median * (1 + COMPARABILITY_TOLERANCE);
    comparisons.push({
      lane,
      workload: {
        rawChars: candidateCalibration.rawSourceLength,
        chunkChars: workload.chunkChars,
        chunkIntervalMs: workload.intervalMs,
        benchmarkChars: workload.benchmarkChars,
        progressChars: workload.progressChars,
        calibrationTurnMs: Math.round(plan.calibrationTurnMs),
        candidateCalibrationTurnMs: Math.round(candidateCalibration.latencyMs),
        baseCalibrationTurnMs: Math.round(baseCalibration.latencyMs),
        expectedTurnMs: plan.expectedTurnMs,
        profileWindows: plan.windows,
        profileWindowMs: plan.windowMs,
        profileRequestedDurationMs: plan.requestedDurationMs,
        profileHeadStartMs: plan.headStartMs,
        profileTailMarginMs: plan.tailMarginMs,
        trialsPerRole,
      },
      order,
      base,
      candidate,
      acceptance: {
        functionalProofPassed: lanes !== undefined,
        workComparable,
        latencyComparable,
      },
    });
  }
}
if (mode === "direct") {
  assert(baseRepoDir, "--base-repo-dir is required for direct mode");
}

const comparisonMode = mode === "full" || mode === "compare" || mode === "direct";
const stalledProjector =
  comparisonMode && baseRepoDir
    ? await runProjectorWorkload({
        candidateRepoDir: repoDir,
        baseRepoDir,
        kind: "stalled-media",
      })
    : undefined;
const spacedBlankLines =
  comparisonMode && baseRepoDir
    ? await runProjectorWorkload({
        candidateRepoDir: repoDir,
        baseRepoDir,
        kind: "spaced-blank-lines",
      })
    : undefined;
const unicodeBlankLineProjector = await runUnicodeBlankLineWorkload({
  candidateRepoDir: repoDir,
  baseRepoDir,
});
const rolloverFlush = comparisonMode
  ? await runRolloverFlushWorkload({ candidateRepoDir: repoDir })
  : undefined;
const summary = {
  schemaVersion: 2,
  kind: "real-shipped-gateway-chat-streaming-proof",
  lanes,
  comparisons,
  ...(stalledProjector ? { stalledProjector } : {}),
  ...(spacedBlankLines ? { spacedBlankLines } : {}),
  unicodeBlankLineProjector,
  ...(rolloverFlush ? { rolloverFlush } : {}),
};
await fs.writeFile(
  path.join(outputDir, "summary.json"),
  `${JSON.stringify(summary, null, 2)}\n`,
  "utf8",
);
await fs.writeFile(path.join(outputDir, "summary.md"), renderMarkdown(summary), "utf8");
console.log(JSON.stringify(summary, null, 2));
for (const comparison of comparisons) {
  assert(
    comparison.acceptance.workComparable && comparison.acceptance.latencyComparable,
    `candidate comparison for ${comparison.lane} exceeded the 10% tolerance: owner base=${comparison.base.profile.ownerUnionSamples.median}, candidate=${comparison.candidate.profile.ownerUnionSamples.median}; latency base=${comparison.base.latencyMs.median}, candidate=${comparison.candidate.latencyMs.median}`,
  );
}
