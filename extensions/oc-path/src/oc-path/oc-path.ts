import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { containsAsciiControlCharacter as hasControlChar } from "openclaw/plugin-sdk/string-normalization-runtime";
import { OcEmitSentinelError, REDACTED_SENTINEL } from "./sentinel.js";

const OC_SCHEME = "oc://";

const MAX_PATH_LENGTH = 4096;
export const MAX_SUB_SEGMENTS_PER_SLOT = 64;
export const MAX_TRAVERSAL_DEPTH = 256;

const BOM = "﻿";

const RESERVED_CHARS_RE = /[?&%]/;
const SPECIAL_SEGMENT_RE = /^(?:\$first|\$last|\*\*?|#\d+|\+.*)$/;

function printable(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc <= 0x1f || cc === 0x7f) {
      out += `\\x${cc.toString(16).padStart(2, "0")}`;
    } else {
      out += s[i];
    }
  }
  return out;
}

export interface OcPath {
  readonly file: string;
  readonly section?: string;
  readonly item?: string;
  readonly field?: string;
  readonly session?: string;
}

export class OcPathError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "OcPathError";
    this.code = code;
  }
}

function fail(message: string, code: string): never {
  throw new OcPathError(message, code);
}

function validateFileSlot(file: string, contextInput: string): void {
  if (file.startsWith("/") || file.startsWith("\\") || /^[a-zA-Z]:/.test(file)) {
    fail(
      `Absolute file slot not allowed (oc:// paths are workspace-relative): ${printable(contextInput)}`,
      "OC_PATH_ABSOLUTE_FILE",
    );
  }
  if (file.split(/[\\/]/).some((seg) => seg === "..")) {
    fail(
      `Parent-directory segment ('..') not allowed in oc:// file slot: ${printable(contextInput)}`,
      "OC_PATH_PARENT_TRAVERSAL",
    );
  }
  if (hasControlChar(file)) {
    fail(
      `Control character in oc:// file slot: ${printable(contextInput)}`,
      "OC_PATH_CONTROL_CHAR",
    );
  }
}

function validateSessionSlot(session: string, contextInput: string): void {
  if (hasControlChar(session)) {
    fail(
      `Control character in oc:// session query: ${printable(contextInput)}`,
      "OC_PATH_CONTROL_CHAR",
    );
  }
  if (RESERVED_CHARS_RE.test(session)) {
    fail(
      `Reserved character (\`?\` / \`&\` / \`%\`) in oc:// session query: ${printable(contextInput)}`,
      "OC_PATH_RESERVED_CHAR",
    );
  }
}

export function parseOcPath(input: string): OcPath {
  if (typeof input !== "string") {
    fail("oc:// path must be a string", "OC_PATH_NOT_STRING");
  }

  const inputBytes = Buffer.byteLength(input, "utf8");
  if (inputBytes > MAX_PATH_LENGTH) {
    fail(`oc:// path exceeds ${MAX_PATH_LENGTH} bytes (length: ${inputBytes})`, "OC_PATH_TOO_LONG");
  }

  const withoutBom = input.startsWith(BOM) ? input.slice(BOM.length) : input;
  if (!withoutBom.startsWith(OC_SCHEME)) {
    fail(`Missing oc:// scheme: ${printable(input)}`, "OC_PATH_MISSING_SCHEME");
  }
  if (hasControlChar(withoutBom)) {
    fail(`Control character in oc:// path: ${printable(input)}`, "OC_PATH_CONTROL_CHAR");
  }

  const afterScheme = withoutBom.slice(OC_SCHEME.length);
  const queryIndex = indexOfTopLevel(afterScheme, "?");
  const pathPart = queryIndex === -1 ? afterScheme : afterScheme.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? "" : afterScheme.slice(queryIndex + 1);

  if (pathPart.length === 0) {
    fail(`Empty oc:// path: ${printable(input)}`, "OC_PATH_EMPTY");
  }

  const rawSegments = splitRespectingBrackets(pathPart, "/", input);
  for (const seg of rawSegments) {
    if (seg.length === 0) {
      fail(`Empty segment in oc:// path: ${printable(input)}`, "OC_PATH_EMPTY_SEGMENT");
    }
  }
  const fileSeg = expectDefined(rawSegments.at(0), "path split always returns a file segment");
  const file = unquoteSeg(fileSeg);
  validateFileSlot(file, input);

  const segments = normalizeDeepJsonPathSegments(rawSegments, file, input);
  if (segments.length > 4) {
    fail(`Too many segments in oc:// path (max 4): ${printable(input)}`, "OC_PATH_TOO_DEEP");
  }

  for (const [slotIndex, seg] of segments.entries()) {
    const subs = splitRespectingBrackets(seg, ".", input);
    if (subs.length > MAX_SUB_SEGMENTS_PER_SLOT) {
      fail(
        `Sub-segment count exceeds ${MAX_SUB_SEGMENTS_PER_SLOT} in segment "${seg}": ${printable(input)}`,
        "OC_PATH_TOO_DEEP",
      );
    }
    for (const sub of subs) {
      if (slotIndex === 0 && sub.length === 0 && file !== ".") {
        continue;
      }
      validateSubSegment(sub, input);
    }
  }

  const session = extractSession(queryPart, input);
  return {
    file,
    ...(segments[1] !== undefined ? { section: segments[1] } : {}),
    ...(segments[2] !== undefined ? { item: segments[2] } : {}),
    ...(segments[3] !== undefined ? { field: segments[3] } : {}),
    ...(session !== undefined ? { session } : {}),
  };
}

function isJsonPathFile(file: string): boolean {
  const lower = file.toLowerCase();
  return lower.endsWith(".json") || lower.endsWith(".jsonc");
}

function normalizeDeepJsonPathSegments(
  segments: readonly string[],
  file: string,
  input: string,
): readonly string[] {
  if (segments.length <= 4 || !isJsonPathFile(file)) {
    return segments;
  }
  const pathSegments = segments.slice(1);
  if (pathSegments.length > MAX_TRAVERSAL_DEPTH) {
    fail(
      `JSON oc:// path exceeds ${MAX_TRAVERSAL_DEPTH} nested segments: ${printable(input)}`,
      "OC_PATH_TOO_DEEP",
    );
  }
  const section = pathSegments.slice(0, -2).join(".");
  const item = expectDefined(pathSegments.at(-2), "deep JSON path has an item segment");
  const field = expectDefined(pathSegments.at(-1), "deep JSON path has a field segment");
  return [
    expectDefined(segments.at(0), "normalized path has a file segment"),
    section,
    item,
    field,
  ];
}

export function formatOcPath(path: OcPath): string {
  if (!path.file) {
    fail("oc:// path requires a file", "OC_PATH_FILE_REQUIRED");
  }
  validateFileSlot(path.file, path.file);
  if (path.item !== undefined && path.section === undefined) {
    fail("Structural nesting violation: item requires section", "OC_PATH_NESTING");
  }
  if (path.field !== undefined && path.item === undefined) {
    fail("Structural nesting violation: field requires item", "OC_PATH_NESTING");
  }

  const formatSubSegment = (sub: string): string => {
    if (
      isQuotedSeg(sub) ||
      SPECIAL_SEGMENT_RE.test(sub) ||
      (sub.startsWith("[") && sub.endsWith("]")) ||
      (sub.startsWith("{") && sub.endsWith("}"))
    ) {
      return sub;
    }
    return quoteSeg(sub);
  };
  const validateSubForFormat = (sub: string, slotName: string): void => {
    if (sub.length === 0) {
      fail(`Empty dotted sub-segment in OcPath.${slotName}`, "OC_PATH_EMPTY_SUB_SEGMENT");
    }
    if (hasControlChar(sub)) {
      fail(
        `Control character in OcPath.${slotName} sub-segment "${printable(sub)}"`,
        "OC_PATH_CONTROL_CHAR",
      );
    }
  };
  const formatSlot = (slot: string, slotName: string): string => {
    const subs = splitRespectingBrackets(slot, ".");
    for (const sub of subs) {
      validateSubForFormat(sub, slotName);
    }
    return subs.map(formatSubSegment).join(".");
  };

  const fileNeedsQuote = /[/[\]{}?&%"\\\s]/.test(path.file);
  const formattedFile = fileNeedsQuote ? quoteSeg(path.file) : path.file;
  let out = OC_SCHEME + formattedFile;
  if (path.section !== undefined) {
    out += "/" + formatSlot(path.section, "section");
  }
  if (path.item !== undefined) {
    out += "/" + formatSlot(path.item, "item");
  }
  if (path.field !== undefined) {
    out += "/" + formatSlot(path.field, "field");
  }
  if (path.session !== undefined) {
    validateSessionSlot(path.session, path.file);
    out += "?session=" + path.session;
  }

  const outputBytes = Buffer.byteLength(out, "utf8");
  if (outputBytes > MAX_PATH_LENGTH) {
    fail(
      `Formatted oc:// exceeds ${MAX_PATH_LENGTH} bytes (length: ${outputBytes})`,
      "OC_PATH_TOO_LONG",
    );
  }
  if (out.includes(REDACTED_SENTINEL)) {
    throw new OcEmitSentinelError(out);
  }
  return out;
}

export const POS_FIRST = "$first";
export const POS_LAST = "$last";

export function isPositionalSeg(seg: string): boolean {
  return seg === POS_FIRST || seg === POS_LAST;
}

export function isOrdinalSeg(seg: string): boolean {
  return /^#\d+$/.test(seg);
}

export function parseOrdinalSeg(seg: string): number | null {
  const m = /^#(\d+)$/.exec(seg);
  return m === null || m[1] === undefined ? null : Number(m[1]);
}

export function parseArrayIndexSegment(seg: string, length: number): number | null {
  if (!/^(0|[1-9]\d*)$/.test(seg)) {
    return null;
  }
  const index = Number(seg);
  return Number.isSafeInteger(index) && index >= 0 && index < length ? index : null;
}

interface PositionalContainer {
  readonly indexable: boolean;
  readonly size: number;
  readonly keys?: readonly string[];
}

export function resolvePositionalSeg(seg: string, container: PositionalContainer): string | null {
  if (container.size === 0) {
    return null;
  }
  if (seg === POS_FIRST) {
    if (!container.indexable) {
      return container.keys?.[0] ?? null;
    }
    return "0";
  }
  if (seg === POS_LAST) {
    if (!container.indexable) {
      return container.keys?.[container.keys.length - 1] ?? null;
    }
    return String(container.size - 1);
  }
  return null;
}

export const WILDCARD_SINGLE = "*";
export const WILDCARD_RECURSIVE = "**";

export function isPattern(path: OcPath): boolean {
  for (const slot of [path.section, path.item, path.field]) {
    if (slot === undefined) {
      continue;
    }
    for (const sub of splitRespectingBrackets(slot, ".")) {
      if (
        sub === WILDCARD_SINGLE ||
        sub === WILDCARD_RECURSIVE ||
        isUnionSeg(sub) ||
        isPredicateSeg(sub)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isUnionSeg(seg: string): boolean {
  return seg.length >= 2 && seg.startsWith("{") && seg.endsWith("}");
}

export function parseUnionSeg(seg: string): readonly string[] | null {
  if (!isUnionSeg(seg)) {
    return null;
  }
  const inner = seg.slice(1, -1);
  if (inner.length === 0) {
    return null;
  }
  const alts = splitRespectingBrackets(inner, ",");
  if (alts.some((a) => a.length === 0)) {
    return null;
  }
  return alts;
}

type PredicateOp = "=" | "!=" | "<" | "<=" | ">" | ">=";

const PREDICATE_OPS: readonly PredicateOp[] = ["!=", "<=", ">=", "<", ">", "="];

export function isPredicateSeg(seg: string): boolean {
  if (seg.length < 4 || !seg.startsWith("[") || !seg.endsWith("]")) {
    return false;
  }
  const inner = new Set(seg.slice(1, -1));
  return PREDICATE_OPS.some((op) => inner.has(op));
}

export interface PredicateSpec {
  readonly key: string;
  readonly op: PredicateOp;
  readonly value: string;
}

export function parsePredicateSeg(seg: string): PredicateSpec | null {
  if (seg.length < 4 || !seg.startsWith("[") || !seg.endsWith("]")) {
    return null;
  }
  const inner = seg.slice(1, -1);
  for (let i = 1; i < inner.length; i++) {
    for (const op of PREDICATE_OPS) {
      if (!inner.startsWith(op, i)) {
        continue;
      }
      if (i + op.length >= inner.length) {
        return null;
      }
      return { key: inner.slice(0, i), op, value: inner.slice(i + op.length) };
    }
  }
  return null;
}

export function evaluatePredicate(actual: string | null, pred: PredicateSpec): boolean {
  if (actual === null) {
    return false;
  }
  switch (pred.op) {
    case "=":
      return actual === pred.value;
    case "!=":
      return actual !== pred.value;
    case "<":
    case "<=":
    case ">":
    case ">=": {
      // Plain integers compare exactly via BigInt: Number() collapses
      // neighbours past 2^53 (9007199254740993 rounds to ...992), which
      // would skip the next record in a range query. Other spellings
      // (decimals, exponents) keep the Number reading.
      if (/^-?\d+$/.test(actual) && /^-?\d+$/.test(pred.value)) {
        const a = BigInt(actual);
        const b = BigInt(pred.value);
        if (pred.op === "<") {
          return a < b;
        }
        if (pred.op === "<=") {
          return a <= b;
        }
        if (pred.op === ">") {
          return a > b;
        }
        return a >= b;
      }
      const a = Number(actual);
      const b = Number(pred.value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        return false;
      }
      if (pred.op === "<") {
        return a < b;
      }
      if (pred.op === "<=") {
        return a <= b;
      }
      if (pred.op === ">") {
        return a > b;
      }
      return a >= b;
    }
  }
  return false;
}

function extractSession(queryPart: string, input: string): string | undefined {
  if (queryPart.length === 0) {
    return undefined;
  }
  for (const pair of queryPart.split("&")) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = pair.slice(0, eqIndex);
    const value = pair.slice(eqIndex + 1);
    if (key === "session" && value.length > 0) {
      validateSessionSlot(value, input);
      return value;
    }
  }
  return undefined;
}

type ScanCallback = (c: string, i: number, atTop: boolean) => "stop" | void;
function scanBracketAware(s: string, onChar: ScanCallback, onUnbalanced: () => never): void {
  let depthBracket = 0;
  let depthBrace = 0;
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (inQuote && c === "\\") {
      i++;
      continue;
    }
    const quoted = inQuote || c === '"';
    if (c === '"') {
      inQuote = !inQuote;
    }
    if (!quoted) {
      if (c === "[") {
        depthBracket++;
      } else if (c === "]") {
        depthBracket--;
      } else if (c === "{") {
        depthBrace++;
      } else if (c === "}") {
        depthBrace--;
      }
      if (depthBracket < 0 || depthBrace < 0) {
        onUnbalanced();
      }
    }
    if (onChar(c, i, !quoted && depthBracket === 0 && depthBrace === 0) === "stop") {
      return;
    }
  }
  if (depthBracket !== 0 || depthBrace !== 0 || inQuote) {
    onUnbalanced();
  }
}

function indexOfTopLevel(s: string, ch: string): number {
  let result = -1;
  const failLocal = (): never => {
    throw new OcPathError(`Unbalanced bracket/brace in oc:// path: ${s}`, "OC_PATH_UNBALANCED");
  };
  scanBracketAware(
    s,
    (c, i, atTop) => {
      if (atTop && c === ch) {
        result = i;
        return "stop";
      }
      return undefined;
    },
    failLocal,
  );
  return result;
}

export function splitRespectingBrackets(
  s: string,
  delim: string,
  originalInput?: string,
): string[] {
  const out: string[] = [];
  let start = 0;
  const ctx = originalInput ?? s;
  const onUnbalanced = (): never => {
    fail(`Unbalanced bracket/brace in oc:// path: ${ctx}`, "OC_PATH_UNBALANCED");
  };
  scanBracketAware(
    s,
    (c, i, atTop) => {
      if (atTop && c === delim) {
        out.push(s.slice(start, i));
        start = i + 1;
      }
    },
    onUnbalanced,
  );
  out.push(s.slice(start));
  return out;
}

export function splitOcPathSlots(...slots: readonly (string | undefined)[]): string[] {
  return slots.flatMap((slot) => (slot === undefined ? [] : splitRespectingBrackets(slot, ".")));
}

function isQuotedSeg(seg: string): boolean {
  return seg.length >= 2 && seg.startsWith('"') && seg.endsWith('"');
}

export function unquoteSeg(seg: string): string {
  return isQuotedSeg(seg) ? seg.slice(1, -1).replace(/\\(["\\])/g, "$1") : seg;
}

export function quoteSeg(value: string): string {
  return value.length === 0 || SPECIAL_SEGMENT_RE.test(value) || /[/.[\]{}?&%"\\\s]/.test(value)
    ? JSON.stringify(value)
    : value;
}

function validateSubSegment(sub: string, input: string): void {
  if (sub.length === 0) {
    fail(
      `Empty dotted sub-segment in oc:// path: ${printable(input)}`,
      "OC_PATH_EMPTY_SUB_SEGMENT",
    );
  }
  if (hasControlChar(sub)) {
    fail(
      `Control character in oc:// segment "${printable(sub)}": ${printable(input)}`,
      "OC_PATH_CONTROL_CHAR",
    );
  }
  if (isQuotedSeg(sub)) {
    if (!/^(?:[^"\\]|\\["\\])*$/.test(sub.slice(1, -1))) {
      fail(
        `Quoted segment must escape '"' and '\\\\' with a backslash: ${printable(sub)}`,
        "OC_PATH_UNQUOTABLE",
      );
    }
    return;
  }

  if (!sub.startsWith("[") && !sub.startsWith("{")) {
    if (RESERVED_CHARS_RE.test(sub)) {
      fail(
        `Reserved character (\`?\` / \`&\` / \`%\`) in oc:// segment "${sub}": ${printable(input)}`,
        "OC_PATH_RESERVED_CHAR",
      );
    }
    if (/\s/.test(sub)) {
      fail(`Whitespace in oc:// segment "${sub}": ${printable(input)}`, "OC_PATH_WHITESPACE");
    }
  }
  const startsBracket = sub.startsWith("[");
  const endsBracket = sub.endsWith("]");
  if (startsBracket !== endsBracket) {
    fail(
      `Mismatched bracket in segment "${sub}": ${printable(input)}`,
      "OC_PATH_MALFORMED_PREDICATE",
    );
  }
  if (startsBracket && endsBracket) {
    const inner = sub.slice(1, -1);
    if (inner.length === 0) {
      fail(`Empty bracket segment "${sub}": ${printable(input)}`, "OC_PATH_MALFORMED_PREDICATE");
    }
    const hasOp = ["!=", "<=", ">=", "<", ">", "="].some((op) => inner.includes(op));
    if (hasOp) {
      const parsed = parsePredicateSeg(sub);
      if (parsed === null) {
        fail(
          `Malformed predicate "${sub}" — must be \`[key<op>value]\` with non-empty key and value: ${printable(input)}`,
          "OC_PATH_MALFORMED_PREDICATE",
        );
      }
    }
  }
  const startsBrace = sub.startsWith("{");
  const endsBrace = sub.endsWith("}");
  if (startsBrace !== endsBrace) {
    fail(`Mismatched brace in segment "${sub}": ${printable(input)}`, "OC_PATH_MALFORMED_UNION");
  }
  if (startsBrace && endsBrace) {
    const inner = sub.slice(1, -1);
    if (inner.length === 0) {
      fail(
        `Empty union "${sub}" — must contain at least one alternative: ${printable(input)}`,
        "OC_PATH_MALFORMED_UNION",
      );
    }
    const alternatives = splitRespectingBrackets(inner, ",");
    if (alternatives.some((a) => a.length === 0)) {
      fail(`Empty alternative in union "${sub}": ${printable(input)}`, "OC_PATH_MALFORMED_UNION");
    }
    for (const alternative of alternatives) {
      if (isUnionSeg(alternative) || isPredicateSeg(alternative)) {
        validateSubSegment(alternative, input);
      }
    }
  }
}
