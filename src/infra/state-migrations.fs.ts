import fs from "node:fs";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { decodeUtf8Input } from "./utf8-input.js";

export type SessionEntryLike = {
  sessionId?: string;
  updatedAt?: number;
} & Record<string, unknown>;

export function readSessionStoreJson5(storePath: string): {
  store: Record<string, SessionEntryLike>;
  ok: boolean;
} {
  try {
    const raw = decodeUtf8Input(fs.readFileSync(storePath), "Legacy session store");
    return parseSessionStoreJson5(raw);
  } catch {}
  return { store: {}, ok: false };
}

export function parseSessionStoreJson5(raw: string): {
  store: Record<string, SessionEntryLike>;
  ok: boolean;
} {
  try {
    const parsed = parseJsonWithJson5Fallback(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { store: parsed as Record<string, SessionEntryLike>, ok: true };
    }
  } catch {}
  return { store: {}, ok: false };
}
