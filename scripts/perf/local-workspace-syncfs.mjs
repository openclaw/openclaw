import { dlopen } from "bun:ffi";
import assert from "node:assert/strict";

let libc;

/** Keep the Linux writeback error cursor on the original open file description across calls. */
export function syncfs(fd) {
  libc ??= dlopen("libc.so.6", { syncfs: { args: ["i32"], returns: "i32" } });
  assert.equal(libc.symbols.syncfs(fd), 0, "syncfs failed");
}

if (import.meta.main) {
  try {
    syncfs(3);
  } catch (error) {
    console.error(error.message);
    console.error("[local-workspace-syncfs] FAILED (exit 1)");
    process.exitCode = 1;
  }
}
