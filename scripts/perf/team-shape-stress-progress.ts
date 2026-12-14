import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  summarizeMockInferenceRequest,
  type MockInferenceFacts,
} from "../e2e/lib/mock-inference-facts.ts";
import {
  isRequestBodyTooLargeError,
  readBody,
  readMockOpenAiHttpLimits,
} from "../e2e/lib/mock-openai-http.mjs";

const progressFile = "stress-progress.jsonl";

type RequestSize = { bytes: number; round: number | null };

export function createTeamStressProgress(output: string, resetEveryRounds: number) {
  const requestMaxBytes =
    resetEveryRounds === 0 && process.env.OPENCLAW_MOCK_OPENAI_REQUEST_MAX_BYTES === undefined
      ? 32 * 1024 ** 2
      : readMockOpenAiHttpLimits().requestMaxBytes;
  const largestRequests: Partial<Record<MockInferenceFacts["purpose"], RequestSize>> = {};
  let rejection: { declaredBytes: number | null; round: number | null } | undefined;
  const active = new Set<{ started: number }>();
  let completedRounds = 0;
  let completedTurns = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let rpcErrors = 0;
  return {
    requestMaxBytes,
    recordRequest(purpose: MockInferenceFacts["purpose"], bytes: number, round: number | null) {
      if (bytes > (largestRequests[purpose]?.bytes ?? 0)) {
        largestRequests[purpose] = { bytes, round };
      }
    },
    rejectRequest(declaredBytes: number | null, round: number | null) {
      rejection ??= { declaredBytes, round };
    },
    beginRpc(method: string, started: number) {
      if (method.endsWith(".subscribe") || method.endsWith(".unsubscribe")) {
        return undefined;
      }
      const request = { started };
      active.add(request);
      return () => active.delete(request);
    },
    rpcFailed() {
      rpcErrors++;
    },
    completeRound(turns: number, sample: { toolCalls: number; toolResults: number }) {
      completedRounds++;
      completedTurns += turns;
      toolCalls += sample.toolCalls;
      toolResults += sample.toolResults;
    },
    checkpoint(elapsedMs: number, committedWrites: number, failure?: string) {
      const now = performance.now();
      const activeRpcAgesMs = [...active]
        .map(({ started }) => Math.round(now - started))
        .toSorted((a, b) => a - b);
      const sample = {
        elapsedMs,
        completedRounds,
        completedTurns,
        toolCalls,
        toolResults,
        committedWrites,
        rpcErrors,
        activeRpcAgesMs,
        requestMaxBytes,
        largestRequests,
        rejection,
        failure: rejection ? "mock-request-too-large" : failure,
      };
      appendFileSync(path.join(output, progressFile), JSON.stringify(sample) + "\n");
    },
  };
}

export async function readBenchmarkInference(
  req: NodeJS.ReadableStream & { headers: { "content-length"?: string } },
  round: number | undefined,
  progress: ReturnType<typeof createTeamStressProgress> | undefined,
  replayMaxBytes: number | undefined,
) {
  const requestMaxBytes = replayMaxBytes ?? progress?.requestMaxBytes;
  let raw: string;
  try {
    raw = await readBody(req, requestMaxBytes === undefined ? undefined : { requestMaxBytes });
  } catch (error) {
    if (progress && isRequestBodyTooLargeError(error)) {
      const length = Number(req.headers["content-length"]);
      progress.rejectRequest(Number.isSafeInteger(length) ? length : null, round ?? null);
    }
    throw error;
  }
  const body: unknown = JSON.parse(raw);
  const facts = summarizeMockInferenceRequest(body);
  if (progress) {
    const length = Number(req.headers["content-length"]);
    progress.recordRequest(
      facts.purpose,
      Number.isSafeInteger(length) ? length : Buffer.byteLength(raw),
      round ?? null,
    );
  }
  return { body, facts };
}

export function readStressProgress(resultDir: string): unknown {
  const file = path.join(resultDir, progressFile);
  if (!existsSync(file)) {
    return undefined;
  }
  const lines = readFileSync(file, "utf8").split("\n");
  const last = lines.at(-2);
  return last ? JSON.parse(last) : undefined;
}
