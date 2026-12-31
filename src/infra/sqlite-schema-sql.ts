const TABLE_CONSTRAINT_KEYWORDS = new Set(["CHECK", "FOREIGN", "PRIMARY", "UNIQUE"]);
const SQLITE_ROWID_ALIASES = ["_rowid_", "rowid", "oid"] as const;

export function extractSqliteTableSchema(
  schema: string,
  table: string,
  options: { endMarker?: string; includeEndMarker?: boolean; errorMessage?: string } = {},
): string {
  const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
  const endMarker =
    options.endMarker ?? schema.slice(start).match(/\n\) STRICT(?:, WITHOUT ROWID)?;/u)?.[0];
  const end = endMarker ? schema.indexOf(endMarker, start) : -1;
  if (start < 0 || !endMarker || end < start) {
    throw new Error(options.errorMessage ?? `Canonical schema markers are missing for ${table}`);
  }
  return schema.slice(start, end + (options.includeEndMarker === false ? 0 : endMarker.length));
}

type SqlToken = {
  end: number;
  keyword: string | null;
  raw: string;
};

export function readTableConstraintKeyword(sql: string, first: SqlToken): string | null {
  let token: SqlToken | null = first;
  if (token.keyword === "CONSTRAINT") {
    const name = readSqlToken(sql, token.end);
    token = name ? readSqlToken(sql, name.end) : null;
  }
  return token?.keyword && TABLE_CONSTRAINT_KEYWORDS.has(token.keyword) ? token.keyword : null;
}

export function readSqlToken(sql: string, start: number): SqlToken | null {
  let index = start;
  while (index < sql.length && /\s/u.test(sql[index] ?? "")) {
    index += 1;
  }
  const char = sql[index];
  if (!char) {
    return null;
  }
  if (char === '"' || char === "`" || char === "[") {
    const end = skipSqlQuoted(sql, index, char);
    return { end, keyword: null, raw: sql.slice(index, end) };
  }
  let end = index;
  while (end < sql.length && !/[\s(,]/u.test(sql[end] ?? "")) {
    end += 1;
  }
  const raw = sql.slice(index, end);
  return { end, keyword: raw.toUpperCase(), raw };
}

export function normalizeSqlIdentifier(identifier: string): string {
  if (identifier.startsWith('"') && identifier.endsWith('"')) {
    return identifier.slice(1, -1).replaceAll('""', '"').toLowerCase();
  }
  if (identifier.startsWith("`") && identifier.endsWith("`")) {
    return identifier.slice(1, -1).replaceAll("``", "`").toLowerCase();
  }
  if (identifier.startsWith("[") && identifier.endsWith("]")) {
    return identifier.slice(1, -1).toLowerCase();
  }
  return identifier.toLowerCase();
}

export function foldSqliteIdentifierCase(identifier: string): string {
  return identifier.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function normalizeSchemaSql(sql: string | null): string | null {
  if (sql === null) {
    return null;
  }
  const normalized = normalizeSqlWhitespace(sql).replace(/;\s*$/u, "").trim();
  return normalized.replace(
    /^(CREATE (?:TABLE|VIRTUAL TABLE|UNIQUE INDEX|INDEX|TRIGGER)) IF NOT EXISTS /iu,
    "$1 ",
  );
}

export function splitSqlList(sql: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (const index of unquotedSqlIndexes(sql, 0)) {
    const char = sql[index];
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      items.push(sql.slice(start, index));
      start = index + 1;
    }
  }
  items.push(sql.slice(start));
  return items;
}

export function findSqlCharacter(sql: string, character: string): number {
  for (const index of unquotedSqlIndexes(sql, 0)) {
    if (sql[index] === character) {
      return index;
    }
  }
  return -1;
}

export function hasUnquotedSqlKeyword(sql: string, keywords: RegExp): boolean {
  const starts = new Set<number>();
  for (const match of sql.matchAll(keywords)) {
    starts.add(match.index);
  }
  if (starts.size === 0) {
    return false;
  }
  for (const index of unquotedSqlIndexes(sql, 0)) {
    if (starts.has(index)) {
      return true;
    }
  }
  return false;
}

export function findSqlClosingParenthesis(sql: string, open: number): number {
  let depth = 0;
  for (const index of unquotedSqlIndexes(sql, open)) {
    const char = sql[index];
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  throw new Error("SQLite schema contains an unterminated table definition.");
}

export function normalizeSqlWhitespace(sql: string): string {
  let normalized = "";
  let pendingSpace = false;
  const segments = /[^\s'"`[/-]+|\s+|./gsu;
  let segment: RegExpExecArray | null;
  while ((segment = segments.exec(sql))) {
    const index = segment.index;
    const char = segment[0][0] ?? "";
    const quoted = skipSqlQuoted(sql, index, char);
    let text = segment[0];
    if (quoted !== index) {
      text = sql.slice(index, quoted);
      segments.lastIndex = quoted;
    } else {
      const comment = skipSqlComment(sql, index);
      if (comment !== index) {
        pendingSpace = true;
        segments.lastIndex = comment;
        continue;
      }
      if (/\s/u.test(char)) {
        pendingSpace = true;
        continue;
      }
    }
    if (pendingSpace && normalized.length > 0) {
      normalized += " ";
    }
    normalized += text;
    pendingSpace = false;
  }
  return normalized.trim();
}

export function quoteSqliteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function resolveSqliteRowidAlias(columns: readonly { name?: unknown }[]): string | null {
  const declaredNames = new Set(
    columns.flatMap((column) =>
      typeof column.name === "string" ? [column.name.toLowerCase()] : [],
    ),
  );
  return SQLITE_ROWID_ALIASES.find((candidate) => !declaredNames.has(candidate)) ?? null;
}

export function sqliteIndexHintSql(indexIdentifier: string): string {
  return `INDEXED BY ${indexIdentifier}`;
}

function* unquotedSqlIndexes(sql: string, start: number): Generator<number> {
  let index = start;
  while (index < sql.length) {
    const quoted = skipSqlQuoted(sql, index, sql[index] ?? "");
    const next = quoted !== index ? quoted : skipSqlComment(sql, index);
    if (next !== index) {
      index = next;
    } else {
      yield index;
      index += 1;
    }
  }
}

function skipSqlQuoted(sql: string, index: number, quote: string): number {
  if (quote !== "'" && quote !== '"' && quote !== "`" && quote !== "[") {
    return index;
  }
  const closingQuote = quote === "[" ? "]" : quote;
  let cursor = index + 1;
  while (cursor < sql.length) {
    if (sql[cursor] !== closingQuote) {
      cursor += 1;
      continue;
    }
    if (quote !== "[" && sql[cursor + 1] === closingQuote) {
      cursor += 2;
      continue;
    }
    return cursor + 1;
  }
  return sql.length;
}

function skipSqlComment(sql: string, index: number): number {
  if (sql.startsWith("--", index)) {
    const newline = sql.indexOf("\n", index + 2);
    return newline === -1 ? sql.length : newline + 1;
  }
  if (sql.startsWith("/*", index)) {
    const close = sql.indexOf("*/", index + 2);
    return close === -1 ? sql.length : close + 2;
  }
  return index;
}
