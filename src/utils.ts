import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { terminalText } from "../packages/terminal-core/src/safe-text.js";
import { resolveConfigDir } from "./infra/config-dir.js";
import { resolveEffectiveHomeDir, resolveUserPath } from "./infra/home-dir.js";
import { shortenPathWithHome } from "./infra/home-display.js";
import "./infra/plain-object.js";
import { escapeRegExp as escapeRegExpValue } from "./shared/regexp.js";
export { isPlainObject } from "./infra/plain-object.js";
export { escapeRegExp } from "./shared/regexp.js";
export { sleep } from "./utils/sleep.js";
export { pathExists } from "./infra/fs-safe.js";
export { isRecord } from "@openclaw/normalization-core/record-coerce";
export { resolveConfigDir, resolveUserPath };

export async function ensureDir(dir: string) {
  await fs.promises.mkdir(dir, { recursive: true });
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function clampInt(value: number, min: number, max: number): number {
  return clampNumber(Math.floor(value), min, max);
}

export const clamp = clampNumber;

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- JSON parsing helper lets callers ascribe the expected payload type.
export function tryParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function normalizeE164(number: string): string {
  const withoutPrefix = number.replace(/^[a-z][a-z0-9-]*:/i, "").trim();
  const digits = withoutPrefix.replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}

export { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export function resolveHomeDir(): string | undefined {
  return resolveEffectiveHomeDir(process.env, os.homedir);
}

const HOME_TEXT_START = String.raw`(?<=^|[\s"'\x60(\[{<=:;]|file://)`;
const HOME_TEXT_DELIMITER = String.raw`[\s"'\x60)\]}>]`;

const HOME_TEXT_LIST_NEXT = String.raw`[:;](?=[/\\~$]|[A-Za-z]:)`;

function resolveHomeDisplayPrefix(): { home: string; prefix: string } | undefined {
  const home = resolveHomeDir();
  if (!home) {
    return undefined;
  }
  const explicitHome = normalizeHomeDirValue(process.env.OPENCLAW_HOME);
  if (explicitHome) {
    return { home, prefix: "$OPENCLAW_HOME" };
  }
  return { home, prefix: "~" };
}

export function shortenHomePath(input: string): string {
  const display = resolveHomeDisplayPrefix();
  if (!display) {
    return input;
  }
  return shortenPathWithHome(input, display);
}

export function shortenHomeInString(input: string): string {
  if (!input) {
    return input;
  }
  const display = resolveHomeDisplayPrefix();
  if (!display || path.parse(display.home).root === display.home) {
    return input;
  }
  const pathSeparator = process.platform === "win32" ? String.raw`[\\/]` : "/";
  const homePattern = new RegExp(
    `${HOME_TEXT_START}${escapeRegExpValue(display.home)}(?=$|${pathSeparator}|${HOME_TEXT_DELIMITER}|[.,;:](?:$|${HOME_TEXT_DELIMITER})|${HOME_TEXT_LIST_NEXT})`,
    process.platform === "win32" ? "giu" : "gu",
  );
  return input.replace(homePattern, display.prefix);
}

export function displayPath(input: string): string {
  return terminalText`${shortenHomePath(input)}`;
}

export function displayString(input: string): string {
  return shortenHomeInString(input);
}

export let CONFIG_DIR = resolveConfigDir();

export function pinConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  CONFIG_DIR = resolveConfigDir(env);
  return CONFIG_DIR;
}
