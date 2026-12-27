import { spawn } from "node:child_process";
import { once } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { writeProtectedCommandInput } from "./protected-command-input.js";

describe("writeProtectedCommandInput", () => {
  it.each([
    'if (require("node:fs").readFileSync(0, "utf8") !== "fixture\\n") process.exitCode = 1;',
    'const s = require("node:fs").readFileSync(0, "utf8"); console.log(s); console.error(s); if (s.length !== 8) process.exitCode = 1;',
  ])("delivers a line over the private pipe to a synthetic consumer", async (script) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exit = once(child, "close");
    const input = Buffer.from("fixture");
    expect(await writeProtectedCommandInput(child.stdin, input, AbortSignal.timeout(5000))).toBe(
      "written",
    );
    expect(await exit).toEqual([0, null]);
    expect(input.every((byte) => byte === 0)).toBe(true);
  });

  it.each(["", "a\nb", "a\rb", "a\0b", "a".repeat(4097)])(
    "rejects invalid input before writing",
    async (value) => {
      let writes = 0;
      const stdin = new Writable({
        write(_chunk, _encoding, callback) {
          writes++;
          callback();
        },
      });
      const input = Buffer.from(value);
      expect(await writeProtectedCommandInput(stdin, input, AbortSignal.timeout(5000))).toBe(
        "invalid",
      );
      expect(writes).toBe(0);
      expect(input.every((byte) => byte === 0)).toBe(true);
    },
  );

  it("returns an opaque result when a write error contains the input", async () => {
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        callback(new Error(chunk.toString()));
      },
    });
    const input = Buffer.from("fixture");
    expect(await writeProtectedCommandInput(stdin, input, AbortSignal.timeout(5000))).toBe(
      "unconfirmed",
    );
    expect(input.every((byte) => byte === 0)).toBe(true);
  });

  it("does not send a pre-aborted submission", async () => {
    const stdin = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("unexpected write"));
      },
    });
    const input = Buffer.from("fixture");
    expect(await writeProtectedCommandInput(stdin, input, AbortSignal.abort())).toBe("unconfirmed");
    expect(stdin.destroyed).toBe(true);
    expect(input.every((byte) => byte === 0)).toBe(true);
  });
});
