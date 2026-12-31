import "../../../test-utils/prepare-compiled-subprocesses.js";
import { promisify } from "node:util";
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
  ...(process.platform === "linux"
    ? [
        { label: "a long raw line", chunks: ["x".repeat(6000)], bytes: 6000, raw: true },
        {
          label: "a control key after a long text prefix",
          chunks: [`${"x".repeat(4096)}\x15`, "ok"],
          bytes: 2,
        },
        {
          label: "a rejected canonical write",
          chunks: [Buffer.alloc(4094, 0x78)],
          reject: "é\n",
          bytes: 4094,
        },
      ]
    : []),
])("PTY reader receives the expected bytes after $label", async (input, { signal }) => {
  const raw = "raw" in input && input.raw;
  const adapter = await createPtyAdapter({
    shell: "/bin/sh",
    args: [
      "-c",
      raw
        ? "stty raw -echo && printf 'READY\\n' && head -c 6000 | tr -cd x | wc -c"
        : "stty icanon -echo icrnl kill '^U' eof '^D' && printf 'READY\\n' && wc -c; exit $?",
    ],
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
    const write = promisify(adapter.stdin!.write);
    for (const chunk of input.chunks) {
      await write(chunk);
    }
    if ("reject" in input && input.reject) {
      await expect(write(input.reject)).rejects.toThrow("4095");
    }
    if (!raw) {
      adapter.stdin!.end();
    }
    expect(await withinTest(done, signal)).toEqual({ code: 0, signal: null });
    expect(output.replace("READY", "").trim()).toBe(String(input.bytes));
  } finally {
    if (!exited) {
      adapter.kill();
    }
    await done;
    adapter.dispose();
  }
});
