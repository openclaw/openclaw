import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Errors } from "typebox/schema";
import { WorkerAdmissionResponseFrameSchema } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { ValidationError } from "../../packages/gateway-protocol/src/validation-errors.js";
import type { WorkerAdmissionResponseValidation } from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import { validateWorkerAdmissionResponseFrame } from "../../packages/gateway-protocol/src/worker-response-validators.js";

/**
 * Durable, machine-readable rejection log for the worker's admission response.
 *
 * The Gateway masks its own wire reason, so the worker's own diagnostic is the only trace of a failed
 * admission. The existing warning is a sentence; a failed admission that has to be rebuilt by hand
 * stays undiagnosable, and the worst case is invisible: a nested closed object gains a property while
 * the generated key allowlist in `predicates.js` lags it, so the compiled check rejects a frame the
 * schema accepts. TypeBox reports no error at all there, and the warning degrades to
 * "rejected without a diagnosable field".
 *
 * This record therefore never trusts the validator's cached `.errors`. It walks the schema for the
 * judged frame itself, and when that walk stays empty it compares the compiled predicate against the
 * schema and names the key that only the predicate rejects.
 *
 * Sink: one JSON line on the worker's stderr. The supervisor captures the worker's stderr into the
 * terminal launch outcome/journal (see `node-host/node-worker-launch-observation.ts`), so the record
 * outlives the crashed worker and is scrubbed again at that egress. The worker's stdout is a JSON
 * protocol and is never used for diagnostics.
 *
 * Redaction is structural: keys that name a secret are replaced wholesale, values are length-capped
 * and the frame is bounded in depth, array length and total size. No credential value, token or
 * secret-bearing path reaches the record in the first place.
 */

/** Union branch of the worker response frame that carries the successful hello frame. */
const HELLO_FRAME_BRANCH = "anyOf/0";
/** Union branch that carries the error frame. */
const ERROR_FRAME_BRANCH = "anyOf/1";

const REDACTED = "[redacted]";
const UNSERIALIZABLE = "[unserializable]";
const MAX_VALUE_CHARS = 64;
const MAX_ARRAY_ITEMS = 16;
const MAX_FRAME_DEPTH = 6;
const MAX_FRAME_CHARS = 2_048;
/** The probe search is bounded: candidate keys, nesting depth, and removal probes per frame. */
const MAX_PROBE_DEPTH = 6;
const MAX_PROBES = 64;

/**
 * Key segments that name a secret. Matching is deliberately conservative: a derived field such as
 * `credentialExpiresAtMs` is redacted too, because a false redaction only costs one field.
 */
const SECRET_KEY_SEGMENTS = new Set([
  "apikey",
  "authorization",
  "bearer",
  "ciphertext",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "nonce",
  "passphrase",
  "passwd",
  "password",
  "privatekey",
  "secret",
  "secrets",
  "signature",
  "token",
  "tokens",
]);

export type WorkerAdmissionRejectionReason =
  /** The judged frame failed a field the schema declares. */
  | "field-mismatch"
  /** The compiled predicate rejects a frame the schema accepts; `comparison.laggingKey` names it. */
  | "predicate-schema-drift"
  /** The frame is valid, but it answers a different admission request. */
  | "response-id-mismatch"
  /** Neither the schema walk nor the predicate comparison could name a field. */
  | "undiagnosed";

/** Result of judging the same frame twice: once against the schema, once against the predicate. */
export type WorkerAdmissionRejectionComparison = Readonly<{
  schemaAccepted: boolean;
  predicateAccepted: boolean;
  /** Key the schema declares and the compiled predicate rejects. */
  laggingKey?: string;
}>;

/** Stable field names; consumers read them by name, never by position. */
export type WorkerAdmissionRejectionRecord = Readonly<{
  record: "worker-admission-rejection";
  version: 1;
  reason: WorkerAdmissionRejectionReason;
  /** Dotted path of the deviating field; empty when the frame as a whole is the subject. */
  field: string;
  /** What the schema expected for that field. */
  expectation: string;
  /** What actually arrived, bounded and redacted. */
  actual: string;
  /** Hello keys the tolerance dropped before judging the frame. */
  ignoredKeys: readonly string[];
  comparison: WorkerAdmissionRejectionComparison;
  /** Raw frame as received, structurally redacted. */
  frame: unknown;
}>;

/** Build the record for a rejected admission response. Pure: it judges, it does not admit. */
export function buildWorkerAdmissionRejectionRecord(
  frame: unknown,
  validated: WorkerAdmissionResponseValidation,
  admissionId: string,
): WorkerAdmissionRejectionRecord {
  const shared = {
    record: "worker-admission-rejection",
    version: 1,
    ignoredKeys: validated.ignoredKeys,
    frame: redactWorkerFrame(frame),
  } as const;

  if (validated.ok) {
    return {
      ...shared,
      reason: "response-id-mismatch",
      field: "id",
      expectation: renderScalar(admissionId),
      actual: renderScalar(validated.frame.id),
      comparison: { schemaAccepted: true, predicateAccepted: true },
    };
  }

  const problem = firstRelevantProblem(schemaDiagnosticErrors(frame, validated.ignoredKeys), frame);
  if (problem) {
    return {
      ...shared,
      reason: "field-mismatch",
      ...describeFailure(problem, frame),
      // Dropped, not carried: a sentence cannot be redacted by key, and replicating the validator's
      // exact rendering of a raw frame value would rot silently. `field`/`expectation`/`actual`
      // already name the same diagnosis, redacted, so "no secret in the record" holds for every field.
      comparison: { schemaAccepted: false, predicateAccepted: false },
    };
  }

  // The schema walk named nothing, so the frame satisfies the schema and only the compiled
  // predicate rejected it. That is the drift this record exists for.
  const laggingKey = findLaggingKey(frame);
  return {
    ...shared,
    reason: laggingKey ? "predicate-schema-drift" : "undiagnosed",
    field: laggingKey?.join(".") ?? "",
    expectation: laggingKey
      ? "key declared by the schema and missing from the compiled predicate allowlist"
      : "no schema walk or predicate comparison named a field",
    actual: laggingKey ? renderAtPath(frame, laggingKey) : "",
    comparison: {
      schemaAccepted: true,
      predicateAccepted: false,
      ...(laggingKey ? { laggingKey: laggingKey.join(".") } : {}),
    },
  };
}

/**
 * Log the rejection as one JSON line on stderr. Returns the record so callers can assert on it
 * without reparsing the stream.
 */
export function recordWorkerAdmissionRejection(
  frame: unknown,
  validated: WorkerAdmissionResponseValidation,
  admissionId: string,
): WorkerAdmissionRejectionRecord {
  const record = buildWorkerAdmissionRejectionRecord(frame, validated, admissionId);
  process.stderr.write(`${stringify(record)}\n`);
  return record;
}

/**
 * Errors of the frame itself, walked here instead of read from the validator's cache: that cache is
 * validator-wide state and is empty by definition when the predicate alone rejects the frame. Errors
 * the tolerance already paid for (unknown hello keys it dropped) are not the reason of a rejection.
 */
function schemaDiagnosticErrors(
  frame: unknown,
  ignoredKeys: readonly string[],
): readonly ValidationError[] {
  const errors = Errors(WorkerAdmissionResponseFrameSchema, frame)[1] ?? [];
  return errors.filter((error) => !isToleratedKeyError(error, ignoredKeys));
}

function isToleratedKeyError(error: ValidationError, ignoredKeys: readonly string[]): boolean {
  if (ignoredKeys.length === 0) {
    return false;
  }
  const names = additionalPropertyNames(error);
  if (names.length === 0) {
    return false;
  }
  const prefix = pointerSegments(error.instancePath);
  // `ignoredKeys` is payload-relative (`policy.futurePolicyKey`), the error path is frame-absolute.
  const relative = prefix[0] === "payload" ? prefix.slice(1) : prefix;
  return names.every((name) => ignoredKeys.includes([...relative, name].join(".")));
}

/** Property names an `additionalProperties`-shaped error blames, in either TypeBox dialect. */
function additionalPropertyNames(error: ValidationError): string[] {
  const params = isRecord(error.params) ? error.params : {};
  if (error.keyword === "additionalProperties") {
    const single = params.additionalProperty;
    if (typeof single === "string" && single) {
      return [single];
    }
    return stringList(params.additionalProperties);
  }
  // This TypeBox version reports the extra key as a failed `false` sub-schema.
  if (
    error.keyword === "boolean" &&
    typeof error.schemaPath === "string" &&
    error.schemaPath.endsWith("/additionalProperties")
  ) {
    const segments = pointerSegments(error.instancePath);
    const last = segments[segments.length - 1];
    return last ? [last] : [];
  }
  return [];
}

/**
 * TypeBox reports the union branches side by side, so the first error of the `ok:true` branch would
 * mask the real one on an error frame. Prefer an error below the branch the frame claims.
 */
function firstRelevantProblem(
  errors: readonly ValidationError[],
  frame: unknown,
): ValidationError | undefined {
  if (errors.length === 0) {
    return undefined;
  }
  const branch = isRecord(frame) && frame.ok === false ? ERROR_FRAME_BRANCH : HELLO_FRAME_BRANCH;
  return (
    errors.find(
      (error) => typeof error.schemaPath === "string" && error.schemaPath.includes(branch),
    ) ?? errors[0]
  );
}

/** Field, expectation and arriving value of one schema failure. */
function describeFailure(
  error: ValidationError,
  frame: unknown,
): { field: string; expectation: string; actual: string } {
  const keyword = typeof error.keyword === "string" ? error.keyword : "";
  const base = pointerSegments(error.instancePath);
  if (keyword === "required") {
    const missing = missingPropertyNames(error);
    return {
      field: [...base, ...missing].filter((segment) => segment.length > 0).join("."),
      expectation: `required ${missing.join(", ") || "property"}`,
      actual: "[missing]",
    };
  }
  if (keyword === "additionalProperties") {
    const extras = additionalPropertyNames(error);
    const path = extras.length > 0 ? [...base, extras[0] ?? ""] : base;
    return {
      field: path.join("."),
      expectation: `no additional property ${extras.join(", ")}`.trimEnd(),
      actual: renderAtPath(frame, path),
    };
  }
  // This TypeBox version reports an extra key as a failed `false` sub-schema at the key itself.
  const isExtraKeySubschema =
    keyword === "boolean" &&
    typeof error.schemaPath === "string" &&
    error.schemaPath.endsWith("/additionalProperties");
  if (isExtraKeySubschema) {
    return {
      field: base.join("."),
      expectation: `no additional property ${base[base.length - 1] ?? ""}`.trimEnd(),
      actual: renderAtPath(frame, base),
    };
  }
  return {
    field: base.join("."),
    expectation: describeExpectation(error),
    actual: renderAtPath(frame, base),
  };
}

/** Property names a `required` error blames, in either TypeBox dialect. */
function missingPropertyNames(error: ValidationError): string[] {
  const params = isRecord(error.params) ? error.params : {};
  if (typeof params.missingProperty === "string" && params.missingProperty) {
    return [params.missingProperty];
  }
  return stringList(params.requiredProperties);
}

function describeExpectation(error: ValidationError): string {
  const params = isRecord(error.params) ? error.params : {};
  const keyword = typeof error.keyword === "string" ? error.keyword : "";
  switch (keyword) {
    case "type":
      return `type ${typeof params.type === "string" ? params.type : "?"}`;
    case "const":
    case "enum":
    case "literal":
      return `one of ${renderScalar(params.allowedValue ?? params.value ?? params.enum)}`;
    case "minimum":
    case "maximum":
    case "minLength":
    case "maxLength":
    case "minItems":
    case "maxItems": {
      const limit = params.limit ?? params[keyword];
      return `${keyword} ${typeof limit === "number" || typeof limit === "string" ? limit : "?"}`;
    }
    default:
      return keyword || "valid frame";
  }
}

/**
 * Key that makes the compiled predicate reject a frame the schema accepts.
 *
 * The predicate is generated from the schema, so a schema-valid frame can only fail on a lagging key
 * allowlist. TypeBox reports nothing, so the culprit is named by removal: the deepest key whose
 * absence makes the predicate accept. Required keys fail that probe, so a hit names a real extra key.
 */
function findLaggingKey(frame: unknown): string[] | undefined {
  for (const path of probePaths(frame).slice(0, MAX_PROBES)) {
    const probe = omitPath(frame, path);
    if (probe !== undefined && validateWorkerAdmissionResponseFrame(probe)) {
      return path;
    }
  }
  return undefined;
}

/** Own-property paths of nested objects, deepest first. Array elements stay out of the probe. */
function probePaths(value: unknown): string[][] {
  const paths: string[][] = [];
  collectProbePaths(value, [], paths);
  return paths.toSorted((left, right) => right.length - left.length);
}

function collectProbePaths(value: unknown, prefix: string[], out: string[][]): void {
  if (prefix.length >= MAX_PROBE_DEPTH || out.length >= MAX_PROBES || !isRecord(value)) {
    return;
  }
  // Array elements are not probed: the drift this record exists for adds a key to a closed object.
  if (Array.isArray(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    const path = [...prefix, key];
    out.push(path);
    collectProbePaths(value[key], path, out);
  }
}

function omitPath(frame: unknown, path: readonly string[]): unknown {
  if (!isRecord(frame) || path.length === 0) {
    return undefined;
  }
  let probe: unknown;
  try {
    probe = structuredClone(frame);
  } catch {
    return undefined;
  }
  let current = probe as Record<string, unknown>;
  for (const segment of path.slice(0, -1)) {
    const next = current[segment];
    if (!isRecord(next)) {
      return undefined;
    }
    current = next;
  }
  const last = path[path.length - 1];
  if (last === undefined || !Object.hasOwn(current, last)) {
    return undefined;
  }
  delete current[last];
  return probe;
}

/** Structural redaction: secret-named keys dropped whole, every value bounded. */
export function redactWorkerFrame(value: unknown): unknown {
  const redacted = redactValue(value, 0);
  const serialized = stringify(redacted);
  if (serialized.length <= MAX_FRAME_CHARS) {
    return redacted;
  }
  return {
    truncated: true,
    chars: serialized.length,
    preview: serialized.slice(0, MAX_FRAME_CHARS),
  };
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS)}...` : value;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value === undefined || typeof value !== "object") {
    return UNSERIALIZABLE;
  }
  if (depth >= MAX_FRAME_DEPTH) {
    return "[depth limit]";
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1));
    return value.length > MAX_ARRAY_ITEMS
      ? [...items, `[+${value.length - MAX_ARRAY_ITEMS} more]`]
      : items;
  }
  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    redacted[key] = isSecretKey(key) ? REDACTED : redactValue(item, depth + 1);
  }
  return redacted;
}

function isSecretKey(key: string): boolean {
  return key
    .split(/[^A-Za-z0-9]+/)
    .flatMap((segment) => segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" "))
    .some((segment) => SECRET_KEY_SEGMENTS.has(segment.toLowerCase()));
}

function renderAtPath(frame: unknown, path: readonly string[]): string {
  if (path.length === 0) {
    return renderScalar(frame);
  }
  const last = path[path.length - 1] ?? "";
  if (isSecretKey(last)) {
    return REDACTED;
  }
  const value = readPath(frame, path);
  return value === undefined ? "[missing]" : renderScalar(value);
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function renderScalar(value: unknown): string {
  const rendered = stringify(value);
  return rendered.length > MAX_VALUE_CHARS ? `${rendered.slice(0, MAX_VALUE_CHARS)}...` : rendered;
}

/** JSON pointer (`/payload/policy`) to dotted segments (`["payload","policy"]`). */
function pointerSegments(pointer: unknown): string[] {
  if (typeof pointer !== "string" || pointer.length === 0 || pointer === "/") {
    return [];
  }
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return UNSERIALIZABLE;
  }
}
