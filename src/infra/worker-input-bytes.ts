import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function estimateWorkerInputBytes(value: unknown): number {
  if (typeof value === "string") {
    return 8 + value.length * 2;
  }
  if (!value || typeof value !== "object") {
    return 9;
  }
  let bytes = 16;
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      bytes += estimateWorkerInputBytes(key) + estimateWorkerInputBytes(entry);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      bytes += 6 + estimateWorkerInputBytes(entry);
    }
  } else if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      bytes += 8 + key.length * 2 + estimateWorkerInputBytes(value[key]);
    }
  }
  return bytes;
}
