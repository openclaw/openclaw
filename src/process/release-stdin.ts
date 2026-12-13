import { fstatSync } from "node:fs";
import { isatty } from "node:tty";

export function releaseProcessStdin(): void {
  let fileBacked = false;
  try {
    const stat = fstatSync(0);
    fileBacked = stat.isFile() || (stat.isCharacterDevice() && !isatty(0));
  } catch {}
  if (!fileBacked) {
    process.stdin.destroy();
  }
}
