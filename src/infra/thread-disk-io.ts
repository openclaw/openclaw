import fs from "node:fs";

export function readThreadDiskReadBytes(): number | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    const value = /^read_bytes:\s*(\d+)$/m.exec(
      fs.readFileSync("/proc/thread-self/io", "utf8"),
    )?.[1];
    const bytes = value === undefined ? Number.NaN : Number(value);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}
