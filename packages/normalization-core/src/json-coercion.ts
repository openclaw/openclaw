import { asOptionalRecord } from "./record-coerce.js";

export function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

export function safeParseJsonRecord(value: string): Record<string, unknown> | undefined {
  return /^[\t\n\r ]*\{/.test(value) ? asOptionalRecord(safeParseJson(value)) : undefined;
}
