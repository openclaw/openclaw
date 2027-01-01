import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  envInvocationUsesModifiers,
  inspectEnvInvocation,
  unwrapEnvInvocation,
} from "./command-carriers.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import { parseInlineOptionToken } from "./inline-option-token.js";

export const MAX_DISPATCH_WRAPPER_DEPTH = 4;
export const MAX_DISPATCH_INSPECTION_DEPTH = 32;

const NICE_OPTIONS_WITH_VALUE = new Set(["-n", "--adjustment", "--priority"]);
const CAFFEINATE_OPTIONS_WITH_VALUE = new Set(["-t", "-w"]);
const CAFFEINATE_FLAG_OPTIONS = new Set(["-d", "-i", "-m", "-s", "-u"]);
const STDBUF_OPTIONS_WITH_VALUE = new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);
const FLOCK_SHORT_FLAG_OPTIONS = new Set(["-e", "-F", "-n", "-o", "-s", "-x"]);
const FLOCK_LONG_FLAG_OPTIONS = new Set([
  "--close",
  "--exclusive",
  "--nb",
  "--no-fork",
  "--nonblock",
  "--shared",
  "--verbose",
]);
const FLOCK_SHORT_OPTIONS_WITH_VALUE = new Set(["-E", "-w"]);
const FLOCK_LONG_OPTIONS_WITH_VALUE = new Set(["--conflict-exit-code", "--timeout", "--wait"]);
const TIME_FLAG_OPTIONS = new Set([
  "-a",
  "--append",
  "-h",
  "--help",
  "-l",
  "-p",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "-V",
  "--version",
]);
const TIME_OPTIONS_WITH_VALUE = new Set(["-f", "--format", "-o", "--output"]);
const BSD_SCRIPT_FLAG_OPTIONS = new Set(["-a", "-d", "-k", "-p", "-q", "-r"]);
const BSD_SCRIPT_OPTIONS_WITH_VALUE = new Set(["-F", "-t"]);
const SANDBOX_EXEC_OPTIONS_WITH_VALUE = new Set(["-f", "-p", "-d"]);
const TIMEOUT_FLAG_OPTIONS = new Set(["--foreground", "--preserve-status", "-v", "--verbose"]);
const TIMEOUT_OPTIONS_WITH_VALUE = new Set(["-k", "--kill-after", "-s", "--signal"]);
const XCRUN_FLAG_OPTIONS = new Set([
  "-k",
  "--kill-cache",
  "-l",
  "--log",
  "-n",
  "--no-cache",
  "-r",
  "--run",
  "-v",
  "--verbose",
]);

function isKnownArchSelectorToken(token: string): boolean {
  return (
    token === "-arm64" ||
    token === "-arm64e" ||
    token === "-i386" ||
    token === "-x86_64" ||
    token === "-x86_64h"
  );
}

type WrapperScanDirective = "continue" | "consume-next" | "stop" | "invalid";
type WrapperScanResult = string[] | "ambiguous" | "invalid" | null;

function scanWrapperInvocation(
  argv: string[],
  params: {
    separators?: ReadonlySet<string>;
    onToken: (token: string, lowerToken: string, index: number) => WrapperScanDirective;
    adjustCommandIndex?: (commandIndex: number, argv: string[]) => number | null;
  },
): WrapperScanResult {
  let idx = 1;
  let expectsOptionValue = false;
  while (idx < argv.length) {
    const token = argv[idx] ?? "";
    if (expectsOptionValue) {
      expectsOptionValue = false;
      idx += 1;
      continue;
    }
    if (!token || token !== token.trim()) {
      return "ambiguous";
    }
    if (params.separators?.has(token)) {
      idx += 1;
      break;
    }
    const directive = params.onToken(token, normalizeLowercaseStringOrEmpty(token), idx);
    if (directive === "stop") {
      break;
    }
    if (directive === "invalid") {
      return "invalid";
    }
    if (directive === "consume-next") {
      expectsOptionValue = true;
    }
    idx += 1;
  }
  if (expectsOptionValue) {
    return null;
  }
  const commandIndex = params.adjustCommandIndex ? params.adjustCommandIndex(idx, argv) : idx;
  if (commandIndex === null || commandIndex >= argv.length) {
    return null;
  }
  return argv.slice(commandIndex);
}

export function extractEnvAssignmentKeysFromDispatchWrappers(argv: string[]): string[] {
  return inspectDispatchEnvironment(argv).assignmentKeys;
}

export function inspectDispatchEnvironment(argv: string[]) {
  const assignmentKeys: string[] = [];
  for (const { env, ambiguousUtility } of inspectDispatchChain(argv)) {
    if (ambiguousUtility) {
      return { assignmentKeys, incomplete: true };
    }
    if (env?.prelude) {
      assignmentKeys.push(...env.prelude.assignmentKeys);
    }
  }
  return { assignmentKeys: sortUniqueStrings(assignmentKeys), incomplete: false };
}

function unwrapDashOptionInvocation(
  argv: string[],
  params: {
    onFlag?: (flag: string, token: string, index: number) => WrapperScanDirective;
    flagOptions?: ReadonlySet<string>;
    optionsWithValue?: ReadonlySet<string>;
    attachedValues?: boolean;
    caseSensitive?: boolean;
    allowDoubleDash?: boolean;
    adjustCommandIndex?: (commandIndex: number, argv: string[]) => number | null;
  },
): WrapperScanResult {
  return scanWrapperInvocation(argv, {
    separators: params.allowDoubleDash === false ? undefined : new Set(["--"]),
    onToken: (token, lower, index) => {
      if (!token.startsWith("-") || token === "-") {
        return "stop";
      }
      const comparableToken = params.caseSensitive ? token : lower;
      const { name: flag } = parseInlineOptionToken(comparableToken);
      if (params.onFlag) {
        return params.onFlag(flag, comparableToken, index);
      }
      if (params.flagOptions?.has(flag)) {
        return "continue";
      }
      if (params.optionsWithValue?.has(flag)) {
        return comparableToken.includes("=") ? "continue" : "consume-next";
      }
      if (params.attachedValues && params.optionsWithValue?.has(token.slice(0, 2))) {
        return "continue";
      }
      return "invalid";
    },
    adjustCommandIndex: params.adjustCommandIndex,
  });
}

function unwrapNiceInvocation(argv: string[]): WrapperScanResult {
  return unwrapDashOptionInvocation(argv, {
    onFlag: (flag, lower) => {
      if (/^-\d+$/.test(lower)) {
        return "continue";
      }
      if (NICE_OPTIONS_WITH_VALUE.has(flag)) {
        return lower.includes("=") || lower !== flag ? "continue" : "consume-next";
      }
      if (lower.startsWith("-n") && lower.length > 2) {
        return "continue";
      }
      return "invalid";
    },
  });
}

function unwrapNohupInvocation(argv: string[]): WrapperScanResult {
  return unwrapDashOptionInvocation(argv, {
    onFlag: (_flag, token) =>
      token === "--help" || token === "--version" ? "continue" : "invalid",
  });
}

function isFlockShortFlagCluster(token: string): boolean {
  return /^-[eFnsxo]+$/.test(token);
}

function scanFlockOperands(argv: string[], inspectAttached: boolean): WrapperScanResult {
  return unwrapDashOptionInvocation(argv, {
    caseSensitive: true,
    onFlag: (flag, token) => {
      const lowerFlag = flag.toLowerCase();
      if (
        FLOCK_LONG_FLAG_OPTIONS.has(lowerFlag) ||
        (inspectAttached && (flag === "--fcntl" || flag === "--version" || flag === "--help")) ||
        isFlockShortFlagCluster(token) ||
        FLOCK_SHORT_FLAG_OPTIONS.has(flag)
      ) {
        return "continue";
      }
      if (
        FLOCK_LONG_OPTIONS_WITH_VALUE.has(lowerFlag) ||
        (inspectAttached && (flag === "--start" || flag === "--length")) ||
        FLOCK_SHORT_OPTIONS_WITH_VALUE.has(flag)
      ) {
        return token.includes("=") ? "continue" : "consume-next";
      }
      const option = inspectAttached && /^-[eFnsxo]*[Ew](.*)$/u.exec(token);
      if (option) {
        return option[1] ? "continue" : "consume-next";
      }
      return "invalid";
    },
  });
}

function flockCommand(operands: string[]) {
  const child = operands[1]?.trim();
  return child && (!child.startsWith("-") || child === "-") ? operands.slice(1) : null;
}

function unwrapFlockInvocation(argv: string[]): WrapperScanResult {
  const operands = scanFlockOperands(argv, false);
  return Array.isArray(operands) ? flockCommand(operands) : operands;
}

function inspectTimeInvocation(argv: string[]) {
  let file: string | undefined;
  const command = unwrapDashOptionInvocation(argv, {
    caseSensitive: true,
    onFlag: (flag, token, index) => {
      const short = /^-[alpqv]*([of]|$)/u.exec(token);
      if (
        TIME_FLAG_OPTIONS.has(flag) ||
        short?.[1] === "" ||
        (token.startsWith("--p") && "--portability".startsWith(token))
      ) {
        return "continue";
      }
      if (!short && !TIME_OPTIONS_WITH_VALUE.has(flag)) {
        return "invalid";
      }
      const offset = short ? short[0].length : flag.length + 1;
      const attached = short ? token.length > offset : token.includes("=");
      if (short?.[1] === "o" || flag === "--output") {
        file = attached ? argv[index]?.slice(offset) : argv[index + 1];
      }
      return attached ? "continue" : "consume-next";
    },
  });
  return {
    file,
    command: Array.isArray(command) ? command : null,
    ambiguousUtility: typeof command === "string" ? (true as const) : undefined,
  };
}

export type DispatchInspection = {
  wrapper: string;
  command: string[] | null;
  file?: string;
  env?: ReturnType<typeof inspectEnvInvocation>;
  ambiguousUtility?: true;
};

export function inspectDispatchInvocation(
  argv: string[],
  depth = 0,
): DispatchInspection | undefined {
  const wrapper = normalizeExecutableToken(argv[0] ?? "");
  if (depth >= MAX_DISPATCH_INSPECTION_DEPTH && DISPATCH_WRAPPER_SPEC_BY_NAME.has(wrapper)) {
    return { wrapper, command: null, ambiguousUtility: true };
  }
  if (wrapper === "env") {
    const env = inspectEnvInvocation(argv);
    const { prelude } = env;
    return {
      wrapper,
      env,
      ambiguousUtility: !prelude && env.uncertainCwd ? true : undefined,
      command: prelude ? (prelude.splitArgv ?? argv.slice(prelude.commandIndex)) : null,
    };
  }
  if (wrapper === "time") {
    return { wrapper, ...inspectTimeInvocation(argv) };
  }
  if (
    argv.length === 2 &&
    (argv[1] === "--help" ||
      argv[1] === "--version" ||
      (wrapper === "flock" && (argv[1] === "-V" || argv[1] === "-h"))) &&
    (wrapper === "nice" || wrapper === "stdbuf" || wrapper === "flock")
  ) {
    return { wrapper, command: null };
  }
  if (wrapper === "timeout") {
    const command = unwrapTimeoutInvocation(argv, true);
    return {
      wrapper,
      command: Array.isArray(command) ? command : null,
      ambiguousUtility: typeof command === "string" ? true : undefined,
    };
  }
  if (wrapper === "flock") {
    const operands = scanFlockOperands(argv, true);
    if (Array.isArray(operands) && operands[1]?.trim()) {
      return { wrapper, file: operands[0], command: flockCommand(operands) };
    }
    return {
      wrapper,
      command: null,
      ambiguousUtility: typeof operands === "string" ? true : undefined,
    };
  }
  const result = scanDispatchInvocation(argv, process.platform, true);
  if (result.kind === "not-wrapper") {
    return undefined;
  }
  return result.kind === "unwrapped"
    ? { wrapper, command: result.argv }
    : { wrapper, command: null, ambiguousUtility: result.ambiguousUtility };
}

export function* inspectDispatchChain(argv: string[]) {
  let current = argv;
  for (let depth = 0; ; depth++) {
    const invocation = inspectDispatchInvocation(current, depth);
    if (!invocation) {
      break;
    }
    yield invocation;
    if (!invocation.command) {
      break;
    }
    current = invocation.command;
  }
}

function unwrapScriptInvocation(
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): WrapperScanResult {
  if (platform !== "darwin" && platform !== "freebsd") {
    return null;
  }
  return unwrapDashOptionInvocation(argv, {
    caseSensitive: true,
    optionsWithValue: BSD_SCRIPT_OPTIONS_WITH_VALUE,
    flagOptions: BSD_SCRIPT_FLAG_OPTIONS,
    adjustCommandIndex: (commandIndex, currentArgv) => {
      let sawTranscript = false;
      for (let idx = commandIndex; idx < currentArgv.length; idx += 1) {
        const token = currentArgv[idx]?.trim() ?? "";
        if (!token) {
          continue;
        }
        if (!sawTranscript) {
          sawTranscript = true;
          continue;
        }
        return idx;
      }
      return null;
    },
  });
}

function unwrapTimeoutInvocation(argv: string[], inspectAttached = false): WrapperScanResult {
  return unwrapDashOptionInvocation(argv, {
    onFlag: (flag, token) => {
      if (
        TIMEOUT_FLAG_OPTIONS.has(flag) ||
        (inspectAttached && (flag === "--version" || flag === "--help"))
      ) {
        return "continue";
      }
      if (TIMEOUT_OPTIONS_WITH_VALUE.has(flag)) {
        return token.includes("=") ? "continue" : "consume-next";
      }
      const short = inspectAttached && /^-v*[ks](.*)$/u.exec(token);
      return short ? (short[1] ? "continue" : "consume-next") : "invalid";
    },
    adjustCommandIndex: (commandIndex, currentArgv) => {
      const wrappedCommandIndex = commandIndex + 1;
      return wrappedCommandIndex < currentArgv.length ? wrappedCommandIndex : null;
    },
  });
}

function unwrapArchInvocation(argv: string[]): WrapperScanResult {
  let expectsArchName = false;
  return scanWrapperInvocation(argv, {
    onToken: (token, lower) => {
      if (expectsArchName) {
        expectsArchName = false;
        return isKnownArchSelectorToken(`-${lower}`) ? "continue" : "invalid";
      }
      if (!token.startsWith("-") || token === "-") {
        return "stop";
      }
      if (lower === "-32" || lower === "-64") {
        return "continue";
      }
      if (lower === "-arch") {
        expectsArchName = true;
        return "continue";
      }
      if (lower === "-c" || lower === "-d" || lower === "-e" || lower === "-h") {
        return "invalid";
      }
      return isKnownArchSelectorToken(lower) ? "continue" : "invalid";
    },
  });
}

function supportsDarwinDispatchWrapper(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

function unwrapXcrunInvocation(
  argv: string[],
  platform?: NodeJS.Platform,
  inspection = false,
): WrapperScanResult {
  if (!supportsDarwinDispatchWrapper(platform)) {
    return null;
  }
  return unwrapDashOptionInvocation(argv, {
    allowDoubleDash: false,
    onFlag: (_flag, token, index) => {
      if (XCRUN_FLAG_OPTIONS.has(token)) {
        return "continue";
      }
      if (!inspection) {
        return "invalid";
      }
      const next = argv[index + 1];
      if (token === "--sdk" || token === "--toolchain") {
        return next && !next.startsWith("-") && index + 2 < argv.length
          ? "consume-next"
          : "invalid";
      }
      if (token === "--find" || token === "-f") {
        return next && !next.startsWith("-") && index + 2 === argv.length
          ? "consume-next"
          : "invalid";
      }
      return index === argv.length - 1 &&
        /^(?:-h|--help|--version|--show-toolchain-path|--show-sdk-(?:path|version|build-version|platform-path|platform-version))$/u.test(
          token,
        )
        ? "continue"
        : "invalid";
    },
  });
}

type DispatchWrapperSpec = {
  name: string;
  unwrap?: (argv: string[], platform?: NodeJS.Platform, inspection?: boolean) => WrapperScanResult;
  dashOptions?: Parameters<typeof unwrapDashOptionInvocation>[1];
  transparentUsage?: boolean | ((argv: string[], platform?: NodeJS.Platform) => boolean);
  changesExecutableLookup?: true;
};

const DISPATCH_WRAPPER_SPECS: readonly DispatchWrapperSpec[] = [
  {
    name: "arch",
    unwrap: (argv, platform) =>
      supportsDarwinDispatchWrapper(platform) ? unwrapArchInvocation(argv) : null,
    transparentUsage: (_argv, platform) => supportsDarwinDispatchWrapper(platform),
  },
  {
    name: "caffeinate",
    dashOptions: {
      flagOptions: CAFFEINATE_FLAG_OPTIONS,
      optionsWithValue: CAFFEINATE_OPTIONS_WITH_VALUE,
    },
    transparentUsage: true,
  },
  { name: "bwrap" },
  { name: "catchsegv" },
  { name: "chrt" },
  { name: "chroot" },
  { name: "cpulimit" },
  { name: "doas" },
  { name: "eatmydata" },
  {
    name: "env",
    unwrap: unwrapEnvInvocation,
    transparentUsage: (argv) => !envInvocationUsesModifiers(argv),
  },
  { name: "firejail" },
  { name: "flock", unwrap: unwrapFlockInvocation, transparentUsage: true },
  { name: "gosu" },
  { name: "ionice" },
  { name: "linux32" },
  { name: "linux64" },
  { name: "nice", unwrap: unwrapNiceInvocation, transparentUsage: true },
  { name: "nsenter" },
  { name: "nohup", unwrap: unwrapNohupInvocation, transparentUsage: true },
  { name: "numactl" },
  { name: "pkexec" },
  { name: "proot" },
  { name: "proxychains" },
  { name: "proxychains4" },
  { name: "runuser" },
  {
    name: "sandbox-exec",
    dashOptions: { optionsWithValue: SANDBOX_EXEC_OPTIONS_WITH_VALUE },
    transparentUsage: true,
  },
  { name: "script", unwrap: unwrapScriptInvocation, transparentUsage: false },
  { name: "setarch" },
  { name: "setsid" },
  { name: "setpriv" },
  {
    name: "stdbuf",
    dashOptions: { optionsWithValue: STDBUF_OPTIONS_WITH_VALUE },
    transparentUsage: true,
  },
  { name: "su" },
  { name: "sudo" },
  { name: "systemd-run" },
  { name: "taskset" },
  {
    name: "time",
    dashOptions: {
      flagOptions: TIME_FLAG_OPTIONS,
      optionsWithValue: TIME_OPTIONS_WITH_VALUE,
    },
    transparentUsage: (argv) => inspectTimeInvocation(argv).file === undefined,
  },
  { name: "timeout", unwrap: (argv) => unwrapTimeoutInvocation(argv), transparentUsage: true },
  { name: "torify" },
  { name: "torsocks" },
  { name: "unbuffer" },
  { name: "unshare" },
  { name: "watch" },
  {
    name: "xcrun",
    changesExecutableLookup: true,
    unwrap: unwrapXcrunInvocation,
    transparentUsage: (_argv, platform) => supportsDarwinDispatchWrapper(platform),
  },
  { name: "xvfb-run" },
];

const DISPATCH_WRAPPER_SPEC_BY_NAME = new Map(
  DISPATCH_WRAPPER_SPECS.map((spec) => [spec.name, spec] as const),
);

type DispatchWrapperUnwrapResult =
  | { kind: "not-wrapper" }
  | { kind: "blocked"; wrapper: string; ambiguousUtility?: true }
  | { kind: "unwrapped"; wrapper: string; argv: string[] };

type DispatchWrapperTrustPlan = {
  dispatchChainComplete: boolean;
  argv: string[];
  wrappers: string[];
  wrapperInvocations: DispatchWrapperInvocation[];
  policyBlocked: boolean;
  blockedWrapper?: string;
};

export type DispatchWrapperInvocation = { wrapper: string; sourceArgv: string[] };

export function isDispatchWrapperExecutable(token: string): boolean {
  return DISPATCH_WRAPPER_SPEC_BY_NAME.has(normalizeExecutableToken(token));
}

export function unwrapKnownDispatchWrapperInvocation(
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): DispatchWrapperUnwrapResult {
  return scanDispatchInvocation(argv, platform, false);
}

function scanDispatchInvocation(
  argv: string[],
  platform: NodeJS.Platform,
  inspection: boolean,
): DispatchWrapperUnwrapResult {
  const token0 = argv[0]?.trim();
  if (!token0) {
    return { kind: "not-wrapper" };
  }
  const wrapper = normalizeExecutableToken(token0);
  const spec = DISPATCH_WRAPPER_SPEC_BY_NAME.get(wrapper);
  if (!spec) {
    return { kind: "not-wrapper" };
  }
  const unwrapped = spec.dashOptions
    ? unwrapDashOptionInvocation(
        argv,
        inspection && wrapper === "stdbuf"
          ? { ...spec.dashOptions, attachedValues: true, caseSensitive: true }
          : spec.dashOptions,
      )
    : spec.unwrap?.(argv, platform, inspection);
  if (typeof unwrapped === "string") {
    return unwrapped === "ambiguous" || inspection
      ? { kind: "blocked", wrapper, ambiguousUtility: true }
      : { kind: "blocked", wrapper };
  }
  return unwrapped ? { kind: "unwrapped", wrapper, argv: unwrapped } : { kind: "blocked", wrapper };
}

export function unwrapDispatchWrappersForResolution(argv: string[]): string[] {
  const plan = resolveDispatchWrapperTrustPlan(argv, MAX_DISPATCH_WRAPPER_DEPTH);
  return plan.argv;
}

function isSemanticDispatchWrapperUsage(
  wrapper: string,
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const spec = DISPATCH_WRAPPER_SPEC_BY_NAME.get(wrapper);
  if (!spec?.unwrap && !spec?.dashOptions) {
    return true;
  }
  const transparentUsage = spec.transparentUsage;
  if (typeof transparentUsage === "function") {
    return !transparentUsage(argv, platform);
  }
  return transparentUsage !== true;
}

export function resolveDispatchWrapperTrustPlan(
  argv: string[],
  maxDepth = MAX_DISPATCH_WRAPPER_DEPTH,
  platform: NodeJS.Platform = process.platform,
): DispatchWrapperTrustPlan {
  let current = argv;
  const wrappers: string[] = [];
  const wrapperInvocations: DispatchWrapperInvocation[] = [];
  const blocked = (blockedWrapper: string): DispatchWrapperTrustPlan => ({
    argv: current,
    wrappers,
    wrapperInvocations,
    policyBlocked: true,
    dispatchChainComplete: false,
    blockedWrapper,
  });
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const unwrap = unwrapKnownDispatchWrapperInvocation(current, platform);
    if (unwrap.kind === "blocked") {
      return blocked(unwrap.wrapper);
    }
    if (unwrap.kind !== "unwrapped" || unwrap.argv.length === 0) {
      break;
    }
    wrappers.push(unwrap.wrapper);
    wrapperInvocations.push({ wrapper: unwrap.wrapper, sourceArgv: [...current] });
    if (isSemanticDispatchWrapperUsage(unwrap.wrapper, current, platform)) {
      return blocked(unwrap.wrapper);
    }
    current = unwrap.argv;
  }
  if (wrappers.length >= maxDepth) {
    const overflow = unwrapKnownDispatchWrapperInvocation(current, platform);
    if (overflow.kind === "blocked" || overflow.kind === "unwrapped") {
      return blocked(overflow.wrapper);
    }
  }
  return {
    argv: current,
    wrappers,
    wrapperInvocations,
    policyBlocked: false,
    dispatchChainComplete: wrappers.every(
      (wrapper) => !DISPATCH_WRAPPER_SPEC_BY_NAME.get(wrapper)?.changesExecutableLookup,
    ),
  };
}

export function hasDispatchEnvManipulation(argv: string[]): boolean {
  const unwrap = unwrapKnownDispatchWrapperInvocation(argv);
  return (
    unwrap.kind === "unwrapped" && unwrap.wrapper === "env" && envInvocationUsesModifiers(argv)
  );
}
