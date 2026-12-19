import { expect, it } from "vitest";
import { WORKER_TERMINAL_EVIDENCE_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
  buildWorkerProcessTurn,
  parseWorkerProcessMessage,
  parseWorkerProcessRequest,
} from "./worker-process-protocol.js";
import { createWorkerLaunchDescriptorForTest } from "./worker-process.test-support.js";

type Fields = Record<string, unknown>;
function parseRuntimeResult(result: unknown) {
  const message = parseWorkerProcessMessage({
    type: "result",
    turnId: "turn-1",
    result,
    retainWorker: false,
  });
  return message?.type === "result" ? message.result : null;
}

function inheritedRecord(prototype: Fields, ownFields: Fields): Fields {
  return Object.assign(Object.create(prototype) as Fields, ownFields);
}

function expectRejectedMessages(...frames: unknown[]) {
  for (const frame of frames) {
    expect(parseWorkerProcessMessage(frame)).toBeNull();
  }
}

it.each([
  { status: "completed", transcriptLeafId: null, transcriptNextSeq: 1 },
  { status: "failed", reason: "turn-failed", transcriptLeafId: "leaf", transcriptNextSeq: 2 },
  { status: "failed", reason: "node-lost", transcriptLeafId: "leaf", transcriptNextSeq: 2 },
  { status: "fenced", reason: "credential-replaced" },
  { status: "not-started", reason: "admission-deadline", errorText: "admission timed out" },
])("only retains workers after started $status results", (result) => {
  expect(parseRuntimeResult(result)).toStrictEqual(result);
  const canRetain = result.status === "completed" || result.reason === "turn-failed";
  for (const options of [{}, { retention: "background" }, { retention: "idle" }]) {
    for (const retainWorker of [false, true]) {
      const frame = { type: "result", turnId: "turn-1", result, retainWorker, ...options };
      const valid = retainWorker ? canRetain : !("retention" in options);
      expect(parseWorkerProcessMessage(frame)).toStrictEqual(valid ? frame : null);
    }
  }
});

it("accepts only exact idle readiness for a bounded turn identity", () => {
  const ready = { type: "idle-ready", turnId: "turn-1" };
  expect(parseWorkerProcessMessage(ready)).toEqual(ready);
  expectRejectedMessages(
    { ...ready, retainWorker: true },
    { ...ready, turnId: "" },
    inheritedRecord({ type: "idle-ready" }, { turnId: "turn-1" }),
  );
});

it("rejects request discriminators inherited alongside the wrong own keys", () => {
  const request = inheritedRecord({ type: "cancel" }, { turnId: "turn-1", unexpected: true });

  expect(() => parseWorkerProcessRequest(request)).toThrow("invalid managed worker request");
});

it("rejects an inherited discriminator for a fenced result", () => {
  const result = inheritedRecord(
    { status: "fenced" },
    { reason: "credential-replaced", unexpected: true },
  );
  expect(parseRuntimeResult(result)).toBeNull();
});

it("accepts bounded process observation frames and rejects mixed owner operations", () => {
  const request = {
    type: "process",
    requestId: "read-1",
    environmentId: "environment-1",
    sessionId: "session-1",
    ownerEpoch: 1,
    operation: { action: "list" },
  };
  expect(parseWorkerProcessRequest(request)).toEqual(request);
  for (const invalid of [
    { ...request, turnId: "another-turn" },
    { ...request, operation: { action: "stop", processId: "build" } },
    inheritedRecord(
      { environmentId: request.environmentId },
      { ...request, environmentId: undefined },
    ),
  ]) {
    expect(() => parseWorkerProcessRequest(invalid)).toThrow();
  }
  const response = {
    type: "process-result",
    requestId: "read-1",
    result: { sessionId: "session-1", processes: [], truncated: false },
  };
  expect(parseWorkerProcessMessage(response)).toEqual(response);
  expectRejectedMessages(
    { ...response, error: "mixed result" },
    { type: "process-result", requestId: "read-1", error: "x".repeat(513) },
  );
});

it("requests terminal evidence only from a bundle that advertises it", () => {
  const descriptor = createWorkerLaunchDescriptorForTest();
  const current = buildWorkerProcessTurn(descriptor, false, false, false, true);
  expect(current).toMatchObject({ terminalEvidence: true });
  expect(parseWorkerProcessRequest(structuredClone(current))).toEqual(current);
  const legacyBundle = {
    ...descriptor,
    admission: {
      ...descriptor.admission,
      handshake: {
        ...descriptor.admission.handshake,
        protocolFeatures: descriptor.admission.handshake.protocolFeatures.filter(
          (feature) => feature !== WORKER_TERMINAL_EVIDENCE_PROTOCOL_FEATURE,
        ),
      },
    },
  };
  const legacy = buildWorkerProcessTurn(legacyBundle, false, false, false, true);
  expect(legacy).not.toHaveProperty("terminalEvidence");
  expect(parseWorkerProcessRequest(structuredClone(legacy))).toEqual(legacy);
  expect(() => parseWorkerProcessRequest({ ...current, terminalEvidence: false })).toThrow(
    "invalid managed worker request",
  );
});

it("accepts terminal evidence only on the result that presents it", () => {
  const transcript = { transcriptLeafId: "leaf", transcriptNextSeq: 2 };
  const toolFailure = {
    toolName: "exec",
    executionStarted: false,
    validationErrorSummary: "command: must be string",
    terminalDiagnostic: {
      kind: "process",
      sessionId: "proc-1",
      reason: { kind: "exit", exitCode: 3 },
    },
  };
  for (const result of [
    { status: "completed", ...transcript, cutoffOutcome: "partial" },
    { status: "completed", ...transcript, cutoffOutcome: "summary" },
    { status: "completed", ...transcript, toolFailure },
    { status: "failed", reason: "turn-failed", ...transcript, toolFailure },
    { status: "failed", reason: "turn-failed", ...transcript, missingAnswer: "missing" },
    { status: "failed", reason: "turn-failed", ...transcript, missingAnswer: "output-limit" },
    {
      status: "failed",
      reason: "turn-failed",
      ...transcript,
      toolFailure,
      missingAnswer: "missing-after-side-effects",
    },
  ]) {
    expect(parseRuntimeResult(result)).toStrictEqual(result);
  }
  for (const result of [
    { status: "completed", ...transcript, cutoffOutcome: "truncated" },
    { status: "failed", reason: "turn-failed", ...transcript, cutoffOutcome: "partial" },
    { status: "failed", reason: "node-lost", ...transcript, toolFailure },
    { status: "completed", ...transcript, missingAnswer: "missing" },
    { status: "failed", reason: "turn-failed", ...transcript, missingAnswer: "empty" },
    {
      status: "failed",
      reason: "turn-failed",
      ...transcript,
      toolFailure: { ...toolFailure, raw: "x" },
    },
    {
      status: "failed",
      reason: "turn-failed",
      ...transcript,
      toolFailure: { ...toolFailure, error: "x".repeat(2_001) },
    },
  ]) {
    expect(parseRuntimeResult(result)).toBeNull();
  }
});

it("preserves a bounded incarnation only on requester process operations", () => {
  const base = {
    type: "process",
    requestId: "request-1",
    environmentId: "environment-1",
    sessionId: "session-1",
    ownerEpoch: 1,
  };
  for (const action of ["list-requesters", "stop-requester"]) {
    const operation = {
      action,
      requester: { profileId: "person" },
      expectedLifecycleRevision: "revision-1",
    };
    expect(parseWorkerProcessRequest({ ...base, operation })).toEqual({ ...base, operation });
    for (const invalid of ["", " revision-1 ", "x".repeat(257)]) {
      expect(() =>
        parseWorkerProcessRequest({
          ...base,
          operation: { ...operation, expectedLifecycleRevision: invalid },
        }),
      ).toThrow();
    }
  }
  expect(() =>
    parseWorkerProcessRequest({
      ...base,
      operation: { action: "list", expectedLifecycleRevision: "revision-1" },
    }),
  ).toThrow();
});
