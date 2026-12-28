export const MEMORY_TABLE_NAME = "memories";
export const MEMORY_AGENT_ID_COLUMN = "agentId";

export const MEMORY_QUERY_COLUMNS = ["id", "text", "importance", "category", "createdAt"] as const;
export type MemoryQueryColumn = (typeof MEMORY_QUERY_COLUMNS)[number];
export type MemoryQueryFilter = {
  column: MemoryQueryColumn;
  operator: "=" | "!=" | "<>" | "<" | "<=" | ">" | ">=" | "LIKE";
  value: string | number;
};

export function quoteLanceSqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

// The two wordings of core's stranded-reply retry that releases stored: v2026.7.2-beta.1 to
// v2026.11.4, then v2026.11.5-beta.1 on.
const STORED_REPLY_RETRIES = [
  {
    start:
      "[System] Your previous reply was not delivered to the conversation because you did not call " +
      'message(action=send). Your reply text was:\n\n"',
    end:
      '"\n\nPlease deliver this reply now by calling message(action=send). ' +
      "Do not add any extra commentary; just deliver the original reply.",
  },
  {
    start:
      "[System] Your previous reply was not delivered because you did not call " +
      'message(action=send). Your reply text was: "',
    end:
      '". If the user should see a reply, send it now with message(action=send). ' +
      "If no reply is needed, answer exactly NO_REPLY.",
  },
];

export function isStoredReplyRetry(text: string): boolean {
  return STORED_REPLY_RETRIES.some(
    ({ start, end }) => text.startsWith(start) && text.endsWith(end),
  );
}

export const WITHOUT_REPLY_RETRIES_PREDICATE = `NOT (${STORED_REPLY_RETRIES.map(
  ({ start, end }) =>
    `(text LIKE ${quoteLanceSqlString(`${start}%`)} AND text LIKE ${quoteLanceSqlString(`%${end}`)})`,
).join(" OR ")})`;

export function memoryAgentPredicate(agentId: string): string {
  return `${MEMORY_AGENT_ID_COLUMN} = ${quoteLanceSqlString(agentId)}`;
}

export function hasAgentScopeColumn(schema: { fields: Array<{ name: string }> }): boolean {
  return schema.fields.some((field) => field.name === MEMORY_AGENT_ID_COLUMN);
}

export function legacyMemorySchemaError(): Error {
  return new Error(
    'memory-lancedb: the existing memory table predates per-agent isolation. Run "openclaw doctor --fix" to assign legacy rows to the default agent, then restart OpenClaw.',
  );
}
