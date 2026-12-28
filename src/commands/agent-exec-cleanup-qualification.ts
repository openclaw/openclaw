import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { CaptureHolder } from "./agent-exec-capture-holder-qualification.js";

// Qualification branch only. The caller owns this terminal; emit fixed labels
// after the actual worker/supervisor decisions, never paths, tokens or messages.
const eventNames = [
  "accepted",
  "temporary",
  "durable",
  "retained",
  "removed",
  "drained",
  "undrained",
  "force-cancel",
  "force-terminal",
  "sandbox",
  "runtime",
  "agent-db",
  "state-db",
  "database-scope",
  "restore",
  "rm",
  "rm-done",
  "removed-ack",
  "cleanup-end",
] as const;
type Event = (typeof eventNames)[number];
const codes = new Set([
  "EBUSY",
  "EPERM",
  "EACCES",
  "ENOTEMPTY",
  "ENOENT",
  "ETIMEDOUT",
  "SQLITE_BUSY",
  "other",
  "none",
]);
const targets = new Set([
  "root",
  "ordinary",
  "compact",
  "state-db",
  "agent-db",
  "other",
  "unknown",
]);
const ordinary =
  /^tmp\/plugin-captures\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/owner\.sqlite(?:-journal|-wal|-shm)?$/u;
const compact = /^tmp\/pg\/[a-z0-9]{25}\/owner\.sqlite(?:-journal|-wal|-shm)?$/u;
const marker = (nonce: string) => "OCX-" + nonce + ":";
const holderStatuses = new Set(["leaf-listed", "leaf-empty", "unverified", "unavailable"]);
const holderLeaves = new Set(["database", "journal", "wal", "shm", "unknown"]);
const holderSyscalls = new Set(["unlink", "rmdir", "lstat", "open", "unknown"]);
const holderCounts = [
  "worker",
  "broker",
  "unknown",
  "localReferences",
  "loaded",
  "brokerRetained",
  "processBorrowers",
  "operationBorrowers",
  "otherBorrowers",
] as const;

export function markExecCaptureHolder(holder: CaptureHolder) {
  const nonce = process.env.OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT;
  if (nonce && /^[0-9a-f]{12}$/u.test(nonce)) {
    process.stderr.write(
      "\n" +
        marker(nonce) +
        [
          "holder",
          holder.status,
          holder.leaf,
          holder.syscall,
          ...holderCounts.map((key) => holder[key]),
        ].join("/") +
        "!\n",
    );
  }
}
export function targetClass(root: string | undefined, file: unknown) {
  if (!root || typeof file !== "string" || !path.isAbsolute(file)) {
    return "unknown";
  }
  const relative = path.relative(root, file).split(path.sep).join("/");
  if (relative === "") {
    return "root";
  }
  if (relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) {
    return "unknown";
  }
  if (ordinary.test(relative)) {
    return "ordinary";
  }
  if (compact.test(relative)) {
    return "compact";
  }
  if (/^state\/openclaw\.sqlite(?:-wal|-shm|-journal)?$/u.test(relative)) {
    return "state-db";
  }
  if (/^agents\/[^/]+\/agent\/openclaw-agent\.sqlite(?:-wal|-shm|-journal)?$/u.test(relative)) {
    return "agent-db";
  }
  return "other";
}

export function markExecCleanup(event: Event, error?: unknown, root?: string) {
  const nonce = process.env.OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT;
  if (!nonce || !/^[0-9a-f]{12}$/u.test(nonce)) {
    return;
  }
  const record = asOptionalRecord(error);
  const code =
    error === undefined
      ? "none"
      : typeof record?.code === "string" && codes.has(record.code)
        ? record.code
        : "other";
  process.stderr.write(
    "\n" + marker(nonce) + [event, code, targetClass(root, record?.path)].join("/") + "!\n",
  );
}

export function observeExecCleanup(nonce: string) {
  const prefix = marker(nonce);
  let tail = "";
  const events: string[] = [];
  let truncated = false;
  let captureHolder: CaptureHolder | undefined;
  return {
    consume(chunk: string) {
      // The ConPTY may split a record at any byte. Only a bounded incomplete
      // marker survives this call; captured operator output never enters the receipt.
      const data = tail + chunk;
      let from = 0;
      let start = data.indexOf(prefix, from);
      while (start !== -1) {
        const end = data.indexOf("!", start + prefix.length);
        if (end === -1) {
          break;
        }
        const fields = data.slice(start + prefix.length, end);
        const values = fields.split("/");
        const [event, code, target] = values;
        if (
          event === "holder" &&
          values.length === holderCounts.length + 4 &&
          code &&
          holderStatuses.has(code) &&
          target &&
          holderLeaves.has(target) &&
          values[3] &&
          holderSyscalls.has(values[3]) &&
          values.slice(4).every((v) => /^(?:0|[1-9]\d{0,3})$/u.test(v))
        ) {
          if (captureHolder) {
            truncated = true;
          } else {
            captureHolder = Object.fromEntries([
              ["status", code],
              ["leaf", target],
              ["syscall", values[3]],
              ...holderCounts.map((key, i) => [key, Number(values[i + 4])]),
            ]) as CaptureHolder;
          }
        } else if (
          fields.length < 60 &&
          values.length === 3 &&
          eventNames.some((name) => name === event) &&
          code &&
          codes.has(code) &&
          target &&
          targets.has(target)
        ) {
          if (events.length < 32) {
            events.push(fields);
          } else {
            truncated = true;
          }
        }
        from = end + 1;
        start = data.indexOf(prefix, from);
      }
      tail = data.slice(Math.max(from, data.length - 120));
    },
    receipt() {
      return { events, truncated, ...(captureHolder ? { captureHolder } : {}) };
    },
  };
}
