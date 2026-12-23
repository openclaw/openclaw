import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { isRecord } from "../../../../src/utils.js";

function numericFields(value: Record<string, unknown>, keys: readonly string[]) {
  const result: Record<string, number> = {};
  for (const key of keys) {
    const number = value[key];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) {
      result[key] = number;
    }
  }
  return result;
}

export async function readForkOwnerDiagnostics(gateway: Pick<QaGatewayChild, "runCli">) {
  let output: string;
  try {
    output = await gateway.runCli([
      "logs",
      "--json",
      "--limit",
      "5000",
      "--max-bytes",
      "1000000",
      "--utc",
    ]);
  } catch {
    return { available: false, notices: 0, records: [] };
  }
  const records: Record<string, unknown>[] = [];
  let notices = 0;
  for (const line of output.split("\n")) {
    const entry = safeParseJsonRecord(line);
    if (entry?.type === "notice") {
      notices++;
    }
    if (entry?.type !== "log" || typeof entry.raw !== "string") {
      continue;
    }
    const raw = safeParseJsonRecord(entry.raw);
    if (!raw) {
      continue;
    }
    const values = Object.values(raw);
    const kind = values.includes("slow SQLite transaction hold")
      ? "transaction"
      : values.includes("slow database statement")
        ? "statement"
        : undefined;
    if (!kind) {
      continue;
    }
    const data = [raw, ...values.filter(isRecord)].find(
      (value) => typeof value.elapsedMs === "number" || typeof value.durationMs === "number",
    );
    if (!data) {
      continue;
    }
    const record: Record<string, unknown> = {
      kind,
      ...numericFields(data, [
        "elapsedMs",
        "durationMs",
        "pid",
        "threadId",
        "rows",
        "changes",
        "thresholdMs",
      ]),
    };
    if (
      typeof data.operation === "string" &&
      ["session.parent-fork.commit", "SELECT", "INSERT", "UPDATE", "DELETE", "WITH"].includes(
        data.operation,
      )
    ) {
      record.operation = data.operation;
    }
    if (typeof data.id === "string" && /^[a-f0-9]{16}$/.test(data.id)) {
      record.id = data.id;
    }
    if (typeof data.isMainThread === "boolean") {
      record.isMainThread = data.isMainThread;
    }
    if (isRecord(data.phases)) {
      record.phases = numericFields(data.phases, [
        "prepareMs",
        "beginMs",
        "sqlMs",
        "statementExecutionMs",
        "callbackOtherMs",
        "callbackGcMs",
        "hostAdmissionWaitMs",
        "databaseAdmissionWaitMs",
        "commitMs",
        "prepareCommitMs",
        "nativeCommitMs",
      ]);
    }
    records.push(record);
  }
  return { available: true, notices, records };
}
