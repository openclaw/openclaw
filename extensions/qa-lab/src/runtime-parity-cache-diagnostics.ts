import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { RuntimeParityUsage } from "./runtime-parity-usage.js";

export const QA_CACHE_OBSERVATIONS_FILE = "qa-cache-observations.jsonl";

export function cacheEvidenceHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value) ?? "null")
    .digest("hex");
}

const hash = z.string().length(64);
const tokens = z.number().int().nonnegative();
export const qaCacheObservationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("binding"), id: hash, sessionId: hash }),
  z.object({
    kind: z.literal("request"),
    id: hash,
    sessionId: hash.optional(),
    generation: hash.optional(),
    parentContextExcluded: z.literal(true).optional(),
    runtime: z.enum(["openclaw", "codex"]),
    model: z.string().optional(),
    parameters: z.record(z.string(), hash),
    input: z.array(hash),
    reasoningInput: z.array(hash).optional(),
    compaction: z.array(hash),
    previousResponseId: hash.optional(),
    affinity: hash,
    warmup: z.boolean(),
  }),
  z.object({
    kind: z.literal("response"),
    id: hash,
    responseId: hash,
    output: z.array(hash),
    compaction: z.array(hash).optional(),
    status: z.string(),
    usage: z
      .object({
        promptTokens: tokens,
        outputTokens: tokens,
        totalTokens: tokens,
        cacheRead: tokens,
        cacheWrite: tokens.optional(),
      })
      .optional(),
  }),
  z.object({
    kind: z.literal("replay"),
    id: hash,
    nativeReplay: z.literal(true).optional(),
    replayOutput: z.array(hash),
    replayInput: z.array(hash).optional(),
    replayAliases: z.record(hash, hash).optional(),
    reasoningInput: z.array(hash).optional(),
    reasoningOutput: z.array(hash).optional(),
  }),
  z.object({
    kind: z.literal("rejected"),
    id: hash,
    reason: z.enum([
      "http_401",
      "previous_response_id",
      "service_tier",
      "reasoning-stripped",
      "items-reanchored",
    ]),
  }),
  z.object({ kind: z.literal("error"), id: hash.optional(), reason: z.string() }),
]);
export type QaCacheObservation = z.infer<typeof qaCacheObservationSchema>;
type QaCacheRequest = Extract<QaCacheObservation, { kind: "request" }>;

export async function stageQaCacheObserver(outputDir: string): Promise<string> {
  const file = path.join(outputDir, "qa-cache-recorder.mjs");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(file, QA_CACHE_RECORDER);
  return pathToFileURL(file).href;
}

const QA_CACHE_RECORDER = String.raw`import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
const asOptionalRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
export function cacheEvidenceHash(value) {
  return createHash("sha256")
    .update(JSON.stringify(value) ?? "null")
    .digest("hex");
}

const CACHE_PARAMETERS = [
  "instructions",
  "tools",
  "reasoning",
  "text",
  "parallel_tool_calls",
  "service_tier",
  "prompt_cache_key",
  "prompt_cache_options",
  "prompt_cache_retention",
  "context_management",
];

function orderedNativeItem(value) {
  if (Array.isArray(value)) return value.map(orderedNativeItem);
  const object = asOptionalRecord(value);
  return object ? Object.fromEntries(Object.keys(object).sort().map((key) => [key, orderedNativeItem(object[key])])) : value;
}

function nativeItemHash(value) {
  return cacheEvidenceHash(orderedNativeItem(value));
}

function nativeOutputHash(value) {
  const item = asOptionalRecord(value);
  if (item?.type === "message") {
    const { metadata, ...replay } = item;
    const passthrough = asOptionalRecord(item.internal_chat_message_metadata_passthrough);
    if (passthrough) {
      const { content_token_count, ...retained } = passthrough;
      replay.internal_chat_message_metadata_passthrough = retained;
    }
    return nativeItemHash(replay);
  }
  if (item?.type !== "reasoning") return nativeItemHash(value);
  if (item.content == null) return nativeItemHash({ ...item, content: null });
  if (Array.isArray(item.content) && !item.content.some((part) => asOptionalRecord(part)?.type === "reasoning_text")) {
    const { content, ...replay } = item;
    return nativeItemHash(replay);
  }
  return nativeItemHash(item);
}


function count(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function compactionHashes(items) {
  return items
    .filter((item) => asOptionalRecord(item)?.type === "compaction")
    .map(cacheEvidenceHash);
}

export function startQaCacheObserver(file) {
  const observations = channel("openclaw.provider.responses");
  const pending = new Map();
  const attempts = new Map();
  const rejected = new Set();
  const record = (value) => appendFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 });
  const response = (id, value) => {
    const event = asOptionalRecord(value);
    const error = asOptionalRecord(event?.error);
    const attempt = attempts.get(id);
    if (attempt && (
      asOptionalRecord(event?.response)?.output?.length > 0 || event?.item ||
      (typeof event?.type === "string" && (event.type.endsWith(".delta") || event.type.includes("_call")))
    )) attempt.outputObserved = true;
    if (error?.code === "previous_response_not_found" && attempt?.continued && !attempt.outputObserved) {
      rejected.add(id);
      record({ kind: "rejected", id, reason: "previous_response_id" });
      return;
    }
    if (event?.type === "error" && (event.status === 401 || event.status_code === 401) && attempt && !attempt.outputObserved) {
      record({ kind: "rejected", id, reason: "http_401" });
      return;
    }
    if (event?.type === "error") throw new Error("unhandled provider error");
    if (event?.type === "response.output_item.done") {
      if (!attempt || !asOptionalRecord(event.item)) throw new Error("missing completed output item");
      (attempt.output ??= []).push(event.item);
    }
    if (event?.type && !["response.completed", "response.incomplete", "response.failed"].includes(event.type)) return;
    const body = asOptionalRecord(event?.response) ?? event;
    const outputItems = attempt?.output ?? body?.output ??
      (event?.type === "response.completed" && attempt?.warmup && !attempt.outputObserved && body?.output === undefined ? [] : undefined);
    if (!body || typeof body.id !== "string" || !Array.isArray(outputItems)) {
      throw new Error("missing terminal response");
    }
    const terminalStatus =
      event?.type === "response.completed"
        ? "completed"
        : event?.type === "response.incomplete"
          ? "incomplete"
          : event?.type === "response.failed"
            ? "failed"
            : undefined;
    if (terminalStatus && body.status !== undefined && body.status !== terminalStatus) {
      throw new Error("contradictory terminal status");
    }
    const status = body.status ?? terminalStatus ?? "unknown";
    const raw = asOptionalRecord(body.usage);
    const details = asOptionalRecord(raw?.input_tokens_details);
    const input = raw?.input_tokens;
    const output = raw?.output_tokens;
    const total = raw?.total_tokens;
    const cached = details?.cached_tokens;
    const written = details?.cache_write_tokens;
    const measured =
      count(input) &&
      count(output) &&
      count(total) &&
      count(cached) &&
      (written === undefined || count(written)) &&
      input + output === total &&
      cached + (written ?? 0) <= input;
    if (body.usage != null && !measured) throw new Error("incoherent provider usage");
    attempts.delete(id);
    record({
      kind: "response",
      id,
      responseId: cacheEvidenceHash(body.id),
      output: outputItems.map(cacheEvidenceHash),
      compaction: compactionHashes(outputItems),
      status: typeof status === "string" ? status : "unknown",
      ...(measured
        ? {
            usage: {
              promptTokens: input,
              outputTokens: output,
              totalTokens: total,
              cacheRead: cached,
              ...(written === undefined ? {} : { cacheWrite: written }),
            },
          }
        : {}),
    });
    if (attempt?.nativeInput) {
      const replayAliases = Object.fromEntries(outputItems.flatMap((item) => {
        const metadata = asOptionalRecord(item?.internal_chat_message_metadata_passthrough);
        if (item?.type !== "message" || !Array.isArray(item.content) || metadata?.content_item_kinds !== undefined) return [];
        return [[nativeOutputHash(item), nativeOutputHash({
          ...item,
          internal_chat_message_metadata_passthrough: {
            ...metadata,
            content_item_kinds: item.content.map(() => "unknown"),
          },
        })]];
      }));
      record({ kind: "replay", id, nativeReplay: true, replayInput: attempt.nativeInput, replayOutput: outputItems.map(nativeOutputHash), replayAliases });
    }
  };
  const receive = (value) => {
    let id;
    try {
      const event = asOptionalRecord(value);
      if (!event || typeof event.id !== "string") {
        throw new Error("missing request identity");
      }
      id = cacheEvidenceHash(event.id);
      if (event.kind === "binding" && typeof event.sessionId === "string") {
        record({ kind: "binding", id, sessionId: cacheEvidenceHash(event.sessionId) });
      } else if (event.kind === "request") {
        if (
          typeof event.body !== "string" ||
          typeof event.affinity !== "string" ||
          (event.runtime !== "openclaw" && event.runtime !== "codex")
        ) {
          throw new Error("missing request evidence");
        }
        const body = asOptionalRecord(JSON.parse(event.body));
        if (!body || (body.input !== undefined && !Array.isArray(body.input))) {
          throw new Error("missing request input");
        }
        const input = Array.isArray(body.input) ? body.input : [];
        attempts.set(id, { warmup: body.generate === false, continued: typeof body.previous_response_id === "string", outputObserved: false, nativeInput: event.runtime === "codex" ? input.map(nativeItemHash) : undefined });
        record({
          kind: "request",
          id,
          runtime: event.runtime,
          ...(event.runtime === "codex" && event.parentContextExcluded === true ? { parentContextExcluded: true } : {}),
          ...(typeof event.generation === "string" ? { generation: cacheEvidenceHash(event.generation) } : {}),
          ...(typeof event.sessionId === "string"
            ? { sessionId: cacheEvidenceHash(event.sessionId) }
            : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          parameters: Object.fromEntries(
            CACHE_PARAMETERS.filter((key) => Object.hasOwn(body, key)).map((key) => [
              key,
              cacheEvidenceHash(body[key]),
            ]),
          ),
          input: input.map(cacheEvidenceHash),
          compaction: compactionHashes(input),
          ...(typeof body.previous_response_id === "string"
            ? { previousResponseId: cacheEvidenceHash(body.previous_response_id) }
            : {}),
          affinity: cacheEvidenceHash(event.affinity),
          warmup: body.generate === false,
        });
      } else if (event.kind === "replay" && typeof event.body === "string") {
        const output = JSON.parse(event.body);
        if (!Array.isArray(output)) {
          throw new Error("missing replay projection");
        }
        const input = typeof event.input === "string" ? JSON.parse(event.input) : undefined;
        if (input !== undefined && !Array.isArray(input)) throw new Error("missing replay input");
        const normalized = typeof event.normalizedBody === "string" ? JSON.parse(event.normalizedBody) : output;
        if (!Array.isArray(normalized) || normalized.length !== output.length) throw new Error("Invalid replay aliases");
        const replayAliases = Object.fromEntries(output.map((item, index) => [cacheEvidenceHash(item), cacheEvidenceHash(normalized[index])]).filter(([before, after]) => before !== after));
        record({ kind: "replay", id, replayAliases, replayOutput: output.map(cacheEvidenceHash), ...(input ? { replayInput: input.map(cacheEvidenceHash) } : {}) });
      } else if (
        event.kind === "rejected" &&
        (event.status === 401 || event.reason === "previous_response_id" || event.reason === "service_tier" || event.reason === "reasoning-stripped" || event.reason === "items-reanchored")
      ) {
        rejected.add(id);
        record({
          kind: "rejected",
          id,
          reason: event.status === 401 ? "http_401" : event.reason,
        });
      } else if (event.kind === "response" && typeof event.body === "string") {
        response(id, JSON.parse(event.body));
      } else if (event.kind === "response-chunk" && typeof event.chunk === "string") {
        const text = (pending.get(id) ?? "") + event.chunk;
        if (text.length > 16 * 1024 * 1024) {
          pending.delete(id);
          throw new Error("response observation exceeded its bound");
        }
        const parts = text.split(/\r?\n\r?\n/u);
        pending.set(id, parts.pop() ?? "");
        for (const part of parts) {
          const data = part
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data || data === "[DONE]") {
            continue;
          }
          response(id, JSON.parse(data));
        }
      } else if (event.kind === "end") {
        const rest = pending.get(id)?.trim();
        pending.delete(id);
        if (!rejected.has(id) && rest && rest.startsWith("{")) {
          response(id, JSON.parse(rest));
        }
        attempts.delete(id);
      } else {
        throw new Error("unsupported observation");
      }
    } catch {
      record({ kind: "error", ...(id ? { id } : {}), reason: "Provider request or receipt observation was incomplete." });
    }
  };
  observations.subscribe(receive);
  return () => {
    observations.unsubscribe(receive);
    pending.clear();
    attempts.clear();
    rejected.clear();
  };
}

if (process.env.OPENCLAW_QA_CACHE_EVIDENCE) startQaCacheObserver(process.env.OPENCLAW_QA_CACHE_EVIDENCE);
`;

export type QaCacheContinuity = {
  comparisons: number;
  failures: string[];
  evidenceComplete: boolean;
};

export function buildQaCacheContinuity(params: {
  observations: readonly QaCacheObservation[];
  sessionHashes: readonly string[];
  runtime: string;
  expectedUsage?: RuntimeParityUsage;
}): QaCacheContinuity {
  const proof: QaCacheContinuity = { comparisons: 0, failures: [], evidenceComplete: false };
  const selected = new Set(params.sessionHashes);
  const bindings = new Map(
    params.observations
      .filter((entry) => entry.kind === "binding")
      .map((entry) => [entry.id, entry.sessionId]),
  );
  let continuityFailure: string | undefined;
  const totals = { totalTokens: 0, outputTokens: 0, cacheRead: 0, inputTokens: 0, cacheWrite: 0 };
  type Attempt = {
    request: QaCacheRequest;
    output: string[];
    outputCompaction: string[];
    replayInput: string[];
    replayOutput: string[];
    aliases: Map<string, string>;
    tracked: boolean;
    warmRead: number | null;
    checkpoints: Set<string>;
  };
  const sessions = new Map<string, Attempt>();
  const responses = new Map<string, Attempt>();
  const pending = new Map<string, Attempt | null>();
  const seen = new Set<string>();
  const rejected = new Set(
    params.observations.filter((entry) => entry.kind === "rejected").map((entry) => entry.id),
  );
  let hasRequests = false;
  const sessionFor = (request: QaCacheRequest) =>
    request.runtime === "codex" && request.generation
      ? bindings.get(request.generation)
      : request.sessionId;
  try {
    const requests = new Map(
      params.observations
        .filter((entry) => entry.kind === "request")
        .map((entry) => [entry.id, entry]),
    );
    const responseOwners = new Map(
      params.observations
        .filter((entry) => entry.kind === "response")
        .map((entry) => [entry.responseId, entry.id]),
    );
    const required = new Set(
      [...requests.values()]
        .filter(
          (request) =>
            request.runtime === params.runtime && selected.has(sessionFor(request) ?? ""),
        )
        .map((request) => request.id),
    );
    for (const id of required) {
      const reference = requests.get(id)?.previousResponseId;
      const ancestor = reference ? responseOwners.get(reference) : undefined;
      if (ancestor) {
        required.add(ancestor);
      }
    }
    const projections = new Map<string, Extract<QaCacheObservation, { kind: "replay" }>>();
    for (const entry of params.observations) {
      if (entry.kind === "replay") {
        if (projections.has(entry.id)) {
          throw new Error("Duplicate replay projection.");
        }
        projections.set(entry.id, entry);
      }
    }
    for (const entry of params.observations) {
      if (entry.kind === "binding") {
        continue;
      }
      if (entry.kind === "error") {
        const request = entry.id ? requests.get(entry.id) : undefined;
        if (
          request &&
          !required.has(request.id) &&
          (request.runtime !== params.runtime ||
            sessionFor(request) !== undefined ||
            (request.runtime === "codex" && request.parentContextExcluded === true))
        ) {
          continue;
        }
        throw new Error(entry.reason);
      }
      if (entry.kind === "replay") {
        if (!seen.has(entry.id)) {
          throw new Error("Replay projection has no captured request.");
        }
        continue;
      }
      if (entry.kind === "rejected") {
        if (!seen.has(entry.id)) {
          throw new Error("Rejection receipt has no captured request.");
        }
        continue;
      }
      if (entry.kind === "request") {
        if (seen.has(entry.id)) {
          throw new Error("Duplicate request identity.");
        }
        seen.add(entry.id);
        if (rejected.has(entry.id)) {
          continue;
        }
        const sessionId = sessionFor(entry);
        if (entry.runtime === params.runtime && entry.generation && !sessionId) {
          throw new Error("Missing native session binding.");
        }
        const tracked =
          entry.runtime === params.runtime &&
          sessionId !== undefined &&
          selected.has(sessionId) &&
          !entry.warmup;
        hasRequests ||= tracked;
        const previous = entry.previousResponseId && responses.get(entry.previousResponseId);
        if (entry.previousResponseId && !previous) {
          if (tracked) {
            throw new Error("Missing previous_response_id history.");
          }
          pending.set(entry.id, null);
          continue;
        }
        const projection = projections.get(entry.id);
        const nativeInput =
          entry.runtime === "codex" && projection?.nativeReplay
            ? projection.replayInput
            : undefined;
        const comparedEntry = nativeInput
          ? {
              ...entry,
              input: nativeInput,
              compaction: entry.compaction.map(
                (item) => nativeInput[entry.input.indexOf(item)] ?? item,
              ),
            }
          : entry;
        const request = previous
          ? {
              ...comparedEntry,
              model: entry.model ?? previous.request.model,
              input: [...previous.request.input, ...previous.output, ...comparedEntry.input],
              compaction: [
                ...previous.request.compaction,
                ...previous.outputCompaction,
                ...comparedEntry.compaction,
              ],
            }
          : comparedEntry;
        const changedParameter = (before: QaCacheRequest) =>
          Object.keys({ ...before.parameters, ...request.parameters }).find(
            (key) => before.parameters[key] !== request.parameters[key],
          );
        const referencedWarmup =
          previous &&
          previous.request.warmup &&
          previous.request.model === request.model &&
          !request.compaction.some((item) => !previous.request.compaction.includes(item))
            ? previous
            : undefined;
        const prior = tracked ? (sessions.get(sessionId!) ?? referencedWarmup) : undefined;
        const checkpoints =
          prior && prior.request.model === request.model ? prior.checkpoints : new Set<string>();
        const sameLineage =
          prior &&
          prior.request.model === request.model &&
          !request.compaction.some((item) => !checkpoints.has(item));
        if (tracked && !request.model) {
          throw new Error("Missing model identity.");
        }
        for (const baseline of [
          sameLineage ? prior : undefined,
          tracked && prior !== referencedWarmup ? referencedWarmup : undefined,
        ]) {
          if (!baseline) {
            continue;
          }
          if (baseline.request.affinity !== request.affinity) {
            continuityFailure ??= "Cache affinity changed.";
          }
          const changed = changedParameter(baseline.request);
          if (changed) {
            continuityFailure ??= changed + " changed";
          }
        }
        if (sameLineage) {
          const comparedRequest =
            referencedWarmup && prior !== referencedWarmup ? referencedWarmup.request : request;
          const histories = [[...prior.request.input, ...prior.output]];
          if (!comparedRequest.previousResponseId && entry.runtime === "openclaw") {
            histories.push([...prior.replayInput, ...prior.replayOutput]);
          }
          const matches = (history: string[]) =>
            history.length <= comparedRequest.input.length &&
            history.every(
              (item, index) =>
                comparedRequest.input[index] === item ||
                comparedRequest.input[index] === prior.aliases.get(item),
            );
          const checkpoint = !comparedRequest.previousResponseId
            ? prior.request.compaction.at(-1)
            : undefined;
          let matched = false;
          for (const history of histories) {
            const boundary = checkpoint === undefined ? -1 : history.indexOf(checkpoint);
            if (matches(history) || (boundary >= 0 && matches(history.slice(boundary)))) {
              matched = true;
              if (history.length > 0 && !prior.request.warmup) {
                proof.comparisons++;
                break;
              }
            }
          }
          if (!matched) {
            continuityFailure ??= "Previous provider history was rewritten.";
          }
        }
        for (const item of request.compaction) {
          checkpoints.add(item);
        }
        const projectedInput = projections.get(entry.id)?.replayInput;
        const attempt: Attempt = {
          request,
          checkpoints,
          output: [],
          outputCompaction: [],
          replayInput:
            entry.runtime === "codex"
              ? request.input
              : previous
                ? [
                    ...previous.replayInput,
                    ...previous.replayOutput,
                    ...(projectedInput ?? entry.input),
                  ]
                : (projectedInput ?? entry.input),
          replayOutput: [],
          aliases: new Map(previous ? previous.aliases : []),
          tracked,
          warmRead:
            referencedWarmup && referencedWarmup.warmRead !== null
              ? Math.max(sameLineage ? (prior.warmRead ?? 0) : 0, referencedWarmup.warmRead)
              : sameLineage
                ? prior.warmRead
                : null,
        };
        if (tracked) {
          sessions.set(sessionId!, attempt);
        }
        pending.set(entry.id, attempt);
        continue;
      }
      if (!pending.has(entry.id)) {
        throw new Error("Terminal receipt has no captured request.");
      }
      const attempt = pending.get(entry.id);
      pending.delete(entry.id);
      if (!attempt) {
        continue;
      }
      const projection = projections.get(entry.id);
      attempt.output =
        attempt.request.runtime === "codex" && projection?.nativeReplay
          ? projection.replayOutput
          : entry.output;
      attempt.outputCompaction = (entry.compaction ?? []).map(
        (item) => attempt.output[entry.output.indexOf(item)] ?? item,
      );
      attempt.replayOutput =
        attempt.request.runtime === "openclaw"
          ? (projections.get(entry.id)?.replayOutput ?? entry.output)
          : attempt.output;
      for (const [before, after] of Object.entries(projection?.replayAliases ?? {})) {
        attempt.aliases.set(before, after);
      }
      const usage = entry.usage;
      if (attempt.request.warmup && entry.status !== "completed") {
        continue;
      }
      if (
        required.has(entry.id) &&
        ((entry.status !== "completed" && entry.status !== "incomplete") ||
          (!attempt.request.warmup && !usage))
      ) {
        throw new Error("Missing or incoherent provider usage.");
      }
      responses.set(entry.responseId, attempt);
      if (!attempt.tracked || !usage) {
        if (attempt.request.warmup && usage) {
          const warmed = usage.cacheRead + (usage.cacheWrite ?? 0);
          attempt.warmRead = warmed > 0 ? warmed : null;
        }
        continue;
      }
      totals.totalTokens += usage.totalTokens;
      totals.outputTokens += usage.outputTokens;
      totals.cacheRead += usage.cacheRead;
      totals.cacheWrite += usage.cacheWrite ?? 0;
      totals.inputTokens += usage.promptTokens - usage.cacheRead - (usage.cacheWrite ?? 0);
      if (
        attempt.warmRead !== null &&
        (usage.cacheRead < attempt.warmRead || (usage.cacheRead === 0 && usage.promptTokens > 0))
      ) {
        continuityFailure ??= "Measured post-warm cache loss.";
      }
      if (usage.cacheRead > 0 || (usage.cacheWrite ?? 0) > 0) {
        attempt.warmRead = Math.max(
          attempt.warmRead ?? 0,
          usage.cacheRead + (usage.cacheWrite ?? 0),
        );
      }
    }
    if (!hasRequests || [...pending.keys()].some((id) => required.has(id))) {
      throw new Error("Missing provider request or terminal receipt for selected sessions.");
    }
    for (const key of [
      "totalTokens",
      "outputTokens",
      "cacheRead",
      "inputTokens",
      "cacheWrite",
    ] as const) {
      if (
        params.expectedUsage &&
        !(key === "cacheWrite" && params.expectedUsage.cacheWrite === undefined) &&
        totals[key] !== params.expectedUsage[key]
      ) {
        throw new Error("Captured " + key + " does not reconcile with selected-session usage.");
      }
    }
    proof.evidenceComplete = true;
    if (continuityFailure) {
      proof.failures.push(continuityFailure);
    }
  } catch (error) {
    proof.failures.push(error instanceof Error ? error.message : "Invalid cache evidence.");
  }
  return proof;
}

export async function captureQaCacheContinuity(params: {
  evidencePath?: string;
  sessionIds: readonly string[];
  runtime: string;
  expectedUsage: RuntimeParityUsage;
}): Promise<QaCacheContinuity | undefined> {
  if (!params.evidencePath) {
    return undefined;
  }
  try {
    const text = await fs.readFile(params.evidencePath, "utf8");
    return buildQaCacheContinuity({
      observations: text
        .split("\n")
        .filter(Boolean)
        .map((line) => qaCacheObservationSchema.parse(JSON.parse(line))),
      sessionHashes: params.sessionIds.map(cacheEvidenceHash),
      runtime: params.runtime,
      expectedUsage: params.expectedUsage,
    });
  } catch {
    return {
      comparisons: 0,
      evidenceComplete: false,
      failures: ["Provider cache evidence is missing, unreadable, or invalid."],
    };
  }
}

export type RuntimeParityCacheMiss = {
  turn: number;
  inputTokens: number;
  cacheRead: number;
  cacheWrite: number;
};

export type RuntimeParityCacheDiagnostics = {
  continuity?: QaCacheContinuity;
  assistantTurns: number;
  cacheTelemetryTurns: number;
  cacheHitTurns: number;
  cacheWriteTurns: number;
  cacheMisses: RuntimeParityCacheMiss[];
  cacheMissInputTokens: number;
  unmeasuredPostWarmTurns: number[];
};

/** Detect complete cache losses only after this conversation has actually warmed its cache. */
export function buildRuntimeParityCacheDiagnostics(
  turns: readonly RuntimeParityUsage[],
): RuntimeParityCacheDiagnostics {
  const diagnostics: RuntimeParityCacheDiagnostics = {
    assistantTurns: turns.length,
    cacheTelemetryTurns: 0,
    cacheHitTurns: 0,
    cacheWriteTurns: 0,
    cacheMisses: [],
    cacheMissInputTokens: 0,
    unmeasuredPostWarmTurns: [],
  };
  let cacheWasWarmed = false;

  for (const [index, usage] of turns.entries()) {
    const cacheRead = usage.cacheRead;
    const cacheWrite = usage.cacheWrite;
    const cacheWasWarmBeforeTurn = cacheWasWarmed;
    if (cacheRead !== undefined && cacheRead > 0) {
      diagnostics.cacheHitTurns += 1;
      cacheWasWarmed = true;
    }
    if (cacheWrite !== undefined && cacheWrite > 0) {
      diagnostics.cacheWriteTurns += 1;
      cacheWasWarmed = true;
    }
    if (cacheRead === undefined || cacheWrite === undefined) {
      if (cacheWasWarmBeforeTurn) {
        diagnostics.unmeasuredPostWarmTurns.push(index + 1);
      }
      continue;
    }
    diagnostics.cacheTelemetryTurns += 1;
    const missedInputTokens = usage.inputTokens + cacheWrite;
    // A zero-read rewrite still reprocesses the entire prefix; the write only
    // repopulates the cache for a later turn and must not conceal this miss.
    if (cacheWasWarmBeforeTurn && cacheRead === 0 && missedInputTokens > 0) {
      diagnostics.cacheMisses.push({
        turn: index + 1,
        inputTokens: missedInputTokens,
        cacheRead,
        cacheWrite,
      });
      diagnostics.cacheMissInputTokens += missedInputTokens;
    }
  }

  return diagnostics;
}
