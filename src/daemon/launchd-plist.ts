import fs from "node:fs/promises";
import { asOptionalRecord, isStringRecord } from "@openclaw/normalization-core/record-coerce";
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

// launchd defaults to a 10s spawn throttle. Keep that default explicitly so
// crash loops back off instead of respawning every second while still allowing
// explicit kickstart restarts to take effect.
// launchd stores plist integer values in decimal; 0o077 renders as 63 (owner-only files).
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

const LAUNCH_AGENT_OTHER_ACTIVATION_KEYS = [
  "OnDemand",
  "StartCalendarInterval",
  "StartInterval",
  "StartOnMount",
  "WatchPaths",
  "QueueDirectories",
  "MachServices",
  "Sockets",
  "LaunchEvents",
];
export const LAUNCH_AGENT_ACTIVATION_KEYS: ReadonlySet<string> = new Set([
  "RunAtLoad",
  "KeepAlive",
  ...LAUNCH_AGENT_OTHER_ACTIVATION_KEYS,
]);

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
  // Custom state dirs can also contain service-env; use the generated env dir closest to the file.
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
  // Legacy/corrupted plists may preserve the label-derived wrapper name inside
  // a mangled service-env path. Still unwrap it so the next rewrite can repair.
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
  // Corrupted wrapper args can still point near the generated env dir. Try the
  // sibling canonical env file before giving up so repair rewrites retain env.
  for (const candidate of candidateEnvFilePaths) {
    try {
      content = await fs.readFile(candidate, "utf8");
      break;
    } catch (error) {
      if (options?.requireEffective) {
        throw error;
      }
      // Keep trying; mangled wrapper args may still have the canonical env file.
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
        throw new Error("Unsupported LaunchAgent environment syntax");
      }
      continue;
    }
    const key = match[1];
    let value = match[2];
    if (!key || value === undefined) {
      continue;
    }
    // Only an unfinished writer literal (including '\'' escapes) consumes another line.
    while (/^'(?:[^']|'\\'')*$/.test(value) && index + 1 < lines.length) {
      value += `\n${lines[++index]}`;
    }
    const parsedValue = parseGeneratedEnvValue(value);
    // Strict inspection accepts the writer's literal syntax, never shell expressions.
    if (
      options?.requireEffective &&
      quoteLaunchAgentEnvironmentValue(parsedValue) !== value.trim()
    ) {
      throw new Error("Unsupported LaunchAgent environment value");
    }
    environment[key] = parsedValue;
  }
  return environment;
}

const renderEnvDict = (env: Record<string, string | undefined> | undefined): string => {
  if (!env) {
    return "";
  }
  // An explicit empty NODE_OPTIONS blocks inherited supervisor preload/heap flags.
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
    timeoutMs: Math.max(1, Math.min(timeoutMs, 5_000)),
    maxBuffer: 1024 * 1024,
    logOutput: false,
  });
  return stdout;
}

export function normalizeLaunchdPlistXml(contents: Uint8Array, timeoutMs = 5_000): Promise<string> {
  return convertPlist(normalizePlist(contents), timeoutMs);
}

/** Edit the saved job in memory so arbitrary launchd policy, including data/date values, survives. */
export async function retargetLaunchAgentPlist(
  contents: Uint8Array,
  argv: string[],
  sqliteLibrary?: string,
  migrateInlineEnvironment = false,
): Promise<string> {
  const { DOMParser } = await import("linkedom");
  const xml = await normalizeLaunchdPlistXml(contents);
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const dict = doc.querySelector("plist > dict")!;
  const key = (name: string) =>
    [...dict.children].find((node) => node.localName === "key" && node.textContent === name);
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
    // The native writer has moved these values into the private environment file.
    for (const field of [envKey, key("Program")]) {
      field?.nextElementSibling?.remove();
      field?.remove();
    }
  } else if (sqliteLibrary) {
    const environment = envKey?.nextElementSibling ?? doc.createElement("dict");
    if (!envKey) {
      dict.append(element("key", "EnvironmentVariables"), environment);
    }
    environment.append(element("key", "OPENCLAW_SQLITE_LIBRARY"), element("string", sqliteLibrary));
  }
  return xml.slice(0, xml.indexOf("<plist")) + doc.documentElement.outerHTML + "\n";
}

// Shutdown needs synchronous inspection. Both runners execute the same native decoder.
function* launchdPlistMetadata(
  source: string | Uint8Array,
): Generator<PlistConversion, Record<string, unknown> | undefined, string> {
  const xml = yield normalizePlist(source);
  // Native XML escapes literal tag text; placeholders remain invalid command fields.
  const json = yield {
    args: ["-convert", "json", "-o", "-", "--", "-"],
    input: xml.replace(/<(data|date)>[\s\S]*?<\/\1>/g, "<integer>0</integer>"),
  };
  return asOptionalRecord(JSON.parse(json));
}

export async function decodeLaunchdPlistMetadata(
  contents: Uint8Array,
  timeoutMs = 5_000,
): Promise<Record<string, unknown> | undefined> {
  const deadline = performance.now() + Math.min(timeoutMs, 5_000);
  const decoder = launchdPlistMetadata(contents);
  let step = decoder.next();
  while (!step.done) {
    step = decoder.next(await convertPlist(step.value, deadline - performance.now()));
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
    const plist = await decodeLaunchdPlistMetadata(contents, options?.timeoutMs);
    return await resolveLaunchAgentProgramArguments(plist, plistPath, options);
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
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

/** Undefined uses install defaults. An empty list preserves an existing job's omitted flags. */
export function launchAgentStartupPolicyKeys(
  plist: Record<string, unknown> | undefined,
): string[] | undefined {
  if (!plist) {
    return undefined;
  }
  const triggers = LAUNCH_AGENT_OTHER_ACTIVATION_KEYS.filter((key) => Object.hasOwn(plist, key));
  if (plist.RunAtLoad === true && plist.KeepAlive === true) {
    return triggers.length ? triggers : undefined;
  }
  return [...["RunAtLoad", "KeepAlive"].filter((key) => Object.hasOwn(plist, key)), ...triggers];
}

/** Resolve captured plist metadata through the same generated environment owner as file reads. */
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
  // Preserve the wrapper's private environment even when Program needs its original arguments.
  const effectiveProgramArguments =
    layout && !override ? args.slice(layout.commandStartIndex) : args;
  if (options?.requireEffective && !effectiveProgramArguments[0]) {
    throw new Error("Missing LaunchAgent command");
  }
  const environment = { ...inlineEnvironment, ...fileEnvironment };
  const environmentValueSources: Record<string, GatewayServiceEnvironmentValueSource> = {};
  // Track source provenance so repair flows can tell inline plist env from the
  // generated env file and preserve both when they overlap.
  for (const key of Object.keys(environment)) {
    environmentValueSources[key] = !Object.hasOwn(fileEnvironment, key)
      ? "inline"
      : Object.hasOwn(inlineEnvironment ?? {}, key)
        ? "inline-and-file"
        : "file";
  }
  // Program owns execvp's executable; argv[0] may deliberately name something else.
  // Only the existing generated wrapper contract exposes its inner executable.
  if (typeof program === "string" && program) {
    const executable = layout && program === args[0] ? effectiveProgramArguments[0] : program;
    if (executable) {
      options?.onEffectiveExecutable?.(executable);
    }
  }
  const preservePolicy = options?.forRewrite ? launchAgentStartupPolicyKeys(plist) : undefined;
  options?.onManualLaunchAgent?.(
    plist?.RunAtLoad === false &&
      plist.KeepAlive === false &&
      !LAUNCH_AGENT_OTHER_ACTIVATION_KEYS.some((key) => Object.hasOwn(plist, key)),
  );
  return {
    ...(preservePolicy ? { preservePolicy } : {}),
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
