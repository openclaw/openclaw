#!/usr/bin/env node
import process from "node:process";
import { runNativeHookRelayCliFromArgv } from "./native-hook-relay-cli.js";

process.title = "openclaw-hooks";
let exitCode = 1;
try {
  exitCode = await runNativeHookRelayCliFromArgv(process.argv);
} catch (error) {
  process.stderr.write(
    `native hook relay failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}
process.exitCode = exitCode;
