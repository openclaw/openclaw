import assert from "node:assert/strict";
import path from "node:path";
import {
  configBlob,
  configUrl,
  model,
  revision,
  object,
  parseObject,
  type Facts,
} from "./artifacts.mts";
import { captureLimit } from "./process.mts";

const operations = new Set([
  "mach-lookup",
  "file-read-data",
  "file-read-metadata",
  "file-write-create",
  "file-write-data",
  "file-write-mode",
  "file-write-unlink",
  "network-outbound",
  "network-inbound",
  "network-bind",
  "system-socket",
  "ipc-posix-shm-read-data",
]);

function pathRelation(value: string, roots: Record<string, string>) {
  const file = path.posix.normalize(value);
  for (const [label, root] of Object.entries(roots)) {
    if (file === root || file.startsWith(root + "/")) return label;
  }
  const darwin = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/(T|C)(?:\/|$)/u.exec(file);
  if (darwin) return darwin[1] === "T" ? "darwin-user-temp" : "darwin-user-cache";
  if (/^\/Library\/Keychains(?:\/|$)/u.test(file)) return "system-keychain";
  return undefined;
}

// Unified log output can contain other processes and private filenames.
// A complete capture is mandatory even if a matching record arrived early.
export function sandboxDenials(
  raw: Buffer,
  pid: number,
  started: number,
  ended: number,
  roots: Record<string, string>,
) {
  assert(pid > 0 && started <= ended && raw.length <= captureLimit, "invalid denial capture");
  const records: Facts[] = [];
  let finished = false;
  for (const line of new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\n")) {
    if (!line.trim()) continue;
    const event = parseObject(line, "invalid denial event");
    assert(!finished, "event after denial completion record");
    if (Object.hasOwn(event, "finished")) {
      finished = true;
      continue;
    }
    const { timestamp, eventMessage } = event;
    assert(
      typeof timestamp === "string" && /(?:Z|[+-]\d\d:?\d\d)$/u.test(timestamp),
      "denial timestamp has no timezone",
    );
    const stamp = Date.parse(timestamp) / 1000;
    assert(Number.isFinite(stamp), "invalid denial timestamp");
    if (stamp < started || stamp > ended || typeof eventMessage !== "string") continue;
    const match =
      /^Sandbox: [^\s()]{1,128}\((\d+)\) deny\(\d+\) ([a-z][a-z0-9*-]{0,63})(?: (.*))?$/u.exec(
        eventMessage,
      );
    if (!match || Number(match[1]) !== pid) continue;
    const [, , operation = "", argument = ""] = match;
    const known = operations.has(operation);
    const record: Facts = {
      pid,
      operation: known ? operation : "other",
      resourceState: known ? "available" : "unavailable",
    };
    if (operation === "mach-lookup" && /^com\.apple\.[A-Za-z0-9_.-]{1,140}$/u.test(argument)) {
      record.systemService = argument;
    } else if (argument.startsWith("/")) {
      const label = pathRelation(argument, roots);
      record.pathRelation = label ?? "outside-known-roots";
      if (!label) record.resourceState = "unavailable";
    } else {
      record.resource = "redacted-or-unclassified";
      record.resourceState = "unavailable";
    }
    records.push(record);
    assert(
      records.length <= 16 && Buffer.byteLength(JSON.stringify(records)) <= 16384,
      "normalized denial capture overflow",
    );
  }
  assert(finished, "denial capture lacks completion record");
  return records;
}

const receiptFields = new Set([
  "mode",
  "pid",
  "ok",
  "moved",
  "homeRelation",
  "temporaryRelation",
  "callbackRelation",
  "platformTemporaryAgreement",
  "status",
  "url",
  "acceptedBytes",
  "gitBlob",
  "failure",
  "redirects",
  "errors",
  "preflight",
]);
const failureTypes = new Set([
  "response-identity",
  "response-status-or-length",
  "accepted-length",
  "accepted-identity",
  "redirect-identity-or-limit",
  "retained-byte-limit",
  "download-progress-limit",
  "callback-file-size-or-type",
  "callback-outside-admitted-staging",
  "platform-temp-preflight",
  "unowned-hf-destination",
  "callback-move-or-read",
  "native-task",
  "missing-download-callback",
  "task-deadline",
]);
const nativeFields = ["nativeURLMatches", "nativePathMatches", "nativeHasDirectoryPath"];
const flags = [
  "foundationURLMatches",
  "destinationParentURLMatches",
  "foundationPathMatches",
  "destinationParentPathMatches",
  "foundationHasDirectoryPath",
  "platformHasDirectoryPath",
  "destinationParentHasDirectoryPath",
];
const preflightFields = [...nativeFields, ...flags, "nativeLookup", "firstFailed"];
const urls = [
  configUrl,
  "https://huggingface.co/api/resolve-cache/models/" + model + "/" + revision + "/config.json",
];
function preflight(value: Facts) {
  const failed = value.failure === "platform-temp-preflight";
  if (value.preflight == null) {
    assert(!failed, "missing Foundation preflight facts");
    return;
  }
  const facts = object(value.preflight);
  assert(
    Object.keys(facts).length === preflightFields.length &&
      preflightFields.every((k) => Object.hasOwn(facts, k)),
    "invalid Foundation preflight fields",
  );
  assert(
    typeof facts.nativeLookup === "string" &&
      ["query-invalid", "copy-length-mismatch", "available"].includes(facts.nativeLookup),
    "invalid Foundation native lookup state",
  );
  const available = facts.nativeLookup === "available";
  assert(
    flags.every((k) => typeof facts[k] === "boolean") &&
      nativeFields.every((k) => (available ? typeof facts[k] === "boolean" : facts[k] === null)),
    "invalid Foundation preflight types",
  );
  for (const owner of ["native", "foundation", "destinationParent"]) {
    assert(
      facts[owner + "URLMatches"] !== true || facts[owner + "PathMatches"] === true,
      "inconsistent Foundation preflight equality",
    );
  }
  const first = !available
    ? "native-lookup"
    : !facts.nativeURLMatches
      ? "native-url"
      : !facts.foundationURLMatches
        ? "foundation-url"
        : !facts.destinationParentURLMatches
          ? "destination-parent-url"
          : null;
  assert(facts.firstFailed === first, "invalid Foundation first failed predicate");
  assert(failed === (first !== null), "inconsistent Foundation preflight failure");
  assert(
    !failed || (!value.ok && value.moved === false && value.platformTemporaryAgreement !== true),
    "false Foundation preflight success",
  );
}

export type ProbeMode = "download" | "data";

export function foundationRecord(raw: Buffer, pid: number, mode: ProbeMode) {
  assert(raw.length > 0 && raw.length <= 4096, "invalid Foundation receipt size");
  const value = parseObject(raw);
  assert(
    value.pid === pid && value.mode === mode && typeof value.ok === "boolean",
    "invalid Foundation receipt identity",
  );
  assert(
    Object.keys(value).every((k) => receiptFields.has(k)),
    "unexpected Foundation receipt field",
  );
  for (const key of ["homeRelation", "temporaryRelation", "callbackRelation"]) {
    if (key in value) {
      const label = value[key];
      assert(
        typeof label === "string" && ["owned", "platform-temp", "outside-owned"].includes(label),
        "invalid Foundation path relation",
      );
    }
  }
  for (const key of ["platformTemporaryAgreement", "moved"]) {
    assert(!(key in value) || typeof value[key] === "boolean", "invalid Foundation flag");
  }
  assert(
    value.failure == null || (typeof value.failure === "string" && failureTypes.has(value.failure)),
    "invalid Foundation failure class",
  );
  preflight(value);
  for (const [key, max] of Object.entries({ status: 599, acceptedBytes: 680, redirects: 3 })) {
    const n = value[key];
    assert(
      !(key in value) || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max),
      "invalid Foundation numeric field",
    );
  }
  assert(
    !("gitBlob" in value) ||
      (typeof value.gitBlob === "string" && /^[0-9a-f]{40}$/u.test(value.gitBlob)),
    "invalid Foundation blob",
  );
  assert(
    !("url" in value) || (typeof value.url === "string" && urls.includes(value.url)),
    "invalid Foundation public URL",
  );
  const errors = value.errors === undefined ? [] : value.errors;
  assert(Array.isArray(errors) && errors.length <= 3, "invalid Foundation error chain");
  for (const entry of errors) {
    const err = object(entry);
    assert(
      Object.keys(err).length === 2 &&
        typeof err.domain === "string" &&
        /^[A-Za-z0-9_.-]{1,80}$/u.test(err.domain) &&
        Number.isSafeInteger(err.code),
      "invalid Foundation error metadata",
    );
  }
  if (value.ok) {
    assert(
      value.platformTemporaryAgreement === true,
      "Foundation temp was not admitted before request",
    );
    assert(
      value.status === 200 &&
        value.acceptedBytes === 680 &&
        value.gitBlob === configBlob &&
        value.failure == null &&
        value.url !== undefined,
      "incomplete Foundation success",
    );
    assert(mode !== "download" || value.moved === true, "missing Foundation callback move");
  }
  return value;
}
