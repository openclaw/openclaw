import type { SessionRow } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { registerSerializedJsonArray } from "./serialized-json.js";

const encodings = new WeakMap<SessionRow, { json: string; utf8Bytes: number | undefined }>();

export function registerSerializedSessionRow(
  row: SessionRow,
  encoded: string,
  utf8Bytes: number,
): void {
  encodings.set(row, { json: encoded, utf8Bytes });
}

export function sessionRowEncodingBytes(row: SessionRow): number {
  return (encodings.get(row)?.json.length ?? 0) * 2;
}

function sessionRowEncoding(row: SessionRow) {
  let encoded = encodings.get(row);
  if (encoded === undefined) {
    encoded = { json: JSON.stringify(row), utf8Bytes: undefined };
    encodings.set(row, encoded);
  }
  return encoded;
}

export function serializeSessionRow(row: SessionRow): string {
  return sessionRowEncoding(row).json;
}

export function registerSerializedSessionRowArray(rows: SessionRow[]): void {
  let utf8Bytes = 0;
  const json = rows.map((row) => {
    const encoding = sessionRowEncoding(row);
    utf8Bytes += encoding.utf8Bytes ??= Buffer.byteLength(encoding.json);
    return encoding.json;
  });
  registerSerializedJsonArray(rows, json, utf8Bytes);
}
