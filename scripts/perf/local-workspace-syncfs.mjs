import { cc } from "bun:ffi";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";

let libc;

/** Keep the Linux writeback error cursor on the original open file description across calls. */
export function syncfs(fd) {
  libc ??= cc({
    source: new URL("./local-workspace-syncfs.c", import.meta.url),
    symbols: { syncfs_errno: { args: ["i32"], returns: "i32" } },
  });
  const errno = libc.symbols.syncfs_errno(fd);
  if (errno) {
    const name = getSystemErrorName(-errno);
    throw Object.assign(
      new Error(
        "syncfs failed: " + name + " (errno " + errno + ") " + getSystemErrorMessage(-errno),
      ),
      { errno },
    );
  }
}

if (import.meta.main) {
  try {
    syncfs(3);
  } catch (error) {
    if (error.errno > 0) {
      console.log(error.errno);
    }
    console.error(error.message);
    console.error("[local-workspace-syncfs] FAILED (exit 1)");
    process.exitCode = 1;
  }
}
