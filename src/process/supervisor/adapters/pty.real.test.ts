import "../../../test-utils/prepare-compiled-subprocesses.js";
import { expect, test } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { createPtyAdapter } from "./pty.js";

test.skipIf(process.platform === "win32").for([
  { label: "a partial line", chunks: ["abc"], bytes: 3 },
  { label: "earlier string and Buffer writes", chunks: ["a", Buffer.from("bc"), ""], bytes: 3 },
  { label: "empty input", chunks: [""], bytes: 0 },
  { label: "a newline", chunks: ["abc\n"], bytes: 4 },
  { label: "a carriage return", chunks: ["abc\r"], bytes: 4 },
])("PTY EOF completes a canonical reader after $label", async ({ chunks, bytes }, { signal }) => {
  const adapter = await createPtyAdapter({
    shell: "/bin/sh",
    args: ["-c", "stty icanon -echo icrnl eof '^D' && printf 'READY\\n' && wc -c; exit $?"],
  });
  let exited = false;
  const done = adapter.wait().then((outcome) => {
    exited = true;
    return outcome;
  });
  const ready = createDeferredCore();
  let output = "";
  adapter.onStdout((chunk) => {
    output += chunk;
    if (output.includes("READY")) {
      ready.resolve();
    }
  });
  try {
    await withinTest(
      awaitGateBeforeSettlement(ready.promise, done, "PTY reader exited before becoming ready"),
      signal,
    );
    for (const chunk of chunks) {
      adapter.stdin!.write(chunk);
    }
    adapter.stdin!.end();
    expect(await withinTest(done, signal)).toEqual({ code: 0, signal: null });
    expect(output.replace("READY", "").trim()).toBe(String(bytes));
  } finally {
    if (!exited) {
      adapter.kill();
    }
    await done;
    adapter.dispose();
  }
});
