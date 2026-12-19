import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

type CleanupSnapshot = Readonly<Record<string, string | number | boolean | null | undefined>>;

export function createServiceChildCleanupTrace(
  readState: () => CleanupSnapshot,
): (phase: string, signal?: string) => void {
  const directory = process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR;
  if (!directory) {
    return () => {};
  }
  let file: string | undefined;
  return (phase, signal) => {
    try {
      const record = {
        ...readState(),
        at: Date.now(),
        atNs: process.hrtime.bigint().toString(),
        pid: process.pid,
        phase,
        signal,
      };
      if (!file) {
        mkdirSync(directory, { recursive: true });
        file = join(directory, `service-child-${process.pid}.jsonl`);
      }
      appendFileSync(file, `${JSON.stringify(record)}\n`);
    } catch {}
  };
}
