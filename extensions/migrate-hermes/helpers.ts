import fs from "node:fs/promises";
import { parse as parseDotenv } from "dotenv";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parse as parseYaml } from "yaml";

export async function readText(filePath: string | undefined): Promise<string | undefined> {
  return filePath
    ? await fs
        .realpath(filePath)
        .then((resolvedPath) => readRegularFile({ filePath: resolvedPath }))
        .then(({ buffer }) => buffer.toString("utf8"))
        .catch(() => undefined)
    : undefined;
}

export async function readUtf8Text(filePath: string | undefined): Promise<string | undefined> {
  if (!filePath) {
    return undefined;
  }
  try {
    const { buffer } = await readRegularFile({ filePath: await fs.realpath(filePath) });
    return decodeUtf8Input(buffer, "Source file");
  } catch (error) {
    throw new Error(
      `Failed reading text file ${filePath}: ${formatErrorMessage(error)}. Use an ordinary readable UTF-8 file and retry migration.`,
      { cause: error },
    );
  }
}

export function parseEnv(content: string | undefined): Record<string, string> {
  return content ? parseDotenv(content) : {};
}

export function parseHermesConfig(content: string | undefined): Record<string, unknown> {
  return content ? asNonArrayRecord(parseYaml(content)) : {};
}
