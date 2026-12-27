import fs from "node:fs/promises";
import { asOptionalRecord, isStringRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { hasErrnoCode } from "../infra/errno.js";
import { LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS } from "../infra/gateway-shutdown-budget.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { runExec } from "../process/exec.js";
import { escapeXml } from "../shared/xml.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceEnvironmentValueSource,
  GatewayServiceReadOptions,
} from "./service-types.js";

export { LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS };

export const LAUNCH_AGENT_POLICY = {
  RunAtLoad: true,
  KeepAlive: true,
  ExitTimeOut: LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS,
  ProcessType: "Interactive",
  ThrottleInterval: 10,
  Umask: 0o077,
  StandardInPath: "/dev/null",
} as const;
export const LAUNCH_AGENT_ENV_WRAPPER_SHELL = "/bin/sh";

type LaunchAgentCommand = GatewayServiceCommandConfig & {
  program?: string;
  preservePolicy?: string[];
};

type ReadLaunchAgentProgramArgumentsOptions = GatewayServiceReadOptions & {
  forRewrite?: boolean;
  expectedEnvironmentWrapperPath?: string;
  expectedEnvironmentFilePath?: string;
  generatedEnvironmentLabel?: string;
};

class LaunchAgentEnvironmentError extends Error {
  constructor(problem: string) {
    super(
      `Effective LaunchAgent service command could not be inspected. ${problem} in the service environment file. Back up that file, replace the line with export NAME='value' using the final value after any shell expansion, then retry.`,
    );
  }
}

export function quoteLaunchAgentEnvironmentValue(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function parseGeneratedEnvValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("'") || !trimmed.endsWith("'")) {
    return trimmed;
  }
  return trimmed.slice(1, -1).replaceAll("'\\''", "'");
}

function resolveSiblingGeneratedEnvFilePath(
  envFilePath: string,
  options?: ReadLaunchAgentProgramArgumentsOptions,
): string | undefined {
  const label = options?.generatedEnvironmentLabel?.trim();
  if (!label) {
    return undefined;
  }
  const serviceEnvMarker = "/service-env/";
  const markerIndex = envFilePath.replaceAll("\\", "/").lastIndexOf(serviceEnvMarker);
  if (markerIndex < 0) {
    return undefined;
  }
  const serviceEnvDirEnd = markerIndex + serviceEnvMarker.length - 1;
  return `${envFilePath.slice(0, serviceEnvDirEnd)}/${label}.env`;
}

function isExpectedGeneratedEnvWrapperPair(
  wrapperPath: string | undefined,
  envFilePath: string | undefined,
  options?: ReadLaunchAgentProgramArgumentsOptions,
): boolean {
  if (!wrapperPath || !envFilePath) {
    return false;
  }
  if (!options) {
    return wrapperPath.endsWith("-env-wrapper.sh");
  }
  if (
    options.expectedEnvironmentWrapperPath &&
    options.expectedEnvironmentFilePath &&
    wrapperPath === options.expectedEnvironmentWrapperPath &&
    envFilePath === options.expectedEnvironmentFilePath
  ) {
    return true;
  }
  const label = options.generatedEnvironmentLabel?.trim();
  if (!label) {
    return false;
  }
  const normalizedWrapper = wrapperPath.replaceAll("\\", "/");
  const normalizedEnvFile = envFilePath.replaceAll("\\", "/");
  return (
    normalizedWrapper.includes("/service-env/") &&
    normalizedEnvFile.includes("/service-env/") &&
    normalizedWrapper.includes(`${label}-env-wrapper.sh`) &&
    normalizedEnvFile.includes(`${label}.env`)
  );
}

export function resolveGeneratedEnvWrapperLayout(
  programArguments: string[],
  options?: ReadLaunchAgentProgramArgumentsOptions,
): { envFilePath: string; commandStartIndex: number } | null {
  for (const wrapperIndex of programArguments[0] === LAUNCH_AGENT_ENV_WRAPPER_SHELL
    ? [1, 0]
    : [0]) {
    const wrapperPath = programArguments[wrapperIndex];
    const envFilePath = programArguments[wrapperIndex + 1];
    if (isExpectedGeneratedEnvWrapperPair(wrapperPath, envFilePath, options) && envFilePath) {
      return { envFilePath, commandStartIndex: wrapperIndex + 2 };
    }
  }
  return null;
}

async function readLaunchAgentEnvironmentFile(
  envFilePath: string | undefined,
  options?: ReadLaunchAgentProgramArgumentsOptions,
): Promise<Record<string, string>> {
  if (envFilePath === undefined) {
    return {};
  }
  let content = "";
  const candidateEnvFilePaths = options?.requireEffective
    ? [envFilePath]
    : Array.from(
        new Set(
          [
            envFilePath,
            resolveSiblingGeneratedEnvFilePath(envFilePath, options),
            options?.expectedEnvironmentFilePath,
          ].filter((candidate): candidate is string => Boolean(candidate)),
        ),
      );
  for (const candidate of candidateEnvFilePaths) {
    options?.checkDeadline?.();
    try {
      content = await fs.readFile(candidate, "utf8");
      break;
    } catch (error) {
      if (options?.requireEffective) {
        throw error;
      }
    }
  }
  if (!content) {
    return {};
  }
  const environment: Record<string, string> = {};
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.trimStart();
    if (!line.trim() || line.startsWith("#")) {
      continue;
    }
    const match = line.match(/^export\s+([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/);
    if (!match) {
      if (options?.requireEffective) {
        throw new LaunchAgentEnvironmentError(`Unsupported syntax on line ${index + 1}`);
      }
      continue;
    }
    const key = match[1];
    let value = match[2];
    if (!key || value === undefined) {
      continue;
    }
    while (/^'(?:[^']|'\\'')*$/.test(value) && index + 1 < lines.length) {
      value += `\n${lines[++index]}`;
    }
    const parsedValue = parseGeneratedEnvValue(value);
    if (
      options?.requireEffective &&
      !/^[\w@%+=:,./-]+[ \t]*$/.test(value) &&
      quoteLaunchAgentEnvironmentValue(parsedValue) !== value.trim()
    ) {
      throw new LaunchAgentEnvironmentError(`Unsupported value for ${key}`);
    }
    environment[key] = parsedValue;
  }
  return environment;
}

const renderEnvDict = (env: Record<string, string | undefined> | undefined): string => {
  if (!env) {
    return "";
  }
  const entries = Object.entries(env).filter(
    ([key, value]) => typeof value === "string" && (value.trim() || key === "NODE_OPTIONS"),
  );
  if (entries.length === 0) {
    return "";
  }
  const items = entries
    .map(
      ([key, value]) =>
        `\n    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value?.trim() ?? "")}</string>`,
    )
    .join("");
  return `\n    <key>EnvironmentVariables</key>\n    <dict>${items}\n    </dict>`;
};

type PlistConversion = { args: string[]; input?: Uint8Array | string };

function normalizePlist(source: string | Uint8Array): PlistConversion {
  const file = typeof source === "string" ? source : "-";
  return {
    args: ["-convert", "xml1", "-o", "-", "--", file],
    input: typeof source === "string" ? undefined : source,
  };
}

async function convertPlist({ args, input }: PlistConversion, timeoutMs: number): Promise<string> {
  const { stdout } = await runExec("/usr/bin/plutil", args, {
    input,
    timeoutMs: Math.max(1, timeoutMs),
    maxBuffer: 1024 * 1024,
    logOutput: false,
  });
  return stdout;
}

export function normalizeLaunchdPlistXml(
  contents: Uint8Array,
  timeoutMs = resolveTimeoutMs("daemon.launchd-plist.normalize-launchd-plist-xml", 5_000),
): Promise<string> {
  return convertPlist(normalizePlist(contents), timeoutMs);
}

export async function retargetLaunchAgentPlist(
  contents: Uint8Array,
  argv: string[],
  inlineEnvironment?: Record<string, string>,
  migrateInlineEnvironment = false,
): Promise<string> {
  const { DOMParser } = await import("linkedom");
  const xml = await normalizeLaunchdPlistXml(contents);
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const dict = doc.querySelector("plist > dict")!;
  const key = (name: string, parent = dict) =>
    [...parent.children].find((node) => node.localName === "key" && node.textContent === name);
  const element = (tag: string, value: string) => {
    const node = doc.createElement(tag);
    node.textContent = value;
    return node;
  };
  key("ProgramArguments")!.nextElementSibling!.replaceChildren(
    ...argv.map((arg) => element("string", arg)),
  );
  const envKey = key("EnvironmentVariables");
  if (migrateInlineEnvironment) {
    for (const field of [envKey, key("Program")]) {
      field?.nextElementSibling?.remove();
      field?.remove();
    }
  } else if (inlineEnvironment && Object.keys(inlineEnvironment).length) {
    const environment = envKey?.nextElementSibling ?? doc.createElement("dict");
    if (!envKey) {
      dict.append(element("key", "EnvironmentVariables"), environment);
    }
    for (const [name, replacement] of Object.entries(inlineEnvironment)) {
      const value = key(name, environment)?.nextElementSibling;
      if (value) {
        value.textContent = replacement;
      } else {
        environment.append(element("key", name), element("string", replacement));
      }
    }
  }
  return xml.slice(0, xml.indexOf("<plist")) + doc.documentElement.outerHTML + "\n";
}

function* launchdPlistMetadata(
  source: string | Uint8Array,
): Generator<PlistConversion, Record<string, unknown> | undefined, string> {
  const xml = yield normalizePlist(source);
  const json = yield {
    args: ["-convert", "json", "-o", "-", "--", "-"],
    input: xml.replace(/<(data|date)>[\s\S]*?<\/\1>/g, "<integer>0</integer>"),
  };
  return asOptionalRecord(JSON.parse(json));
}

export async function decodeLaunchdPlistMetadata(
  contents: Uint8Array,
  timeoutMs = resolveTimeoutMs("daemon.launchd-plist.decode-launchd-plist-metadata", 5_000),
  checkDeadline?: () => number,
): Promise<Record<string, unknown> | undefined> {
  const deadline =
    performance.now() +
    Math.min(
      timeoutMs,
      resolveTimeoutMs("daemon.launchd-plist.decode-launchd-plist-metadata", 5_000),
    );
  const decoder = launchdPlistMetadata(contents);
  let step = decoder.next();
  while (!step.done) {
    const remaining = deadline - performance.now();
    const timeout = Math.min(remaining, checkDeadline?.() ?? remaining);
    step = decoder.next(await convertPlist(step.value, timeout));
  }
  return step.value;
}

export type InspectLaunchdCommand = (
  file: string,
  args: string[],
  input?: Uint8Array | string,
) => string | undefined;

export function readLaunchdPlistMetadataSync(plistPath: string, inspect: InspectLaunchdCommand) {
  const decoder = launchdPlistMetadata(plistPath);
  let step = decoder.next();
  while (!step.done) {
    const { args, input } = step.value;
    const stdout = inspect("/usr/bin/plutil", args, input);
    if (stdout === undefined) {
      return undefined;
    }
    step = decoder.next(stdout);
  }
  return step.value;
}

export async function readLaunchAgentProgramArgumentsFromFile(
  plistPath: string,
  options?: ReadLaunchAgentProgramArgumentsOptions,
): Promise<LaunchAgentCommand | null> {
  try {
    const contents = await fs.readFile(plistPath).catch(async (error: unknown) => {
      if (hasErrnoCode(error, "ENOENT")) {
        if (options?.requireEffective) {
          const absent = await fs.lstat(plistPath).then(
            () => false,
            (statError: unknown) => hasErrnoCode(statError, "ENOENT"),
          );
          if (!absent) {
            throw new Error("Unreadable LaunchAgent definition");
          }
        }
        return null;
      }
      throw error;
    });
    if (contents === null) {
      return null;
    }
    const plist = await decodeLaunchdPlistMetadata(
      contents,
      options?.timeoutMs,
      options?.checkDeadline,
    );
    return await resolveLaunchAgentProgramArguments(plist, plistPath, options);
  } catch (error) {
    if (hasCommandProcessCleanupError(error) || error instanceof LaunchAgentEnvironmentError) {
      throw error;
    }
    if (options?.requireEffective) {
      throw new Error("Effective LaunchAgent service command could not be inspected.", {
        cause: error,
      });
    }
    return null;
  }
}

export function readLaunchAgentCommandFields(plist: Record<string, unknown> | undefined) {
  const args = plist?.ProgramArguments;
  const workingDirectory = plist?.WorkingDirectory;
  const inlineEnvironment = plist?.EnvironmentVariables;
  if (
    !Array.isArray(args) ||
    !args.every((arg): arg is string => typeof arg === "string") ||
    (workingDirectory !== undefined && typeof workingDirectory !== "string") ||
    (inlineEnvironment !== undefined && !isStringRecord(inlineEnvironment))
  ) {
    throw new Error("Invalid LaunchAgent command fields");
  }
  return { args, workingDirectory, inlineEnvironment };
}

export function launchAgentStartupPolicyKeys(plist: Record<string, unknown> | undefined): string[] {
  return ["RunAtLoad", "KeepAlive"].filter(
    (key) => plist?.[key] !== undefined && plist[key] !== true,
  );
}

export async function resolveLaunchAgentProgramArguments(
  plist: Awaited<ReturnType<typeof decodeLaunchdPlistMetadata>>,
  plistPath: string,
  options?: ReadLaunchAgentProgramArgumentsOptions,
): Promise<LaunchAgentCommand> {
  const { args, workingDirectory, inlineEnvironment } = readLaunchAgentCommandFields(plist);
  const program = plist?.Program === undefined ? args[0] : plist.Program;
  const override =
    options?.forRewrite && typeof program === "string" && program !== args[0] ? program : undefined;
  const layout = resolveGeneratedEnvWrapperLayout(args, options);
  const fileEnvironment = await readLaunchAgentEnvironmentFile(layout?.envFilePath, options);
  const effectiveProgramArguments =
    layout && !override ? args.slice(layout.commandStartIndex) : args;
  if (options?.requireEffective && !effectiveProgramArguments[0]) {
    throw new Error("Missing LaunchAgent command");
  }
  const environment = { ...inlineEnvironment, ...fileEnvironment };
  const environmentValueSources: Record<string, GatewayServiceEnvironmentValueSource> = {};
  for (const key of Object.keys(environment)) {
    environmentValueSources[key] = !Object.hasOwn(fileEnvironment, key)
      ? "inline"
      : Object.hasOwn(inlineEnvironment ?? {}, key)
        ? "inline-and-file"
        : "file";
  }
  if (typeof program === "string" && program) {
    const executable = layout && program === args[0] ? effectiveProgramArguments[0] : program;
    if (executable) {
      options?.onEffectiveExecutable?.(executable);
    }
  }
  const preservePolicy = options?.forRewrite ? launchAgentStartupPolicyKeys(plist) : [];
  return {
    ...(preservePolicy.length ? { preservePolicy } : {}),
    ...(override ? { program: override } : {}),
    programArguments: effectiveProgramArguments,
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(Object.keys(environment).length > 0 ? { environment } : {}),
    ...(Object.keys(environmentValueSources).length > 0 ? { environmentValueSources } : {}),
    sourcePath: plistPath,
  };
}

export function buildLaunchAgentPlist({
  label,
  comment,
  program,
  programArguments,
  workingDirectory,
  stdoutPath,
  stderrPath,
  environment,
}: {
  label: string;
  comment?: string;
  program?: string;
  programArguments: string[];
  workingDirectory?: string;
  stdoutPath: string;
  stderrPath: string;
  environment?: Record<string, string | undefined>;
}): string {
  const programXml = program
    ? `<key>Program</key>\n    <string>${escapeXml(program)}</string>\n    `
    : "";
  const argsXml = programArguments
    .map((arg) => `\n      <string>${escapeXml(arg)}</string>`)
    .join("");
  const workingDirXml = workingDirectory
    ? `\n    <key>WorkingDirectory</key>\n    <string>${escapeXml(workingDirectory)}</string>`
    : "";
  const commentXml = comment?.trim()
    ? `\n    <key>Comment</key>\n    <string>${escapeXml(comment.trim())}</string>`
    : "";
  const envXml = renderEnvDict(environment);
  const policyXml = Object.entries(LAUNCH_AGENT_POLICY)
    .map(([key, value]) => {
      const type = typeof value === "number" ? "integer" : "string";
      const xml =
        typeof value === "boolean"
          ? `<${value}/>`
          : `<${type}>${escapeXml(String(value))}</${type}>`;
      return `    <key>${key}</key>\n    ${xml}`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n  <dict>\n    <key>Label</key>\n    <string>${escapeXml(label)}</string>\n    ${commentXml}\n${policyXml}\n    ${programXml}<key>ProgramArguments</key>\n    <array>${argsXml}\n    </array>\n    ${workingDirXml}\n    <key>StandardOutPath</key>\n    <string>${escapeXml(stdoutPath)}</string>\n    <key>StandardErrorPath</key>\n    <string>${escapeXml(stderrPath)}</string>${envXml}\n  </dict>\n</plist>\n`;
}
