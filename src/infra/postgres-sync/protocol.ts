import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { MessagePort } from "node:worker_threads";
import type { PostgresStatementBatch } from "../diagnostic-process-types.js";
import type { PostgresTrace } from "../diagnostic-trace-propagation.js";

export type PostgresBridge = {
  port: MessagePort;
  control: Int32Array;
  service: Int32Array;
  nextStep?: string;
  requestId: number;
  inTransaction?: boolean;
};

export type PostgresResult = {
  inTransaction: boolean;
  command?: string;
  mutation?: "scoped" | "unscoped";
  rows: Record<string, unknown>[];
  rowCount: number;
  fields: { name: string; dataTypeID: number }[];
};
export type PostgresErrorData = {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  detail?: string;
  constraint?: string;
  column?: string;
};
type StatementTarget = { operation: string; table: string };
export type PostgresStatementTargets = {
  count: number;
  entries: (StatementTarget | undefined)[];
};

export type BridgeCommand =
  | { operation: "connect"; schema: string }
  | { operation: "close" }
  | { operation: "release" }
  | {
      operation: "recovery-generation";
      schema: string;
      storeId: string;
      lock: boolean;
      reconnectIfIdle?: boolean;
      validateIfIdle?: boolean;
    }
  | {
      operation: "query";
      trace?: PostgresTrace & {
        remaining: number;
        targets?: PostgresStatementTargets;
        store?: string;
      };
      schema: string;
      sql: string;
      parameters: readonly SQLInputValue[];
      reconnectIfIdle?: boolean;
      validateIfIdle?: boolean;
    };
export type BridgeRequest = BridgeCommand & {
  id: number;
  deadlineMs: number;
};
export type BridgeReply = { id: number; batch?: PostgresStatementBatch } & (
  | { result: PostgresResult }
  | { generation: string; inTransaction: boolean }
  | { reusable: boolean }
  | { error: PostgresErrorData }
);
export type BridgeWorkerData = {
  port: MessagePort;
  signal: SharedArrayBuffer;
  url: string;
  schema: string;
  connectTimeoutMs: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  readOnly?: boolean;
};

export function preparePostgresQuery(sql: string): {
  sql: string;
  mutation?: PostgresResult["mutation"];
  targets?: PostgresStatementTargets;
} {
  let result = "";
  let parameter = 0;
  let statementStart = true;
  let statement = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let command: string | undefined;
  let targets: PostgresStatementTargets["entries"] | undefined;
  let previousToken: string | undefined;
  let mutation: PostgresResult["mutation"];
  let ctes: Set<string> | undefined;
  let compound = false;
  let relation: "next" | "qualified" | "found" | undefined;

  function identifier(raw: string, keyword?: string) {
    if (parenDepth !== 0 || compound) {
      return;
    }
    if (keyword === "ATOMIC" && previousToken === "BEGIN") {
      compound = true;
      return;
    }
    if (relation === "found") {
      relation = undefined;
      command = undefined;
    }
    if (relation) {
      if (keyword === "ONLY") {
        return;
      }
      const table = keyword ? raw.toLowerCase() : raw.slice(1, -1);
      if (
        command &&
        table.length <= 63 &&
        (relation === "qualified" || command !== "SELECT" || !ctes?.has(table))
      ) {
        (targets ??= [])[statement] = { operation: command, table };
      }
      relation = "found";
      return;
    }
    if (
      command === "WITH" &&
      (previousToken === "WITH" || previousToken === "RECURSIVE" || previousToken === ",")
    ) {
      (ctes ??= new Set()).add(keyword ? raw.toLowerCase() : raw.slice(1, -1));
    }
    if (
      statementStart ||
      (command === "WITH" &&
        previousToken === ")" &&
        keyword &&
        /^(?:SELECT|UPDATE|DELETE|INSERT|MERGE)$/.test(keyword))
    ) {
      command = keyword;
    }
    if (
      command === "UPDATE" ||
      (keyword === "FROM" &&
        previousToken !== "DISTINCT" &&
        (command === "SELECT" || command === "DELETE")) ||
      (keyword === "INTO" && (command === "INSERT" || command === "MERGE"))
    ) {
      relation = "next";
    }
  }

  for (let i = 0; i < sql.length;) {
    const rest = sql.slice(i);
    const quoted =
      /^(?:[eE]'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|--[^\r\n]*)/.exec(
        rest,
      );
    const dollar = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9\u0080-\uFFFF]*)?\$/.exec(rest)?.[0];
    if (rest.startsWith("/*")) {
      let end = i + 2;
      let depth = 1;
      while (end < sql.length && depth > 0) {
        if (sql.startsWith("/*", end)) {
          depth++;
          end += 2;
        } else if (sql.startsWith("*/", end)) {
          depth--;
          end += 2;
        } else {
          end++;
        }
      }
      result += sql.slice(i, end);
      i = end;
    } else if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      const next = end < 0 ? sql.length : end + dollar.length;
      result += sql.slice(i, next);
      i = next;
      previousToken = undefined;
      statementStart = false;
    } else if (quoted) {
      result += quoted[0];
      i += quoted[0].length;
      if (!quoted[0].startsWith("--")) {
        if (quoted[0].startsWith('"')) {
          identifier(quoted[0]);
        }
        previousToken = undefined;
        statementStart = false;
      }
    } else {
      if (statementStart && /^pragma\b/i.test(rest)) {
        throw new Error("The PostgreSQL engine does not support PRAGMA statements");
      }
      const number = /^(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?[\d_]+)?/.exec(rest)?.[0];
      if (number) {
        result += number;
        i += number.length;
        previousToken = undefined;
        statementStart = false;
        continue;
      }
      const word = /^[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9$\u0080-\uFFFF]*/.exec(rest)?.[0];
      if (word) {
        const keyword = word.toUpperCase();
        identifier(word, keyword);
        if (previousToken !== "AS" && previousToken !== ".") {
          if (keyword === "INTO" && previousToken !== "INSERT" && previousToken !== "MERGE") {
            mutation = "unscoped";
          } else if (
            mutation === undefined &&
            /^(?:INSERT|UPDATE|DELETE|MERGE)$/.test(keyword) &&
            !(keyword === "UPDATE" && (previousToken === "FOR" || previousToken === "KEY"))
          ) {
            mutation = "scoped";
          }
        }
        previousToken = keyword;
        result += word;
        i += word.length;
        statementStart = false;
        continue;
      }
      const character = sql.charAt(i);
      if (!/\s/.test(character)) {
        previousToken = character;
      }
      if (character === "[") {
        bracketDepth++;
      } else if (character === "]" && bracketDepth > 0) {
        bracketDepth--;
      }
      if (character === "?" && bracketDepth === 0 && sql[i + 1] === "?") {
        result += "?";
        i += 2;
      } else if (character === "?" && bracketDepth === 0) {
        result += `$${++parameter}`;
        i++;
      } else {
        result += character;
        i++;
      }
      if (character === ";") {
        compound ||= parenDepth > 0;
        if (!statementStart) {
          statement++;
        }
        command = undefined;
        relation = undefined;
        ctes = undefined;
        statementStart = true;
      } else if (!/\s/.test(character)) {
        if (relation) {
          const qualified = relation === "found" && character === ".";
          if (targets && (qualified || (character === "(" && command === "SELECT"))) {
            targets[statement] = undefined;
          }
          relation = qualified ? "qualified" : undefined;
          if (!qualified) {
            command = undefined;
          }
        }
        if (character === "(") {
          parenDepth++;
        } else if (character === ")") {
          parenDepth--;
        }
        statementStart = false;
      }
    }
  }
  return {
    sql: result,
    mutation,
    targets:
      targets && !compound
        ? { count: statement + (statementStart ? 0 : 1), entries: targets }
        : undefined,
  };
}

export function validatePostgresBindings(parameters: readonly unknown[]): void {
  for (const value of parameters) {
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "bigint" &&
      !ArrayBuffer.isView(value)
    ) {
      throw new TypeError(
        "SQL bindings must be null, numbers, bigints, strings, or ArrayBuffer views",
      );
    }
  }
}

export function decodePostgresRows(
  result: Pick<PostgresResult, "rows" | "fields">,
  readBigInts: boolean,
) {
  return result.rows.map((row) =>
    Object.fromEntries(
      result.fields.map((field) => {
        const value = row[field.name];
        let decoded: SQLOutputValue;
        if (value === null) {
          decoded = null;
        } else if (field.dataTypeID === 20) {
          if (typeof value !== "string") {
            throw new TypeError("PostgreSQL int8 results must be text");
          }
          const integer = BigInt(value);
          if (readBigInts) {
            decoded = integer;
          } else {
            const number = Number(integer);
            if (!Number.isSafeInteger(number)) {
              throw new RangeError(
                `PostgreSQL int8 ${integer} cannot be represented safely as a number`,
              );
            }
            decoded = number;
          }
        } else if (value instanceof Uint8Array) {
          decoded = new Uint8Array(value);
        } else if (typeof value === "boolean") {
          decoded = Number(value);
        } else if (
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "bigint"
        ) {
          decoded = value;
        } else {
          throw new TypeError(`Unsupported PostgreSQL result type for column ${field.name}`);
        }
        return [field.name, decoded];
      }),
    ),
  );
}

export function isPostgresConnectionError(sqlState?: string): boolean {
  return !sqlState || sqlState.startsWith("08") || /^57P0[123]$/.test(sqlState);
}

export const POSTGRES_QUERY_CANCELED_ERROR_NAME = "PostgresQueryCanceledError";

export function decodePostgresError(data: PostgresErrorData): Error {
  const cause = Object.assign(new Error(data.message), data);
  if (data.code === "57014") {
    cause.name = POSTGRES_QUERY_CANCELED_ERROR_NAME;
  }
  if (data.code === "55P03" || data.code === "40P01" || data.code === "40001") {
    return Object.assign(new Error(data.message, { cause }), {
      code: "ERR_SQLITE_ERROR",
      errcode: 5,
    });
  }
  const constraints: Record<string, [number, string]> = {
    "23505": [2067, "UNIQUE"],
    "23503": [787, "FOREIGN KEY"],
    "23502": [1299, "NOT NULL"],
    "23514": [275, "CHECK"],
  };
  const constraint = constraints[data.code ?? ""];
  return constraint
    ? Object.assign(
        new Error(
          `${constraint[1]} constraint failed: ${data.constraint ?? data.column ?? "unknown"}`,
          { cause },
        ),
        { code: "ERR_SQLITE_ERROR", errcode: constraint[0] },
      )
    : cause;
}
