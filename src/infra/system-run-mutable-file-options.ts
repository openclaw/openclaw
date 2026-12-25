import { runtimeOptionKind } from "../daemon/runtime-binary.js";
import { parseInlineOptionToken } from "./inline-option-token.js";

export { isNodeRuntime as isNodeInterpreter } from "../daemon/runtime-binary.js";

export const BUN_SUBCOMMANDS = new Set([
  "add",
  "audit",
  "completions",
  "create",
  "exec",
  "help",
  "init",
  "install",
  "link",
  "outdated",
  "patch",
  "pm",
  "publish",
  "remove",
  "repl",
  "run",
  "test",
  "unlink",
  "update",
  "upgrade",
  "x",
]);

export const BUN_OPTIONS_WITH_VALUE = new Set([
  "--backend",
  "--bunfig",
  "--conditions",
  "--config",
  "--console-depth",
  "--cwd",
  "--define",
  "--elide-lines",
  "--env-file",
  "--extension-order",
  "--filter",
  "--hot",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--install",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--loader",
  "--origin",
  "--port",
  "--preload",
  "--smol",
  "--tsconfig-override",
  "-c",
  "-e",
  "-p",
  "-r",
]);

export const BUN_UNBINDABLE_APPROVAL_OPTIONS = new Set([
  "--bunfig",
  "--config",
  "--cwd",
  "--env-file",
  "--loader",
  "--preload",
  "--tsconfig-override",
  "-r",
]);

export const DENO_RUN_OPTIONS_WITH_VALUE = new Set([
  "--cached-only",
  "--cert",
  "--config",
  "--env-file",
  "--ext",
  "--harmony-import-attributes",
  "--import-map",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--location",
  "--log-level",
  "--lock",
  "--node-modules-dir",
  "--no-check",
  "--preload",
  "--reload",
  "--seed",
  "--strace-ops",
  "--unstable-bare-node-builtins",
  "--v8-flags",
  "--watch",
  "--watch-exclude",
  "-L",
]);

export const DENO_UNBINDABLE_APPROVAL_OPTIONS = new Set([
  "--config",
  "--env-file",
  "--import-map",
  "--lock",
  "--node-modules-dir",
  "--preload",
]);

const NODE_STARTUP_OPTIONS = new Set([
  "--cwd",
  "--env-file",
  "--env-file-if-exists",
  "--icu-data-dir",
  "--openssl-config",
  "--tsconfig",
]);
const NODE_VALUE_OPTIONS = new Set([
  "--allow-fs-read",
  "--allow-fs-write",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-dir",
  "--heap-prof-name",
  "--heap-prof-interval",
  "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--report-signal",
  "--input-type",
  "--inspect-port",
  "--inspect-publish-uid",
  "--network-family-autoselection-attempt-timeout",
  "--secure-heap",
  "--secure-heap-min",
  "--tls-cipher-list",
  "--use-largepages",
  "--watch-kill-signal",
  "--debug-port",
  "--unhandled-rejections",
  "--stack-trace-limit",
  "--max-http-header-size",
  "--max-old-space-size-percentage",
  "--v8-pool-size",
  "--trace-require-module",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--experimental-test-isolation",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
]);
const V8_BOOLEAN_FLAGS = [
  "--prof",
  "--trace-baseline",
  "--trace-baseline-batch-compilation",
  "--trace-deopt",
  "--trace-deopt-verbose",
  "--trace-file-names",
  "--trace-gc",
  "--trace-gc-nvp",
  "--trace-gc-verbose",
  "--trace-opt",
  "--trace-opt-stats",
  "--trace-opt-status",
  "--trace-opt-verbose",
  "--trace-osr",
  "--trace-turbo-inlining",
];
const NODE_SCRIPT_FLAGS = new Set([
  "--cpu-prof",
  "--experimental-test-coverage",
  "--heap-prof",
  ...V8_BOOLEAN_FLAGS.flatMap((flag) => [flag, "--no-" + flag.slice(2), "--no" + flag.slice(2)]),
  "--enable-source-maps",
  "--pending-deprecation",
  "--permission",
  "--no-permission",
  "--no-deprecation",
  "--throw-deprecation",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--trace-warnings",
  "--trace-sync-io",
  "--trace-deprecation",
  "--use-strict",
]);

export function resolveNodeEntry(
  argv: string[],
):
  | { argvIndex: number; check: boolean }
  | "command-text"
  | "unknown-option"
  | "additional-load"
  | null {
  let text = false;
  let check = false;
  let test = false;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--" || !token.startsWith("-")) {
      if (text) {
        return "command-text";
      }
      const argvIndex = token === "--" ? i + 1 : i;
      if (test) {
        const file = argv[argvIndex] ?? "";
        if (
          argvIndex !== argv.length - 1 ||
          /[*?[{}]|[!+@]\(/u.test(file) ||
          (process.platform !== "win32" && file.includes("\\"))
        ) {
          return null;
        }
      }
      return { argvIndex, check };
    }
    const parsed = parseInlineOptionToken(token);
    const option = parsed.name.replaceAll("_", "-");
    if (["--version", "-v", "--help", "-h"].includes(option)) {
      text = true;
      continue;
    }
    if (option === "-c" || option === "--check") {
      check = true;
      continue;
    }
    if (token === "--test") {
      test = true;
      continue;
    }
    const value = parsed.hasInlineValue ? parsed.inlineValue : argv[i + 1];
    if (
      ["--stack-size", "--initial-old-space-size", "--max-heap-size", "--random-seed"].includes(
        option,
      ) &&
      parsed.hasInlineValue &&
      /^\d+$/u.test(parsed.inlineValue)
    ) {
      continue;
    }
    const kind = runtimeOptionKind(option, false, value);
    const reporterDestination = option === "--test-reporter-destination" && Boolean(value);
    if (kind === "module" || NODE_STARTUP_OPTIONS.has(option)) {
      return "additional-load";
    }
    if (["-e", "--eval", "-p", "--print"].includes(option)) {
      text = true;
    } else if (kind !== "value" && !reporterDestination && !NODE_VALUE_OPTIONS.has(option)) {
      if (kind === "flag" || NODE_SCRIPT_FLAGS.has(option)) {
        continue;
      }
      return token === "-" ? null : "unknown-option";
    }
    if (!parsed.hasInlineValue) {
      if (value === undefined || value.startsWith("-")) {
        return null;
      }
      i++;
    }
  }
  return text ? "command-text" : null;
}
