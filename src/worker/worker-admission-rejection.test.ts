import { describe, expect, it } from "vitest";
import {
  validateWorkerAdmissionResponseFrameTolerant,
  type WorkerAdmissionResponseValidation,
} from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import { validateWorkerAdmissionResponseFrame } from "../../packages/gateway-protocol/src/worker-response-validators.js";
import {
  buildWorkerAdmissionRejectionRecord,
  redactWorkerFrame,
  type WorkerAdmissionRejectionRecord,
} from "./worker-admission-rejection.js";
import { toolSurfaceWithPathScopePolicy } from "./worker-admission-rejection.test-support.js";

const ADMISSION_ID = "0f4b1d4e-6a4f-4a7e-9a8f-2f4b1d4e6a4f";

const hello = (overrides: Record<string, unknown> = {}) => ({
  type: "worker-hello-ok",
  environmentId: "worker-1",
  sessionId: null,
  ownerEpoch: 1,
  rpcSetVersion: 1,
  protocolFeatures: ["worker-heartbeat-v1"],
  credentialExpiresAtMs: 10_000,
  policy: { heartbeatIntervalMs: 15_000, maxPayload: 1_024 },
  ...overrides,
});

const response = (payload: unknown, id = ADMISSION_ID) => ({ type: "res", id, ok: true, payload });

/** The rejected verdict of the tolerant validator, narrowed so its free text can be inspected. */
function rejectedValidation(
  frame: unknown,
): Extract<WorkerAdmissionResponseValidation, { ok: false }> {
  const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
  expect(validated.ok).toBe(false);
  if (validated.ok) {
    throw new Error("expected the frame to be rejected");
  }
  return validated;
}

/** Build the record the way the failed admission builds it, asserting the frame really was rejected. */
function rejectedFrame(frame: unknown, id = ADMISSION_ID): WorkerAdmissionRejectionRecord {
  const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
  expect(validated.ok).toBe(false);
  return buildWorkerAdmissionRejectionRecord(frame, validated, id);
}

describe("worker admission rejection record", () => {
  it("names the deviating field, the expectation and the value that arrived", () => {
    const frame = response(hello({ ownerEpoch: "1" }));

    const record = rejectedFrame(frame);

    expect(record).toMatchObject({
      record: "worker-admission-rejection",
      version: 1,
      reason: "field-mismatch",
      field: "payload.ownerEpoch",
      expectation: "type integer",
      actual: '"1"',
      ignoredKeys: [],
      comparison: { schemaAccepted: false, predicateAccepted: false },
    });
    // The reported frame is the frame that arrived, still unmodified.
    expect((record.frame as { payload: Record<string, unknown> }).payload.ownerEpoch).toBe("1");
    expect((frame.payload as Record<string, unknown>).ownerEpoch).toBe("1");
  });

  it("reports a required field that never arrived", () => {
    const { policy: _policy, ...withoutPolicy } = hello();

    const record = rejectedFrame(response(withoutPolicy));

    expect(record).toMatchObject({
      reason: "field-mismatch",
      field: "payload.policy",
      expectation: "required policy",
      actual: "[missing]",
    });
  });

  it("keeps the error branch of an error frame, not the hello branch", () => {
    const frame = {
      type: "res",
      id: ADMISSION_ID,
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "worker admission rejected",
        details: { reason: "invalid-handshake", futureDetail: true },
      },
    };

    const record = rejectedFrame(frame);

    expect(record.reason).toBe("field-mismatch");
    expect(record.field).toBe("error.details.futureDetail");
    expect(record.expectation).toBe("no additional property futureDetail");
    expect(record.actual).toBe("true");
  });

  it("names the lagging key when the compiled predicate rejects a schema-valid frame", () => {
    // The live failure: the schema declares the key, the generated predicate allowlist lags it, and
    // TypeBox reports no error at all — the case that produced "without a diagnosable field".
    const frame = response(hello({ toolSurface: toolSurfaceWithPathScopePolicy() }));
    expect(validateWorkerAdmissionResponseFrame(frame)).toBe(false);
    expect(validateWorkerAdmissionResponseFrame.errors).toEqual([]);

    const record = rejectedFrame(frame);

    expect(record).toMatchObject({
      reason: "predicate-schema-drift",
      field: "payload.toolSurface.policy.pathScopePolicy",
      expectation: "key declared by the schema and missing from the compiled predicate allowlist",
      comparison: {
        schemaAccepted: true,
        predicateAccepted: false,
        laggingKey: "payload.toolSurface.policy.pathScopePolicy",
      },
    });
    expect(record.actual).toContain("deny+conceal");
  });

  it("names the answered response id when a valid frame belongs to another request", () => {
    const frame = response(hello(), "some-other-admission");
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);

    const record = buildWorkerAdmissionRejectionRecord(frame, validated, ADMISSION_ID);

    expect(record).toMatchObject({
      reason: "response-id-mismatch",
      field: "id",
      expectation: `"${ADMISSION_ID}"`,
      actual: '"some-other-admission"',
      comparison: { schemaAccepted: true, predicateAccepted: true },
    });
  });

  it("leaves a valid frame out of the rejection path", () => {
    const frame = response(hello());
    const validated: WorkerAdmissionResponseValidation =
      validateWorkerAdmissionResponseFrameTolerant(frame);

    // The call site sends only rejected or foreign-id frames to the record; this one does neither.
    expect(validated.ok && validated.frame.id === ADMISSION_ID).toBe(true);
  });
});

describe("worker admission rejection redaction", () => {
  it("drops secret-named keys and keeps their value out of the record", () => {
    const frame = response(hello({ ownerEpoch: "1", credentialExpiresAtMs: 1_776_000_000_123 }));

    const record = rejectedFrame(frame);

    expect(JSON.stringify(record)).not.toContain("1776000000123");
    expect((record.frame as { payload: Record<string, unknown> }).payload).toMatchObject({
      credentialExpiresAtMs: "[redacted]",
    });
    // The parsed frame stays untouched; the record never mutates what it reports on.
    expect((frame.payload as Record<string, unknown>).credentialExpiresAtMs).toBe(
      1_776_000_000_123,
    );
  });

  it("keeps a secret-named value out of the record when the validator renders it", () => {
    // The validator's sentence renders the raw value at the failing path, so a secret that fails a
    // field check would travel inside free text unless the record leaves that text out.
    const leak = "admission-secret-3f9a1c";
    const frame = response(hello({ credentialExpiresAtMs: leak }));
    const validated = rejectedValidation(frame);

    // Premise of the test: the validator's own text really does carry the raw value.
    const validationText = validated.error;
    expect(validationText).toContain(leak);

    const record = buildWorkerAdmissionRejectionRecord(frame, validated, ADMISSION_ID);

    expect(record.reason).toBe("field-mismatch");
    expect(JSON.stringify(record)).not.toContain(leak);
    expect(Object.hasOwn(record, "detail")).toBe(false);
    expect(
      (record.frame as { payload: Record<string, unknown> }).payload.credentialExpiresAtMs,
    ).toBe("[redacted]");
  });

  it("caps values, array length and nesting instead of dumping the frame", () => {
    const frame = response(
      hello({
        environmentId: "e".repeat(400),
        protocolFeatures: Array.from({ length: 40 }, (_value, index) => `feature-${index}`),
      }),
    );

    const redacted = redactWorkerFrame(frame) as {
      payload: { environmentId: string; protocolFeatures: unknown[] };
    };

    expect(redacted.payload.environmentId).toBe(`${"e".repeat(64)}...`);
    expect(redacted.payload.protocolFeatures).toHaveLength(17);
    expect(redacted.payload.protocolFeatures.at(-1)).toBe("[+24 more]");
  });

  it("keeps the whole record bounded even for a frame with a tool surface", () => {
    const frame = response(hello({ toolSurface: toolSurfaceWithPathScopePolicy() }));

    const record = rejectedFrame(frame);

    expect(JSON.stringify(record).length).toBeLessThan(4_096);
  });
});
