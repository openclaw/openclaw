// Import-safe test fixture: only Node built-ins and inert declarations. The server
// starts only through an explicit call after the proof isolates its environment.
// It serves the mock-openai Responses route and the mock Anthropic Messages route
// the QA Gateway config points at the same origin, so one held process sees every
// request either model sends.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import {
  CHECKPOINT_INSTRUCTION_OPENING,
  COMPACTION_PROOF_MODEL_ID,
} from "./gateway-compaction-provider.fixture.js";

export const CHECKPOINT_SMALL_MODEL_ID = COMPACTION_PROOF_MODEL_ID;
export const CHECKPOINT_LARGE_MODEL_ID = "claude-opus-4-8";

/** The fixed checkpoint headings the summary instruction requires, in order. */
export const CHECKPOINT_PROOF_SECTIONS = [
  "Goal",
  "Pending asks",
  "In progress",
  "Next",
  "Done",
  "Decisions",
  "Constraints",
  "Exact identifiers",
  "Unverified",
] as const;

export const CHECKPOINT_REGENERATION_MARKER = "Your previous reply was not accepted";

const INDEX_LINE = /^\[m:(\d+) (User|Inter-session input)\] ?(.*)$/;
const PREVIOUS_CHECKPOINT = /<previous-checkpoint>\n([\s\S]*?)\n<\/previous-checkpoint>/;
const SENTINEL = /QA-CKPT-END-[A-Za-z0-9]+-\d+/g;

export type CheckpointSummaryReply = "valid" | "empty" | "length" | "rate-limited";
export type CheckpointRoute = "responses" | "anthropic-messages";

export type CheckpointProviderRequest = {
  sequence: number;
  caseId: string;
  turnToken?: string;
  route: CheckpointRoute;
  model: string;
  kind: "agent" | "summary" | "other";
  bytes: number;
  /** Provider-native server compaction (context management or a compaction item) in the body. */
  serverCompaction: boolean;
  outcome: "reply" | "overflow" | CheckpointSummaryReply;
  /** Checkpoint sentinels present anywhere in the request body. */
  carriedSentinels: string[];
  /** The instruction from its opening sentence on. */
  instruction?: string;
  /** Text the transport put before the instruction in the same item (a timestamp envelope). */
  instructionPrefix?: string;
  indexLines?: string[];
  indexRefs?: number[];
  previousCheckpoint?: string;
  /** The checkpoint text this request was answered with (valid summaries only). */
  checkpoint?: string;
  sentinel?: string;
};

/** Mutable per-case behavior; the proof drives one session at a time. */
export type CheckpointCasePlan = {
  caseId: string;
  currentToken?: string;
  fillChars: number;
  overflowNextAgentRequest: boolean;
  summaryReplies: CheckpointSummaryReply[];
  validSummaries: number;
};

export function createCheckpointCasePlan(caseId: string): CheckpointCasePlan {
  assert.match(caseId, /^[a-z0-9]+$/, "Case ids must be token-safe");
  return {
    caseId,
    fillChars: 0,
    overflowNextAgentRequest: false,
    summaryReplies: [],
    validSummaries: 0,
  };
}

function checkpointSentinel(caseId: string, generation: number) {
  return `QA-CKPT-END-${caseId}-${generation}`;
}

/**
 * Distinct pseudo-random words in short lines, seeded per turn. Repeated text would trip
 * the runtime's assistant repetition guard and end the turn with an error.
 */
function filler(chars: number, seed: string) {
  let state = 2166136261;
  for (const char of seed) {
    state = Math.imul(state ^ char.charCodeAt(0), 16777619) >>> 0;
  }
  const words: string[] = [];
  let length = 0;
  while (length < chars) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const word = state.toString(36);
    words.push(words.length % 12 === 11 ? `${word}\n` : `${word} `);
    length += word.length + 1;
  }
  return words.join("").slice(0, chars);
}

function parseSections(text: string) {
  const sections = new Map<string, string[]>(
    CHECKPOINT_PROOF_SECTIONS.map((section) => [section, []]),
  );
  let current: string[] | undefined;
  for (const line of text.split("\n")) {
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading) {
      current = sections.get(heading[1]!);
      continue;
    }
    if (current && line.trim() && line.trim() !== "(none)") {
      current.push(line);
    }
  }
  return sections;
}

/**
 * A valid checkpoint: every heading, each index ref cited under Pending asks, and an
 * end sentinel. A previous checkpoint is updated in place: its items stay word for word.
 */
function buildProofCheckpoint(params: {
  previous?: string;
  refs: readonly number[];
  caseId: string;
  generation: number;
}) {
  const sections = parseSections(params.previous ?? "");
  const cited = new Set(
    [...(params.previous ?? "").matchAll(/\[m:(\d+)\]/g)].map((match) => Number(match[1])),
  );
  const add = (section: (typeof CHECKPOINT_PROOF_SECTIONS)[number], line: string) =>
    sections.get(section)!.push(line);
  if (sections.get("Goal")!.length === 0) {
    add("Goal", "- Keep the QA checkpoint proof session coherent.");
  }
  for (const ref of params.refs) {
    if (!cited.has(ref)) {
      add("Pending asks", `- Acknowledge the note in [m:${ref}].`);
    }
  }
  if (sections.get("Constraints")!.length === 0) {
    add("Constraints", "- Reply with plain text only.");
  }
  if (sections.get("Exact identifiers")!.length === 0) {
    add("Exact identifiers", `- QA case ${params.caseId}`);
  }
  add("Done", `- Checkpoint generation ${params.generation} recorded.`);
  add("Unverified", `- ${checkpointSentinel(params.caseId, params.generation)}`);
  return CHECKPOINT_PROOF_SECTIONS.map((section) => {
    const lines = sections.get(section)!;
    return `## ${section}\n${lines.length > 0 ? lines.join("\n") : "(none)"}`;
  }).join("\n\n");
}

function writeJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function writeEvents(
  response: ServerResponse,
  events: readonly ({ type: string } & Record<string, unknown>)[],
  named: boolean,
) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  response.end(
    events
      .map((event) => {
        const data = `data: ${JSON.stringify(event)}\n\n`;
        return named ? `event: ${event.type}\n${data}` : data;
      })
      .join("") + (named ? "" : "data: [DONE]\n\n"),
  );
}

/**
 * Usage the runtime anchors its next pressure estimate to. It must track the request's
 * real size (about 4 bytes per token): a constant would hide every threshold crossing.
 */
type ProofUsage = { input: number; output: number };

function writeResponses(
  response: ServerResponse,
  text: string,
  terminal: "completed" | "length",
  tokens: ProofUsage,
) {
  const message = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const output = text ? [message] : [];
  const usage = {
    input_tokens: tokens.input,
    output_tokens: tokens.output,
    total_tokens: tokens.input + tokens.output,
  };
  writeEvents(
    response,
    [
      ...(text
        ? [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...message, status: "in_progress", content: [] },
            },
            { type: "response.output_item.done", output_index: 0, item: message },
          ]
        : []),
      terminal === "completed"
        ? {
            type: "response.completed",
            response: { id: `resp_${randomUUID()}`, status: "completed", output, usage },
          }
        : {
            type: "response.incomplete",
            response: {
              id: `resp_${randomUUID()}`,
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output,
              usage,
            },
          },
    ],
    false,
  );
}

function writeAnthropic(
  response: ServerResponse,
  model: string,
  text: string,
  stopReason: "end_turn" | "max_tokens",
  tokens: ProofUsage,
) {
  const blocks = text
    ? [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
      ]
    : [];
  writeEvents(
    response,
    [
      {
        type: "message_start",
        message: {
          id: `msg_${randomUUID()}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: tokens.input, output_tokens: 1 },
        },
      },
      ...blocks,
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: tokens.output },
      },
      { type: "message_stop" },
    ],
    true,
  );
}

function writeOverflow(response: ServerResponse, route: CheckpointRoute) {
  if (route === "anthropic-messages") {
    writeJson(response, 400, {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "prompt is too long: 1100000 tokens > 1048576 maximum",
      },
    });
    return;
  }
  writeJson(response, 400, {
    error: {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "This model's maximum context length was exceeded.",
    },
  });
}

export async function startCheckpointProofProvider(
  isRecord: (value: unknown) => value is Record<string, unknown>,
) {
  let plan: CheckpointCasePlan | undefined;
  const requests: CheckpointProviderRequest[] = [];
  const pending = new Set<Promise<void>>();
  const errors: string[] = [];
  const textOf = (value: unknown): string => {
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(textOf).join("\n");
    }
    return isRecord(value) ? textOf(value.text ?? value.content) : "";
  };
  const server = createServer((request, response) => {
    const work = (async () => {
      if (request.method === "GET" && request.url === "/v1/models") {
        writeJson(response, 200, {
          data: [CHECKPOINT_SMALL_MODEL_ID, CHECKPOINT_LARGE_MODEL_ID].map((id) => ({
            id,
            object: "model",
          })),
        });
        return;
      }
      assert.equal(request.method, "POST", "Unexpected provider HTTP method");
      const route: CheckpointRoute | undefined =
        request.url === "/v1/responses"
          ? "responses"
          : request.url === "/v1/messages"
            ? "anthropic-messages"
            : undefined;
      assert.ok(route, `Unexpected provider HTTP route ${request.url}`);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        assert.ok(bytes <= 32 * 1024 * 1024, "Provider request exceeded fixture bound");
        chunks.push(buffer);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body: unknown = JSON.parse(raw);
      assert.ok(isRecord(body), "Provider request must be an object");
      const active = plan;
      assert.ok(active, "Provider request arrived outside an owned case");
      assert.ok(requests.length < 2_000, "Unexpected provider retry loop");
      const model = typeof body.model === "string" ? body.model : "";
      const items = (
        route === "responses"
          ? Array.isArray(body.input)
            ? body.input
            : []
          : Array.isArray(body.messages)
            ? body.messages
            : []
      ).filter(isRecord);
      const userTexts = items.filter((item) => item.role === "user").map(textOf);
      const instructionItem = userTexts.find((text) =>
        text.includes(CHECKPOINT_INSTRUCTION_OPENING),
      );
      const instructionStart = instructionItem?.indexOf(CHECKPOINT_INSTRUCTION_OPENING) ?? 0;
      const instruction = instructionItem?.slice(instructionStart);
      const serverCompaction =
        "context_management" in body ||
        /"type":"compaction[a-z_]*"/.test(raw) ||
        /"type":"compact_\d+"/.test(raw);
      const record: CheckpointProviderRequest = {
        sequence: requests.length + 1,
        caseId: active.caseId,
        turnToken: active.currentToken,
        route,
        model,
        kind: instruction
          ? "summary"
          : active.currentToken && userTexts.some((text) => text.includes(active.currentToken!))
            ? "agent"
            : "other",
        bytes,
        serverCompaction,
        outcome: "reply",
        carriedSentinels: [...new Set(raw.match(SENTINEL) ?? [])],
      };
      requests.push(record);
      const reply = (text: string, length = false) => {
        const tokens = {
          input: Math.ceil(bytes / 4),
          output: Math.max(1, Math.ceil(text.length / 4)),
        };
        if (route === "responses") {
          writeResponses(response, text, length ? "length" : "completed", tokens);
        } else {
          writeAnthropic(response, model, text, length ? "max_tokens" : "end_turn", tokens);
        }
      };
      if (instruction) {
        const indexStart = instruction.lastIndexOf("\nMessage index (");
        const indexLines = (indexStart < 0 ? "" : instruction.slice(indexStart))
          .split("\n")
          .filter((line) => INDEX_LINE.test(line));
        const refs = indexLines.map((line) => Number(INDEX_LINE.exec(line)![1]));
        const previous = PREVIOUS_CHECKPOINT.exec(instruction)?.[1];
        Object.assign(record, {
          instruction,
          instructionPrefix: instructionItem!.slice(0, instructionStart),
          indexLines,
          indexRefs: refs,
          ...(previous === undefined ? {} : { previousCheckpoint: previous }),
        });
        const outcome = active.summaryReplies.shift() ?? "valid";
        record.outcome = outcome;
        if (outcome === "empty") {
          reply("");
          return;
        }
        if (outcome === "rate-limited") {
          writeJson(response, 429, {
            error: { code: "rate_limit_exceeded", message: "Rate limit reached for requests" },
          });
          return;
        }
        if (outcome === "length") {
          reply("## Goal\n- Keep the QA checkpoint proof", true);
          return;
        }
        const generation = active.validSummaries + 1;
        const checkpoint = buildProofCheckpoint({
          previous,
          refs,
          caseId: active.caseId,
          generation,
        });
        active.validSummaries = generation;
        record.checkpoint = checkpoint;
        record.sentinel = checkpointSentinel(active.caseId, generation);
        reply(checkpoint);
        return;
      }
      if (record.kind === "agent" && active.overflowNextAgentRequest) {
        active.overflowNextAgentRequest = false;
        record.outcome = "overflow";
        writeOverflow(response, route);
        return;
      }
      reply(
        record.kind === "agent"
          ? `ACK ${active.currentToken}${active.fillChars > 0 ? `\n${filler(active.fillChars, active.currentToken!)}` : ""}`
          : "OK",
      );
    })().catch((error: unknown) => {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) {
        writeJson(response, 500, { error: { message: "checkpoint proof fixture failure" } });
      } else if (!response.destroyed) {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  assert.ok(address && typeof address !== "string", "Provider did not bind loopback");
  return {
    /** Responses base; the QA config derives the Anthropic base by dropping `/v1`. */
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    errors,
    arm(next: CheckpointCasePlan) {
      plan = next;
    },
    async stop() {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      await closed.promise;
      await Promise.all(pending);
    },
  };
}
