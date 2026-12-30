import fs from "node:fs";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { ExpectedCliError } from "./expected-cli-error.js";

export function readPluginAuthoringJson(filePath: string, json5 = false) {
  const { buffer } = readRegularFileSync({ filePath: fs.realpathSync(filePath) });
  const text = decodeUtf8Input(buffer, `JSON file ${filePath}`);
  try {
    const parsed: unknown = (json5 ? parseJsonWithJson5Fallback : JSON.parse)(text);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch (err) {
    const message = `Malformed JSON in ${filePath}`;
    return fail(message, err);
  }
  const guidance = `Expected a JSON object in ${filePath}. Replace the file contents with a JSON object and try again.`;
  return fail(guidance);

  function fail(message: string, cause?: unknown): never {
    throw new ExpectedCliError({
      message,
      humanOutput: terminalText`${message}`,
      machineOutput: message,
      ...(cause === undefined ? {} : { cause }),
    });
  }
}
