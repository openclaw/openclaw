import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { hasTopLevelShellControlOperator, splitShellArgs } from "../utils/shell-argv.js";
import { resolveProgramFile } from "./command-analysis/inline-eval.js";
import { detectInlineEvalArgv } from "./command-analysis/risks.js";
import { inspectEnvInvocation, isEnvAssignmentToken } from "./command-carriers.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { hasBlockingRisk } from "./exec-authorization-risks.js";
import { isPosixScriptShell, resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { isInterpreterLikeSafeBin } from "./exec-safe-bin-runtime-policy.js";
import {
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  normalizeExecutableToken,
  unwrapKnownDispatchWrapperInvocation,
  unwrapKnownShellMultiplexerInvocation,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  normalizePackageManagerExecToken,
  PNPM_CASE_SENSITIVE_OPTIONS_WITH_VALUE,
  PNPM_DLX_OPTIONS_WITH_VALUE,
  PNPM_FLAG_OPTIONS,
  PNPM_OPTIONS_WITH_VALUE,
  resolveKnownPackageManagerExecInvocation,
  unwrapKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";
import { resolvePowerShellInvocation } from "./shell-inline-command.js";
import {
  BUN_OPTIONS_WITH_VALUE,
  BUN_SUBCOMMANDS,
  DENO_RUN_OPTIONS_WITH_VALUE,
  NODE_OPTIONS_WITH_FILE_VALUE,
} from "./system-run-mutable-file-options.js";
import {
  isLikelyScriptLikePath,
  looksLikeExplicitPathToken,
  looksLikePathToken,
  pathLooksMutableForShellPayload,
  resolvesToExistingFile,
} from "./system-run-mutable-file-policy.js";
import {
  hasPerlUnsafeApprovalFlag,
  resolveRuntimeFile,
} from "./system-run-runtime-file-options.js";
import {
  hasPosixShellCodeLoadingOption,
  hasPosixShellStartupEnvironment,
  isAmbiguousShellScriptPath,
  isLookupPreservingAssignment,
  resolvePosixShellOperand,
  resolvePosixShellScriptOperand,
} from "./system-run-shell-file-operand.js";

const PACKAGE_MANAGER_EXECUTABLES = new Set(["corepack", "npm", "npx", "pnpm", "yarn"]);

const PYTHON_EXECUTABLE = /^python(?:\d+(?:\.\d+)*)?$/;
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const RUBY_VALUE_OPTIONS = new Set([
  "--encoding",
  "--external-encoding",
  "--internal-encoding",
  "--enable",
  "--disable",
]);
const NODE_V8_INLINE_LIMITS = new Set([
  "--initial-heap-size",
  "--initial-old-space-size",
  "--max-heap-size",
  "--max-old-space-size",
  "--max-semi-space-size",
  "--min-semi-space-size",
  "--stack-size",
]);
const NODE_RUNTIME_VALUE_OPTIONS = new Set([
  "-C",
  "--allow-fs-read",
  "--allow-fs-write",
  "--conditions",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--debug-port",
  "--diagnostic-dir",
  "--disable-proto",
  "--disable-warning",
  "--dns-result-order",
  "--experimental-default-type",
  "--experimental-test-isolation",
  "--experimental-test-tag-filter",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal",
  "--icu-data-dir",
  "--input-type",
  "--inspect-port",
  "--inspect-publish-uid",
  "--localstorage-file",
  "--max-http-header-size",
  "--max-old-space-size-percentage",
  "--network-family-autoselection-attempt-timeout",
  "--redirect-warnings",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--report-signal",
  "--secure-heap",
  "--secure-heap-min",
  "--stack-trace-limit",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--title",
  "--tls-cipher-list",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--trace-require-module",
  "--unhandled-rejections",
  "--use-largepages",
  "--v8-pool-size",
]);
const NODE_V8_TRACE_FLAGS = `
all-uses asm-parser asm-scanner asm-time backing-store baseline baseline-batch-compilation
block-coverage code-range-allocation compilation-dependencies compiler-dispatcher
concurrent-marking concurrent-recompilation context-disposal contexts
creation-allocation-sites
deopt deopt-verbose detached-contexts elements-transitions environment-liveness evacuation
evacuation-candidates experimental-regexp-engine file-names flush-code for-in-enumerate
fragmentation fragmentation-verbose
gc gc-freelists gc-freelists-verbose gc-heap-layout gc-heap-layout-ignore-minor-gc
gc-ignore-scavenger gc-nvp gc-object-stats gc-verbose generalization
heap-broker heap-broker-memory heap-broker-verbose idle-notification idle-notification-verbose
ignition-codegen incremental-marking isolates lazy liftoff
maglev-escape-analysis maglev-graph-building maglev-inlining maglev-inlining-verbose
maglev-kna-processor maglev-loop-speeling maglev-object-tracking maglev-phi-untagging
maglev-range-analysis maglev-regalloc maglev-truncation
memory-balancer memory-reducer migration minor-ms-parallel-marking module-status
mutator-utilization normalization number-string-cache
opt opt-stats opt-status opt-verbose osr page-promotions parallel-scavenge pending-allocations
pretenuring pretenuring-statistics protector-invalidation prototype-users rail
read-only-promotion read-only-promotion-verbose
regexp-assembler regexp-bytecode-analysis regexp-bytecodes regexp-compiler regexp-graph
regexp-graph-building regexp-parser regexp-peephole-optimization regexp-tier-up
representation resize-large-object serializer side-effect-free-debug-evaluate
store-elimination stress-marking stress-scavenge temporal track-allocation-sites
turbo turbo-alloc turbo-bailouts turbo-ceq turbo-escape turbo-graph turbo-inlining turbo-jt
turbo-load-elimination turbo-loop turbo-reduction turbo-scheduled turbo-scheduler
turbo-stack-accesses turbo-trimming turbo-types unmapper verify-csa
wasm wasm-code-gc wasm-compilation-hints wasm-compilation-times wasm-compiler wasm-decoder
wasm-generate-compilation-hints wasm-globals wasm-inlining wasm-instances
wasm-lazy-compilation wasm-loop-peeling wasm-memory wasm-native-heap wasm-offheap-memory
wasm-serialization wasm-simd-shuffle wasm-stack-switching wasm-streaming wasm-typer
zone-stats zone-type-stats
`
  .trim()
  .split(/\s+/u);
const NODE_V8_PRINT_FLAGS = `
all-code all-exceptions ast break-location builtin-code builtin-size bytecode code code-verbose
deopt-stress feature-flags-json flag-values gc-clearing-dependency-graph global-handles handles
maglev-code maglev-deopt-verbose maglev-graph maglev-graphs opt-code opt-source
regexp-bytecode regexp-code regexp-graph scopes turbolev-frontend turbolev-inline-functions
wasm-code wasm-offheap-memory-size wasm-stub-code
`
  .trim()
  .split(/\s+/u);
const NODE_BARE_FLAGS = new Set([
  "-c",
  "--prof",
  "--no-prof",
  ...[
    "abort-on-uncaught-exception",
    "disallow-code-generation-from-strings",
    "enable-etw-by-custom-filter-only",
    "enable-etw-stack-walking",
    "etw-trace-debug",
    "expose-gc",
    "harmony",
    "harmony-shadow-realm",
    "heap-snapshot-on-oom",
    "interpreted-frames-native-stack",
    "jitless",
    "lazy",
    "log",
    "log-all",
    "log-code",
    "log-code-disassemble",
    "log-colour",
    "log-deopt",
    "log-feedback-vector",
    "log-function-events",
    "log-ic",
    "log-internal-timer-events",
    "log-maps",
    "log-maps-details",
    "log-or-trace-osr",
    "log-source-code",
    "log-source-position",
    "log-timer-events",
    "logfile-per-isolate",
    "opt",
    "perf-basic-prof",
    "perf-basic-prof-only-functions",
    "perf-prof",
    "perf-prof-unwinding-info",
    "predictable",
    ...NODE_V8_PRINT_FLAGS.map((name) => `print-${name}`),
    ...NODE_V8_TRACE_FLAGS.map((name) => `trace-${name}`),
    "turbo-inlining",
    "use-strict",
    "wasm-lazy-compilation",
  ].flatMap((name) => ["--" + name, "--no-" + name, "--no" + name]),
]);
const NODE_RUNTIME_FLAGS = new Set([
  "--experimental-abortcontroller",
  "--experimental-dtls",
  "--experimental-fetch",
  "--experimental-global-customevent",
  "--experimental-global-webcrypto",
  "--experimental-json-modules",
  "--experimental-modules",
  "--experimental-report",
  "--experimental-test-snapshots",
  "--experimental-top-level-await",
  "--experimental-wasi-unstable-preview1",
  "--experimental-wasm-modules",
  "--experimental-worker",
  "--logfile",
  "--napi-modules",
  "--node-memory-debug",
  "--print-builtin-code-filter",
  "--print-bytecode-filter",
  "--print-opt-code-filter",
  "--trace-events-enabled",
  "--trace-ignition-dispatches-output-file",
  "--trace-turbo-cfg-file",
  "--trace-turbo-file-prefix",
  "--trace-turbo-filter",
  "--trace-turbo-path",
  ...[
    "addons",
    "allow-addons",
    "allow-child-process",
    "allow-ffi",
    "allow-fs-vfs",
    "allow-inspector",
    "allow-net",
    "allow-openssl-store",
    "allow-wasi",
    "allow-worker",
    "async-context-frame",
    "check",
    "cpu-prof",
    "debug-arraybuffer-allocations",
    "deprecation",
    "disable-sigusr1",
    "disable-wasm-trap-handler",
    "enable-fips",
    "enable-fips-indicator-events",
    "enable-network-family-autoselection",
    "enable-source-maps",
    "experimental-addon-modules",
    "experimental-detect-module",
    "experimental-eventsource",
    "experimental-ffi",
    "experimental-global-navigator",
    "experimental-import-meta-resolve",
    "experimental-import-text",
    "experimental-inspector-network-resource",
    "experimental-network-inspection",
    "experimental-print-required-tla",
    "experimental-quic",
    "experimental-repl-await",
    "experimental-require-module",
    "experimental-shadow-realm",
    "experimental-sqlite",
    "experimental-storage-inspection",
    "experimental-stream-iter",
    "experimental-strip-types",
    "experimental-test-coverage",
    "experimental-test-module-mocks",
    "experimental-transform-types",
    "experimental-vm-modules",
    "experimental-web-worker",
    "experimental-websocket",
    "experimental-webstorage",
    "experimental-worker-inspection",
    "extra-info-on-fatal-exception",
    "force-async-hooks-checks",
    "force-context-aware",
    "force-fips",
    "force-node-api-uncaught-exceptions-policy",
    "frozen-intrinsics",
    "global-search-paths",
    "heap-prof",
    "insecure-http-parser",
    "inspect",
    "inspect-brk",
    "inspect-brk-node",
    "inspect-wait",
    "network-family-autoselection",
    "node-snapshot",
    "openssl-legacy-provider",
    "pending-deprecation",
    "permission",
    "permission-audit",
    "preserve-symlinks",
    "preserve-symlinks-main",
    "report-compact",
    "report-exclude-env",
    "report-exclude-network",
    "report-on-fatalerror",
    "report-on-signal",
    "report-uncaught-exception",
    "require-module",
    "strip-types",
    "test-coverage-include-all",
    "test-force-exit",
    "test-only",
    "test-randomize",
    "test-update-snapshots",
    "throw-deprecation",
    "tls-max-v1.2",
    "tls-max-v1.3",
    "tls-min-v1.0",
    "tls-min-v1.1",
    "tls-min-v1.2",
    "tls-min-v1.3",
    "trace-deprecation",
    "trace-env",
    "trace-env-js-stack",
    "trace-env-native-stack",
    "trace-exit",
    "trace-promises",
    "trace-sigint",
    "trace-sync-io",
    "trace-tls",
    "trace-uncaught",
    "trace-warnings",
    "track-heap-objects",
    "use-bundled-ca",
    "use-env-proxy",
    "use-openssl-ca",
    "use-system-ca",
    "verify-base-objects",
    "warnings",
    "webstorage",
    "worker-snapshot",
    "zero-fill-buffers",
  ].flatMap((name) => ["--" + name, "--no-" + name]),
]);
const INTERPRETER_INFO_FLAGS = new Set(["--help", "--version", "-h", "-v"]);

const MUTABLE_ARGV1_INTERPRETER_PATTERNS = [
  /^(?:node|nodejs)$/,
  /^perl$/,
  /^php$/,
  PYTHON_EXECUTABLE,
] as const;

const GENERIC_MUTABLE_SCRIPT_RUNNERS = new Set([
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);

const OPAQUE_MUTABLE_SCRIPT_RUNNERS = new Set(["busybox", "toybox"]);
export const APPROVAL_UNBOUND_LAUNCHER_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher or its environment. Retry the executable directly by absolute path with an explicit working directory. No approval request was created.";

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

export function unwrapArgvForMutableOperand(argv: string[]): {
  argv: string[];
  baseIndex: number;
  opaqueMultiplexerSeen: boolean;
  uncertainCwd: boolean;
  unboundLauncher: boolean;
  powerShell: ReturnType<typeof resolvePowerShellInvocation>;
  launchers: string[];
} {
  let current = argv;
  let baseIndex = 0;
  let opaqueMultiplexerSeen = false;
  let uncertainCwd = false;
  let unboundLauncher = false;
  let unboundPosix = false;
  let unboundPowerShell = false;
  let changedLookup = false;
  let ambiguousUtility = false;
  const launchers: string[] = [];
  for (let depth = 0; ; depth++) {
    let next: string[] | null;
    if (normalizeExecutableToken(current[0] ?? "") === "env") {
      const invocation = inspectEnvInvocation(current);
      uncertainCwd ||= invocation.uncertainCwd;
      const { prelude } = invocation;
      if (!prelude) {
        break;
      }
      next = prelude.splitArgv ?? current.slice(prelude.commandIndex);
      if (prelude.usesModifiers) {
        unboundLauncher ||= prelude.splitArgv !== undefined;
        const modifiers = current.slice(current[1] === "--" ? 2 : 1, prelude.commandIndex);
        unboundPosix ||=
          !modifiers.every(isLookupPreservingAssignment) ||
          (!isPosixScriptShell(next[0] ?? "") && !resolveExecWrapperTrustPlan(next).dispatchChain);
        changedLookup ||= Boolean(invocation.changesLookup);
      }
    } else {
      const dispatch = unwrapKnownDispatchWrapperInvocation(current);
      if (dispatch.kind === "blocked" && dispatch.ambiguousUtility) {
        ambiguousUtility = true;
        break;
      }
      const wrapper =
        dispatch.kind === "unwrapped" ? dispatch : unwrapKnownShellMultiplexerInvocation(current);
      if (wrapper.kind === "unwrapped") {
        opaqueMultiplexerSeen ||= OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(wrapper.wrapper);
        next = wrapper.argv;
      } else {
        next = unwrapKnownPackageManagerExecInvocation(current);
        unboundPowerShell ||= next !== null;
      }
    }
    if (!next) {
      break;
    }
    launchers.push(current[0] ?? "");
    unboundLauncher ||= depth >= MAX_DISPATCH_WRAPPER_DEPTH || next[0] !== next[0]?.trim();
    unboundPowerShell ||= changedLookup && !path.isAbsolute(next[0] ?? "");
    baseIndex += current.length - next.length;
    current = next;
  }
  const powerShell = resolvePowerShellInvocation(current);
  return {
    argv: current,
    baseIndex,
    opaqueMultiplexerSeen,
    uncertainCwd,
    unboundLauncher:
      ambiguousUtility ||
      ((unboundLauncher || unboundPosix) && isPosixScriptShell(current[0] ?? "")) ||
      ((unboundLauncher || unboundPowerShell) && powerShell?.kind === "file"),
    powerShell,
    launchers,
  };
}

function isCommandLookup(argv: string[]): boolean {
  if (argv[0] !== "command") {
    return false;
  }
  let lookup = false;
  for (const option of argv.slice(1)) {
    if (option === "--" || !option.startsWith("-")) {
      break;
    }
    if (!/^-[pvV]+$/u.test(option)) {
      return false;
    }
    lookup ||= /[vV]/u.test(option);
  }
  return lookup;
}

export function resolveMutableShellStep(command: string[], context?: "posix-shell") {
  const { policyArgv, blockedWrapper } = resolveExecWrapperTrustPlan(command, undefined, context);
  let blockedCommand: "lookup" | "unbound" | undefined;
  if (blockedWrapper === "command") {
    blockedCommand = isCommandLookup(command) ? "lookup" : "unbound";
  }
  const target = unwrapArgvForMutableOperand(policyArgv);
  const executable = normalizeExecutableToken(target.argv[0] ?? "");
  return { ...target, executable, policyArgv, blockedCommand };
}

async function resolveOptionFilteredFileOperandIndex(params: {
  argv: string[];
  startIndex: number;
  cwd: string | undefined;
  optionsWithValue?: ReadonlySet<string>;
}): Promise<number | null> {
  const index = resolveOptionFilteredPositionalIndex(params);
  return index !== null &&
    (await resolvesToExistingFile(readTrimmedArgToken(params.argv, index), params.cwd))
    ? index
    : null;
}

function resolveOptionFilteredPositionalIndex(params: {
  argv: string[];
  startIndex: number;
  optionsWithValue?: ReadonlySet<string>;
  optionKind?: (token: string) => "flag" | "value" | null;
}): number | null {
  let afterDoubleDash = false;
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (afterDoubleDash || !token || token !== token.trim()) {
      return i;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return null;
    }
    if (token.startsWith("-")) {
      const kind =
        !token.includes("=") && params.optionsWithValue?.has(token)
          ? "value"
          : params.optionKind?.(token);
      if (kind === null) {
        return null;
      }
      if (kind === "value") {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return null;
}

function isRubyExecutable(executable: string): boolean {
  return executable.startsWith("ruby") && isInterpreterLikeSafeBin(executable);
}

function rubyOptionKind(token: string): "flag" | "value" | null {
  if (/^-[^-]/u.test(token)) {
    const unrecognized = token
      .slice(1)
      .replace(/[acdlnpsUvw]|0[0-7]{0,3}|W(?:[0-7]|:[\w-]+$)?|K[EeSsUuNnAa]|E.+$|[Fi].*$/gu, "");
    return unrecognized === "E" ? "value" : unrecognized === "" ? "flag" : null;
  }
  return /^--(?:debug|verbose|[ry]?jit|(?:external-|internal-)?encoding=.+|(?:enable|disable)[=-].+)$/u.test(
    token,
  ) ||
    /^--[ry]jit-(?:disable|stats|trace-exits|(?:call-threshold|exec-mem-size)=\d+)$/u.test(token) ||
    token === "--rjit-trace" ||
    /^--yjit-(?:code-gc|stats=quiet|log(?:=.+)?|perf(?:=(?:fp|iseq|codegen|map))?)$/u.test(token) ||
    /^--yjit-(?:cold-threshold|mem-size|trace-exits-sample-rate)=\d+$/u.test(token)
    ? "flag"
    : null;
}

function readNodeOptions(argv: string[], inspectStart?: number) {
  let index = inspectStart ?? 1;
  let check = false;
  let test = false;
  let defaultModule = false;
  let next = argv[index] ?? "";
  while (next.startsWith("-")) {
    const option = parseInlineOptionToken(next);
    const name = option.name.replaceAll("_", "-");
    if ((name === "--test" || name === "--no-test") && inspectStart === undefined) {
      test = name === "--test";
      index++;
    } else if (NODE_RUNTIME_VALUE_OPTIONS.has(name)) {
      const value = option.hasInlineValue ? option.inlineValue : argv[index + 1];
      if (
        !value ||
        (!option.hasInlineValue && value.startsWith("-")) ||
        (name === "--input-type" && !/^(?:module|commonjs)(?:-typescript)?$/u.test(value)) ||
        (name === "--test-reporter" && !/^(?:dot|junit|lcov|spec|tap)$/u.test(value)) ||
        (name === "--stack-trace-limit" && !/^\d+$/u.test(value))
      ) {
        break;
      }
      if (name === "--experimental-default-type") {
        if (value !== "module" && value !== "commonjs") {
          break;
        }
        defaultModule = value === "module";
      }
      index += option.hasInlineValue ? 1 : 2;
    } else if (
      NODE_RUNTIME_FLAGS.has(name) ||
      (option.hasInlineValue &&
        (name === "--print-wasm-code-function-index" ||
          name === "--trace-allocation-stack-interval" ||
          name === "--trace-duplicate-threshold-kb") &&
        /^(?:[+-]?\d+)?$/u.test(option.inlineValue)) ||
      (option.hasInlineValue
        ? NODE_V8_INLINE_LIMITS.has(name) && /^\d+$/u.test(option.inlineValue)
        : NODE_BARE_FLAGS.has(name))
    ) {
      if (name === "-c" || name === "--check" || name === "--no-check") {
        check = name !== "--no-check";
      }
      index++;
    } else {
      break;
    }
    next = argv[index] ?? "";
  }
  return { index, check, test, defaultModule };
}

function pythonScriptOperand(argv: string[]): number | null {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") {
      return i + 1 < argv.length && argv[i + 1] !== "-" ? i + 1 : null;
    }
    if (!token.startsWith("-")) {
      return i;
    }
    if (token === "-" || /^-[^-cmWX]*[cm]/u.test(token)) {
      return null;
    }
    if (PYTHON_VALUE_OPTIONS.has(token) || /^-[^-cmWX]+[WX]$/u.test(token)) {
      i++;
    }
  }
  return null;
}

async function resolveGenericInterpreterScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
  optionsWithValue?: ReadonlySet<string>;
  optionsWithFileValue?: ReadonlySet<string>;
}): Promise<number | null> {
  let afterDoubleDash = false;
  const hits: number[] = [];
  for (let i = 1; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (!hits.length && (!token || token !== token.trim())) {
      if (
        !afterDoubleDash &&
        detectInlineEvalArgv(params.argv.slice(0, i)) &&
        !(await resolvesToExistingFile(token, params.cwd))
      ) {
        continue;
      }
      return i;
    }
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token === "-") {
      return null;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      if (params.optionsWithValue?.has(token)) {
        i += 1;
        continue;
      }
      const option = parseInlineOptionToken(token);
      const flag = option.name;
      const inlineValue = option.hasInlineValue ? option.inlineValue : undefined;
      if (params.optionsWithFileValue?.has(normalizeLowercaseStringOrEmpty(flag))) {
        if (inlineValue && (await resolvesToExistingFile(inlineValue, params.cwd))) {
          return null;
        }
        const nextToken = readTrimmedArgToken(params.argv, i + 1);
        if (!inlineValue && nextToken && (await resolvesToExistingFile(nextToken, params.cwd))) {
          return null;
        }
      }
      continue;
    }
    if (await resolvesToExistingFile(token, params.cwd)) {
      hits.push(i);
    }
  }
  return hits.length === 1 ? expectDefined(hits[0], "hits entry at 0") : null;
}

async function resolveBunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  const directIndex = resolveOptionFilteredPositionalIndex({
    argv: params.argv,
    startIndex: 1,
    optionsWithValue: BUN_OPTIONS_WITH_VALUE,
  });
  if (directIndex === null) {
    return null;
  }
  const directToken = readTrimmedArgToken(params.argv, directIndex);
  if (directToken === "run") {
    return await resolveOptionFilteredFileOperandIndex({
      argv: params.argv,
      startIndex: directIndex + 1,
      cwd: params.cwd,
      optionsWithValue: BUN_OPTIONS_WITH_VALUE,
    });
  }
  if (BUN_SUBCOMMANDS.has(directToken)) {
    return null;
  }
  if (!looksLikePathToken(directToken)) {
    return null;
  }
  return directIndex;
}

async function resolveDenoRunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): Promise<number | null> {
  if (readTrimmedArgToken(params.argv, 1) !== "run") {
    return null;
  }
  return await resolveOptionFilteredFileOperandIndex({
    argv: params.argv,
    startIndex: 2,
    cwd: params.cwd,
    optionsWithValue: DENO_RUN_OPTIONS_WITH_VALUE,
  });
}

function hasRubyUnsafeApprovalFlag(argv: string[]): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = readTrimmedArgToken(argv, i);
    if (!token) {
      continue;
    }
    if (token === "--") {
      return false;
    }
    if (
      token === "-S" ||
      token === "--chdir" ||
      token.startsWith("-C") ||
      token.startsWith("-I") ||
      token.startsWith("-r") ||
      token.startsWith("--chdir=") ||
      token.startsWith("--require=") ||
      ["-r", "--require"].includes(normalizeLowercaseStringOrEmpty(token))
    ) {
      return true;
    }
  }
  return false;
}

function hasNodeFileLoadingOption(argv: string[]): boolean {
  return argv.slice(1).some((token) => {
    const normalized = token.trim().toLowerCase();
    if (normalized.startsWith("-r")) {
      return true;
    }
    return [...NODE_OPTIONS_WITH_FILE_VALUE].some(
      (flag) => normalized === flag || normalized.startsWith(`${flag}=`),
    );
  });
}

function isInformationalInvocation(argv: string[]): boolean {
  return argv.length === 2 && INTERPRETER_INFO_FLAGS.has(argv[1]?.trim().toLowerCase() ?? "");
}

export function isSystemRunCommandTextBoundInterpreterInvocation(argv: string[]): boolean {
  const unwrapped = unwrapArgvForMutableOperand(argv);
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (POSIX_SHELL_WRAPPERS.has(executable)) {
    return false;
  }
  if (
    (executable === "node" || executable === "nodejs") &&
    hasNodeFileLoadingOption(unwrapped.argv)
  ) {
    return false;
  }
  if (
    (isRubyExecutable(executable) && hasRubyUnsafeApprovalFlag(unwrapped.argv)) ||
    (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv))
  ) {
    return false;
  }
  if (detectInlineEvalArgv(unwrapped.argv)) {
    return true;
  }
  return isInformationalInvocation(unwrapped.argv);
}

function isMutableScriptRunner(executable: string): boolean {
  return (
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    isInterpreterLikeSafeBin(executable)
  );
}

async function resolveDirectScriptExecutableIndex(
  unwrapped: { argv: string[]; baseIndex: number },
  cwd: string | undefined,
  literal: boolean,
): Promise<number | null> {
  const executable = literal ? (unwrapped.argv[0] ?? "") : readTrimmedArgToken(unwrapped.argv, 0);
  if (
    PACKAGE_MANAGER_EXECUTABLES.has(normalizeExecutableToken(executable)) ||
    !looksLikeExplicitPathToken(executable) ||
    !(await resolvesToExistingFile(executable, cwd))
  ) {
    return null;
  }
  const resolvedPath = path.resolve(cwd ?? process.cwd(), executable);
  return (await pathLooksMutableForShellPayload(resolvedPath)) ? unwrapped.baseIndex : null;
}

async function resolveMutableFileOperandIndex(
  argv: string[],
  cwd: string | undefined,
  unwrapped = unwrapArgvForMutableOperand(argv),
  literal = false,
): Promise<number | null> {
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (!executable) {
    return null;
  }
  if (unwrapped.opaqueMultiplexerSeen || OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable)) {
    return null;
  }
  if (POSIX_SHELL_WRAPPERS.has(executable)) {
    if (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable)) {
      return null;
    }
    const operand = resolvePosixShellScriptOperand(unwrapped.argv, executable);
    return operand === null ? null : unwrapped.baseIndex + operand.index;
  }
  if (MUTABLE_ARGV1_INTERPRETER_PATTERNS.some((pattern) => pattern.test(executable))) {
    const operand = unwrapped.argv[1];
    if (operand !== undefined && !operand.startsWith("-")) {
      return unwrapped.baseIndex + 1;
    }
  }
  if (executable === "bun") {
    const bunIndex = await resolveBunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (bunIndex !== null) {
      return unwrapped.baseIndex + bunIndex;
    }
  }
  if (executable === "deno") {
    const denoIndex = await resolveDenoRunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (denoIndex !== null) {
      return unwrapped.baseIndex + denoIndex;
    }
  }
  if (isRubyExecutable(executable)) {
    const index = resolveOptionFilteredPositionalIndex({
      argv: unwrapped.argv,
      startIndex: 1,
      optionsWithValue: RUBY_VALUE_OPTIONS,
      optionKind: rubyOptionKind,
    });
    if (index !== null) {
      return unwrapped.baseIndex + index;
    }
    if (hasRubyUnsafeApprovalFlag(unwrapped.argv)) {
      return null;
    }
  }
  if (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (!isMutableScriptRunner(executable)) {
    return await resolveDirectScriptExecutableIndex(unwrapped, cwd, literal);
  }
  const genericIndex = await resolveGenericInterpreterScriptOperandIndex({
    argv: unwrapped.argv,
    cwd,
    optionsWithValue: PYTHON_EXECUTABLE.test(executable) ? PYTHON_VALUE_OPTIONS : undefined,
    optionsWithFileValue:
      executable === "node" || executable === "nodejs" ? NODE_OPTIONS_WITH_FILE_VALUE : undefined,
  });
  return genericIndex === null ? null : unwrapped.baseIndex + genericIndex;
}

async function hasUnboundShellScript(command: string, cwd: string | undefined): Promise<boolean> {
  const parsed = await explainShellCommand(command).catch(() => null);
  if (!parsed?.ok || parsed.risks.some((risk) => risk.kind === "dynamic-executable")) {
    return true;
  }
  const parsedWrappers = new Set(
    parsed.nestedCommands
      .filter((step) => step.context === "wrapper-payload")
      .map((step) => step.parentCommandId),
  );
  const blocked = hasBlockingRisk(parsed);
  for (const step of [...parsed.topLevelCommands, ...parsed.nestedCommands]) {
    const target = resolveMutableShellStep(step.argv);
    if (target.blockedCommand === "unbound" || target.unboundLauncher) {
      return true;
    }
    if (!isPosixScriptShell(target.executable)) {
      if (await shellStepNeedsStableBinding(target.policyArgv, cwd, target)) {
        return true;
      }
      continue;
    }
    const operand = resolvePosixShellOperand(target.argv, target.executable);
    if (operand && (!operand.inline || blocked || !parsedWrappers.has(step.id))) {
      return true;
    }
  }
  return false;
}

async function shellPayloadNeedsStableBinding(
  shellCommand: string,
  cwd: string | undefined,
  shellExecutable: string,
): Promise<boolean> {
  const needsLiteralCheck =
    /[;&|<>]/u.test(shellCommand) ||
    (/[\r\n]/u.test(shellCommand) && hasTopLevelShellControlOperator(shellCommand));
  if (needsLiteralCheck && shellExecutable !== "sh") {
    return true;
  }
  if (isPosixScriptShell(shellExecutable) && (await hasUnboundShellScript(shellCommand, cwd))) {
    return true;
  }
  const globIndexes: number[] = [];
  let argv = splitShellArgs(shellCommand, {
    rejectShellSyntax: needsLiteralCheck,
    onUnquotedGlob: (index) => globIndexes.push(index),
  });
  if (!argv) {
    return needsLiteralCheck;
  }
  if (argv.length === 0) {
    return false;
  }
  if (needsLiteralCheck) {
    const plan = resolveExecWrapperTrustPlan(argv);
    const executableIndex = argv.length - plan.argv.length;
    const firstToken = readTrimmedArgToken(plan.argv, 0);
    if (
      plan.policyBlocked ||
      plan.shellWrapperExecutable ||
      PACKAGE_MANAGER_EXECUTABLES.has(normalizePackageManagerExecToken(firstToken)) ||
      resolveKnownPackageManagerExecInvocation(plan.argv).kind !== "not-package-manager" ||
      globIndexes.some((index) => index <= executableIndex) ||
      isEnvAssignmentToken(firstToken) ||
      (firstToken === "printf" &&
        (plan.argv[1]?.startsWith("-v") || globIndexes.includes(executableIndex + 1))) ||
      (["test", "["].includes(firstToken) &&
        (plan.argv.includes("-v") || globIndexes.length > 0)) ||
      [
        "eval",
        "trap",
        "enable",
        "let",
        "declare",
        "typeset",
        "export",
        "readonly",
        "local",
        "!",
        "coproc",
      ].includes(firstToken)
    ) {
      return true;
    }
    argv = plan.argv;
  }
  return await shellStepNeedsStableBinding(argv, cwd);
}

async function shellStepNeedsStableBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped = unwrapArgvForMutableOperand(argv),
): Promise<boolean> {
  const firstToken = readTrimmedArgToken(argv, 0);
  const raw = unwrapped.argv[0] ?? "";
  if (
    firstToken === "." ||
    firstToken === "source" ||
    (looksLikeExplicitPathToken(raw) && (await isAmbiguousShellScriptPath(raw, cwd))) ||
    (await requiresStableInterpreterBinding(argv, cwd, unwrapped)) ||
    (await resolveMutableFileOperandIndex(argv, cwd, unwrapped)) !== null
  ) {
    return true;
  }
  if (!(await resolvesToExistingFile(firstToken, cwd))) {
    return false;
  }
  if (!path.isAbsolute(firstToken)) {
    return true;
  }
  const resolvedPath = path.resolve(cwd ?? process.cwd(), firstToken);
  if (await pathLooksMutableForShellPayload(resolvedPath)) {
    return true;
  }
  return await isLikelyScriptLikePath(resolvedPath);
}

async function requiresStableInterpreterBinding(
  argv: string[],
  cwd: string | undefined,
  unwrapped: ReturnType<typeof unwrapArgvForMutableOperand>,
): Promise<boolean> {
  if (
    unwrapped.opaqueMultiplexerSeen ||
    (await pnpmDlxInvocationNeedsFailClosedBinding(argv, cwd))
  ) {
    return true;
  }
  const directExecutable = readTrimmedArgToken(unwrapped.argv, 0);
  if (
    looksLikeExplicitPathToken(directExecutable) &&
    !(await resolvesToExistingFile(directExecutable, cwd))
  ) {
    return true;
  }
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  return (
    Boolean(executable) &&
    !POSIX_SHELL_WRAPPERS.has(executable) &&
    isMutableScriptRunner(executable)
  );
}

async function pnpmDlxInvocationNeedsFailClosedBinding(
  argv: string[],
  cwd: string | undefined,
): Promise<boolean> {
  if (normalizePackageManagerExecToken(argv[0] ?? "") !== "pnpm") {
    return false;
  }

  let idx = 1;
  let afterDlx = false;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      if (afterDlx) {
        return (await resolveMutableFileOperandIndex(argv.slice(idx + 1), cwd)) !== null;
      }
      idx += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (afterDlx) {
        return (await resolveMutableFileOperandIndex(argv.slice(idx), cwd)) !== null;
      }
      if (token !== "dlx") {
        return false;
      }
      afterDlx = true;
      idx += 1;
      continue;
    }
    const parsedOption = parseInlineOptionToken(token);
    const flag = normalizeLowercaseStringOrEmpty(parsedOption.name);
    if (afterDlx && (flag === "-c" || flag === "--shell-mode")) {
      return false;
    }
    if (
      PNPM_OPTIONS_WITH_VALUE.has(flag) ||
      PNPM_DLX_OPTIONS_WITH_VALUE.has(flag) ||
      PNPM_CASE_SENSITIVE_OPTIONS_WITH_VALUE.has(parsedOption.name)
    ) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return true;
  }

  return afterDlx;
}

export type SystemRunBindingFailure = {
  ok: false;
  message: string;
  reason?: "unsupported-command-shape";
};

export const UNBOUND_INTERPRETER = {
  ok: false,
  reason: "unsupported-command-shape",
  message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
} as const;

export const PROGRAM_SEARCH_DENIED = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: approval cannot verify AWKPATH. Use an explicit path such as -f ./rules.awk.",
} as const;

export async function resolveSystemRunMutableFileOperandTarget(params: {
  argv: string[];
  sourceArgv?: string[];
  literalPath?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  parsedPayload?: boolean;
  expansions?: ReadonlySet<number>;
}): Promise<
  | {
      ok: true;
      argvIndex: number | null;
      programFile?: string;
      additionalFileIndices?: number[];
      interpreter?: "python" | "node";
      powerShellFile?: string;
      powerShellReceiver?: string;
      consoleFile?: { argvIndex: number; token: string };
    }
  | SystemRunBindingFailure
> {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  if (unwrapped.uncertainCwd) {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: approval cannot safely bind dispatch cwd options. Retry the executable directly by absolute path with an explicit working directory.",
    };
  }
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (hasPosixShellCodeLoadingOption(unwrapped.argv, executable)) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup files",
    };
  }
  if (
    hasPosixShellStartupEnvironment({
      argv: params.argv,
      executable,
      env: process.env,
      parsedPayload: params.parsedPayload,
    })
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup environment",
    };
  }
  const literal = Boolean(params.literalPath && !unwrapped.opaqueMultiplexerSeen);
  const runtimeFile = resolveRuntimeFile(unwrapped.argv, executable);
  if (runtimeFile === "unsafe") {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind runtime code-loading or cwd options",
    };
  }
  if (unwrapped.unboundLauncher) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const { powerShell } = unwrapped;
  if (
    powerShell?.kind === "ambiguous" &&
    !(executable === "pwsh" && isInformationalInvocation(unwrapped.argv))
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind PowerShell startup",
    };
  }
  if (powerShell?.kind === "file") {
    const { startupFile } = powerShell;
    if (typeof startupFile === "string" || (startupFile && unwrapped.opaqueMultiplexerSeen)) {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: approval cannot bind PowerShell startup files. If the script can run without them, omit the startup file option and retry with -NoProfile -File.",
      };
    }
    if (!unwrapped.opaqueMultiplexerSeen) {
      return {
        ok: true,
        argvIndex: unwrapped.baseIndex + powerShell.index,
        powerShellFile: powerShell.token,
        powerShellReceiver: unwrapped.argv[0],
        consoleFile: startupFile && {
          argvIndex: unwrapped.baseIndex + startupFile.index,
          token: startupFile.token,
        },
      };
    }
  }
  const mawk =
    executable === "mawk"
      ? await resolveCommandResolutionFromArgv(
          params.argv,
          params.cwd,
          params.env,
          process.platform,
          {
            useCache: false,
            literalArgv: true,
          },
        )
      : null;
  const program =
    runtimeFile ??
    resolveProgramFile(unwrapped.argv, executable, {
      resolvedExecutable:
        mawk && !mawk.policyBlocked
          ? path.basename(mawk.execution.resolvedRealPath ?? "")
          : undefined,
      expands: (index) => params.expansions?.has(unwrapped.baseIndex + index) ?? false,
      sourceArgv: params.sourceArgv ?? params.argv,
      env: params.env,
    });
  if (program === "diagnostic") {
    if (literal) {
      return { ok: true, argvIndex: null };
    }
  } else if (program !== null) {
    if (program === "search") {
      return PROGRAM_SEARCH_DENIED;
    }
    if (typeof program === "string" || unwrapped.opaqueMultiplexerSeen) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires a single verifiable program file",
      };
    }
    return {
      ok: true,
      argvIndex: unwrapped.baseIndex + program.index,
      programFile: program.file,
      additionalFileIndices:
        typeof runtimeFile === "object"
          ? runtimeFile?.additionalFileIndices?.map((index) => unwrapped.baseIndex + index)
          : undefined,
    };
  }
  if (literal) {
    if (PYTHON_EXECUTABLE.test(executable)) {
      const script = pythonScriptOperand(unwrapped.argv);
      return {
        ok: true,
        argvIndex: script === null ? null : unwrapped.baseIndex + script,
        interpreter: "python",
      };
    }
    if (executable.startsWith("node") && isInterpreterLikeSafeBin(executable)) {
      const { argv, baseIndex } = unwrapped;
      let options = readNodeOptions(argv);
      let index = options.index;
      if (options.test) {
        const afterSeparator = argv[index] === "--";
        if (afterSeparator) {
          index++;
        }
        if (index >= argv.length || params.expansions?.size) {
          return { ok: false, message: UNBOUND_INTERPRETER.message };
        }
        const additionalFileIndices: number[] = [];
        for (let i = index; i < argv.length; i++) {
          const file = argv[i];
          if (
            !file ||
            file === "-" ||
            (file.startsWith("-") && (!afterSeparator || index !== argv.length - 1)) ||
            (process.platform !== "win32" && file.includes("\\")) ||
            /[*?[\]{}]|[!+@]\(/u.test(file)
          ) {
            return { ok: false, message: UNBOUND_INTERPRETER.message };
          }
          if (i > index) {
            additionalFileIndices.push(baseIndex + i);
          }
        }
        return { ok: true, argvIndex: baseIndex + index, additionalFileIndices };
      }
      const next = argv[index] ?? "";
      const diagnostic = next.startsWith("--") ? next.replaceAll("_", "-") : next;
      if (
        (index === argv.length - 1 &&
          (INTERPRETER_INFO_FLAGS.has(next) ||
            ["--v8-options", "--completion-bash"].includes(diagnostic))) ||
        (diagnostic === "--prof-process" &&
          (index === argv.length - 2 ||
            (index === argv.length - 3 && argv[index + 1] === "--preprocess")) &&
          /^[^-]/u.test(argv.at(-1) ?? ""))
      ) {
        return { ok: true, argvIndex: null };
      }
      if (next === "--") {
        index++;
      }
      if (options.check && (index === argv.length || argv[index] === "-")) {
        return { ok: true, argvIndex: null };
      }
      if (argv[index] === "inspect") {
        index++;
        const target = argv[index] ?? "";
        if (/^[^:]+:\d+$/u.test(target)) {
          return UNBOUND_INTERPRETER;
        }
        options = readNodeOptions(argv, /^--port=\d+$/u.test(target) ? index + 1 : index);
        index = options.index;
        if (argv[index] === "--") {
          index++;
        }
        if (argv[index] === "inspect") {
          return UNBOUND_INTERPRETER;
        }
      }
      const script = argv[index];
      if (script && script !== "-" && (argv[index - 1] === "--" || !script.startsWith("-"))) {
        return {
          ok: true,
          argvIndex: baseIndex + index,
          interpreter: options.defaultModule ? undefined : "node",
        };
      }
      if (next !== "--" && detectInlineEvalArgv([executable, next])) {
        return UNBOUND_INTERPRETER;
      }
      return { ok: false, message: UNBOUND_INTERPRETER.message };
    }
  }
  const argvIndex = await resolveMutableFileOperandIndex(
    params.argv,
    params.cwd,
    unwrapped,
    literal,
  );
  if (argvIndex === null) {
    const unbound =
      params.shellCommand === null
        ? await requiresStableInterpreterBinding(params.argv, params.cwd, unwrapped)
        : unwrapped.opaqueMultiplexerSeen ||
          (await shellPayloadNeedsStableBinding(params.shellCommand, params.cwd, executable));
    if (unbound) {
      return {
        ok: false,
        reason: "unsupported-command-shape",
        message:
          "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command. Retry the executable directly by absolute path with an explicit working directory.",
      };
    }
    return { ok: true, argvIndex: null };
  }
  const rawOperand = literal ? params.argv[argvIndex] : readTrimmedArgToken(params.argv, argvIndex);
  if (
    !rawOperand ||
    (POSIX_SHELL_WRAPPERS.has(executable) &&
      (await isAmbiguousShellScriptPath(params.argv[argvIndex] ?? "", params.cwd, literal)))
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  return { ok: true, argvIndex };
}
