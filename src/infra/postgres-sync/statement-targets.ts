type StatementTarget = { operation: string; table: string };

export function traceStatementTargets(sql: string, limit: number) {
  if (limit <= 0) {
    return undefined;
  }
  const entries: (StatementTarget | undefined)[] = [];
  let count = 0;
  let depth = 0;
  let command: string | undefined;
  let firstOperation: string | undefined;
  let collectionsKnown = true;
  let previous = "";
  let ctes: Set<string> | undefined;
  let relation: "next" | "qualified" | "found" | undefined;
  const tokens =
    /--[^\r\n]*|\/\*|[eE]'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9\u0080-\uFFFF]*)?\$|[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9$\u0080-\uFFFF]*|\S/g;
  for (let match; (match = tokens.exec(sql));) {
    const raw = match[0];
    if (
      raw === "'" ||
      raw === '"' ||
      (raw.startsWith("'") && (previous.endsWith("'") || raw.includes("\\")))
    ) {
      return undefined;
    }
    if (previous === "U" && raw === "&" && sql[tokens.lastIndex] === '"') {
      collectionsKnown = false;
    }
    if (raw.startsWith("--")) {
      continue;
    }
    if (raw === "/*") {
      let nesting = 1;
      while (tokens.lastIndex < sql.length && nesting > 0) {
        if (sql.startsWith("/*", tokens.lastIndex)) {
          nesting++;
          tokens.lastIndex += 2;
        } else if (sql.startsWith("*/", tokens.lastIndex)) {
          nesting--;
          tokens.lastIndex += 2;
        } else {
          tokens.lastIndex++;
        }
      }
      continue;
    }
    if (raw.startsWith("$") && raw.length > 1) {
      const end = sql.indexOf(raw, tokens.lastIndex);
      if (end < 0) {
        return undefined;
      }
      tokens.lastIndex = end + raw.length;
    }
    if (raw === ";") {
      if (depth) {
        return undefined;
      }
      if (previous) {
        count++;
      }
      previous = "";
      command = undefined;
      relation = undefined;
      ctes = undefined;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z_0-9$]*$/.test(raw);
    const keyword = word ? raw.toUpperCase() : raw;
    if (previous === "BEGIN" && keyword === "ATOMIC") {
      return undefined;
    }
    if (relation === "found") {
      const qualified = raw === ".";
      if (qualified || (raw === "(" && command === "SELECT")) {
        entries[count] = undefined;
      }
      relation = qualified ? "qualified" : undefined;
      if (qualified) {
        previous = raw;
        continue;
      }
      command = undefined;
    }
    if (raw === "(" || raw === "[") {
      depth++;
      relation = undefined;
    } else if (raw === ")" || raw === "]") {
      depth--;
    } else if (!depth && count < limit) {
      const name = word ? raw.toLowerCase() : raw.startsWith('"') ? raw.slice(1, -1) : undefined;
      if (relation && command) {
        if (keyword !== "ONLY") {
          if (name && (relation === "qualified" || command !== "SELECT" || !ctes?.has(name))) {
            entries[count] = { operation: command, table: name };
          }
          relation = "found";
        }
      } else {
        if (
          name &&
          command === "WITH" &&
          (previous === "WITH" || previous === "RECURSIVE" || previous === ",")
        ) {
          (ctes ??= new Set()).add(name);
        }
        if (
          !previous ||
          (command === "WITH" &&
            previous === ")" &&
            /^(?:SELECT|UPDATE|DELETE|INSERT|MERGE)$/.test(keyword))
        ) {
          command = keyword;
          if (count === 0 && word) {
            firstOperation = keyword;
          }
        }
        if (
          command === "UPDATE" ||
          (keyword === "FROM" &&
            previous !== "DISTINCT" &&
            (command === "SELECT" || command === "DELETE")) ||
          (keyword === "INTO" && (command === "INSERT" || command === "MERGE"))
        ) {
          relation = "next";
        }
      }
    }
    previous = keyword;
  }
  return {
    count: count + (previous ? 1 : 0),
    entries: collectionsKnown ? entries : [],
    firstOperation,
  };
}
