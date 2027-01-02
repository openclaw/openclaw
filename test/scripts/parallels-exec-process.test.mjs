import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeSdk } from "../../scripts/e2e/parallels/parallels-exec.ts";

const client = fileURLToPath(
  new URL("../../scripts/e2e/parallels/parallels-exec.ts", import.meta.url),
);

const nativeBinary = process.env.OPENCLAW_PARALLELS_TEST_NATIVE_BINARY;
const sdkRunner = `
const { executeSdk } = await import(process.argv[1]);
try { process.exitCode = await executeSdk(process.argv[2], process.argv.slice(3)); }
catch (error) {
  console.error('[parallels-exec] ' + error.code);
  console.error('[parallels-exec] FAILED (exit 125)');
  process.exitCode = 125;
}
`;
test(
  "native SDK child inherits the host group and settles before wrapper exit",
  {
    skip: !nativeBinary || process.platform === "win32",
  },
  async () => {
    assert.equal(await executeSdk(nativeBinary, ["--native", "--self-check"]), 0);
    const directory = mkdtempSync(path.join(tmpdir(), "openclaw-parallels-sdk-process-"));
    let child;
    let nativePid;
    try {
      const input = Buffer.from([102, 10, 0, 255, 108, 10]);
      for (const guest of ["posix", "windows"]) {
        const result = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", sdkRunner, pathToFileURL(client).href, nativeBinary, guest],
          { input, timeout: 10000 },
        );
        assert.ifError(result.error);
        assert.equal(result.status, guest === "windows" ? 255 : 7);
        assert.deepEqual(result.stdout, input);
        assert.equal(
          result.stderr.toString(),
          "guest-stderr\n" +
            (guest === "windows" ? "[parallels-exec] Windows guest exit code 0x00000100\n" : ""),
        );
      }
      const missing = path.join(directory, "missing-client");
      const invalid = path.join(directory, "invalid-client");
      writeFileSync(invalid, "# inert unsupported executable format fixture\n", { mode: 0o700 });
      for (const binary of process.platform === "darwin" ? [missing, invalid] : [missing]) {
        const result = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", sdkRunner, pathToFileURL(client).href, binary],
          { encoding: "utf8", timeout: 10000 },
        );
        assert.ifError(result.error);
        assert.equal(result.status, 125);
        assert.equal(result.signal, null);
        assert.match(result.stderr, /\[parallels-exec\] FAILED \(exit 125\)\n$/u);
      }
      for (const signal of ["SIGINT", "SIGTERM"]) {
        child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            sdkRunner,
            pathToFileURL(client).href,
            nativeBinary,
            "signal",
          ],
          { detached: true, stdio: ["ignore", "pipe", "pipe"] },
        );
        const closed = once(child, "close");
        let output = "";
        let error = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
        });
        child.stderr.on("data", (chunk) => {
          error += chunk;
        });
        while (!output.includes("\n"))
          await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
        nativePid = Number(output.split("\n")[0]);
        assert.ok(Number.isInteger(nativePid) && nativePid > 0);
        assert.notEqual(nativePid, child.pid);
        if (signal === "SIGINT") child.kill(signal);
        else process.kill(-child.pid, signal);
        assert.deepEqual(await closed, signal === "SIGINT" ? [130, null] : [null, signal]);
        assert.throws(() => process.kill(nativePid, 0), { code: "ESRCH" });
        assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
        if (signal === "SIGINT") {
          assert.equal(output, `${nativePid}\ncleanup complete\n`);
          assert.match(error, /interrupted\n\[parallels-exec\] FAILED \(exit 130\)\n$/u);
        }
        nativePid = undefined;
      }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid, "SIGKILL");
        await once(child, "close");
      }
      if (nativePid) {
        try {
          process.kill(nativePid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  "custom vendor CLI works without Python or a compiler on PATH",
  { skip: process.platform === "win32" },
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "openclaw-parallels-process-"));
    let child;
    try {
      writeFileSync(
        path.join(directory, "prlctl"),
        `#!${process.execPath}
import assert from 'node:assert/strict';
import { readFileSync, writeSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'signal' || args[0] === 'ignore') {
  if (args[0] === 'ignore') process.on('SIGTERM', () => {});
  writeSync(2, String(process.pid) + '\\n');
  setInterval(() => {}, 1000);
} else {
  assert.deepEqual(args, ['exec', 'Synthetic VM', '--current-user', 'synthetic-cat', '', 'two words']);
  writeSync(1, readFileSync(0));
  writeSync(2, 'guest-stderr\\n');
  process.exitCode = Number(process.env.SYNTHETIC_EXIT);
}
`,
        { mode: 0o700 },
      );
      const env = { ...process.env, PATH: directory };
      const input = Buffer.from([102, 105, 114, 115, 116, 10, 0, 255, 108, 97, 115, 116, 10]);
      for (const windows of [false, true]) {
        const code = windows ? 255 : 7;
        const result = spawnSync(
          process.execPath,
          [
            client,
            ...(windows ? ["--windows"] : []),
            "--timeout-ms",
            "1000",
            "--",
            "exec",
            "Synthetic VM",
            "--current-user",
            "synthetic-cat",
            "",
            "two words",
          ],
          {
            input,
            env: { ...env, SYNTHETIC_EXIT: String(code) },
            timeout: 10_000,
          },
        );
        assert.ifError(result.error);
        assert.equal(result.status, code);
        assert.deepEqual(result.stdout, input);
        assert.equal(result.stderr.toString(), "guest-stderr\n");
      }
      for (const timeout of ["0", "-1", "2147483648", "1.5", "not-a-number"]) {
        const result = spawnSync(
          process.execPath,
          [client, "--timeout-ms", timeout, "--", "exec", "VM", "true"],
          { env, encoding: "utf8", timeout: 10_000 },
        );
        assert.ifError(result.error);
        assert.equal(result.status, 125);
        assert.match(result.stderr, /\[parallels-exec\] FAILED \(exit 125\)\n$/u);
        assert.equal(result.stdout, "");
      }
      const expired = spawnSync(
        process.execPath,
        [client, "--deadline-ns", "1", "--", "exec", "VM", "true"],
        { env, encoding: "utf8", timeout: 10000 },
      );
      assert.ifError(expired.error);
      assert.equal(expired.status, 125);
      assert.equal(expired.stdout, "");
      assert.match(
        expired.stderr,
        /SDK command budget exhausted\n\[parallels-exec\] FAILED \(exit 125\)\n$/u,
      );

      for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) {
        child = spawn(process.execPath, [client, "--", "signal"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const closed = once(child, "close");
        const [ready] = await once(child.stderr, "data", { signal: AbortSignal.timeout(10_000) });
        const vendorPid = Number(ready.toString().trim());
        assert.ok(Number.isInteger(vendorPid) && vendorPid > 0);
        assert.notEqual(vendorPid, child.pid);
        child.kill(signal);
        assert.deepEqual(await closed, [null, signal]);
        assert.throws(() => process.kill(vendorPid, 0), { code: "ESRCH" });
      }
      const missing = spawnSync(process.execPath, [client, "--", "exec", "VM", "true"], {
        env: { ...env, PATH: path.join(directory, "missing") },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ifError(missing.error);
      assert.equal(missing.status, 125);
      assert.equal(missing.signal, null);
      assert.match(missing.stderr, /\[parallels-exec\] FAILED \(exit 125\)\n$/u);

      child = spawn(process.execPath, [client, "--", "ignore"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = once(child, "close");
      const [ready] = await once(child.stderr, "data", { signal: AbortSignal.timeout(10_000) });
      const vendorPid = Number(ready.toString().trim());
      assert.ok(Number.isInteger(vendorPid) && vendorPid > 0);
      child.kill("SIGTERM");
      // Match the host supervisor's stop window, including a child that ignores TERM.
      const force = setTimeout(() => child.kill("SIGKILL"), 100);
      try {
        assert.deepEqual(await closed, [null, "SIGTERM"]);
        assert.throws(() => process.kill(vendorPid, 0), { code: "ESRCH" });
      } finally {
        clearTimeout(force);
        try {
          process.kill(vendorPid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }

      if (process.platform === "darwin") {
        writeFileSync(
          path.join(directory, "prlctl"),
          "# inert unsupported executable format fixture\n",
          { mode: 0o700 },
        );
        const unsupported = spawnSync(process.execPath, [client, "--", "exec", "VM", "true"], {
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.ifError(unsupported.error);
        assert.equal(unsupported.status, 125);
        assert.equal(unsupported.stdout, "");
        assert.match(unsupported.stderr, /ENOEXEC/u);
        assert.match(unsupported.stderr, /\[parallels-exec\] FAILED \(exit 125\)\n$/u);
      }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "close");
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
