import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

export type HandoffPrefix = { digest: string | undefined; length: number };
const prefixes = new WeakMap<object, HandoffPrefix>();

export function markHandoffPrefix(header: object, objective: string | undefined, length: number) {
  prefixes.set(header, { digest: objective && sha256Hex(objective), length });
}

export function readHandoffPrefix(header?: object) {
  return header && prefixes.get(header);
}
