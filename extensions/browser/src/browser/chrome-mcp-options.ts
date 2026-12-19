import { fileURLToPath } from "node:url";
import { resolveRuntimeDependencyEntrypointUrl } from "openclaw/plugin-sdk/process-runtime";
import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import parseArgs from "yargs-parser";
import type {
  ChromeMcpOptionsInput,
  NormalizedChromeMcpProfileOptions,
} from "./chrome-mcp-contracts.js";
import { BrowserProfileUnavailableError } from "./errors.js";
import { DEFAULT_INBOUND_MEDIA_DIR, DEFAULT_UPLOAD_DIR } from "./paths.js";

const DEFAULT_CHROME_MCP_FEATURE_ARGS = [
  "--no-usage-statistics",
  "--experimentalStructuredContent",
];
const CHROME_MCP_USAGE_STATISTICS_FLAG_RE = /^--(?:no-)?usage-?statistics(?:=.*)?$/i;

export function normalizeChromeMcpOptions(
  input?: ChromeMcpOptionsInput,
): NormalizedChromeMcpProfileOptions {
  if (typeof input === "object" && input && "command" in input && "args" in input) {
    return input;
  }
  const options = input ?? {};
  const configuredCommand = normalizeOptionalString(options.mcpCommand);
  const customCommand = configuredCommand === "npx" ? undefined : configuredCommand;
  const extraArgs = Array.isArray(options.mcpArgs) ? options.mcpArgs.filter(hasNonEmptyString) : [];
  const { argv, error } = parseArgs.detailed(extraArgs, {
    alias: { browserUrl: "u", wsEndpoint: "w" },
    string: ["browserUrl", "wsEndpoint", "userDataDir"],
    boolean: ["autoConnect"],
    configuration: { "strip-aliased": true, "strip-dashed": true },
  });
  const endpoint: unknown = argv.wsEndpoint ?? argv.browserUrl;
  if (
    error ||
    (argv.browserUrl !== undefined && argv.wsEndpoint !== undefined) ||
    (endpoint !== undefined && (typeof endpoint !== "string" || !URL.canParse(endpoint))) ||
    (argv.autoConnect !== undefined && typeof argv.autoConnect !== "boolean")
  ) {
    throw new BrowserProfileUnavailableError(
      "Chrome MCP endpoint arguments must select one valid browserUrl or wsEndpoint URL. Remove duplicate, conflicting, or empty endpoint arguments from mcpArgs.",
    );
  }
  if (
    typeof endpoint === "string" &&
    !(argv.wsEndpoint !== undefined ? /^wss?:$/ : /^https?:$/).test(new URL(endpoint).protocol)
  ) {
    throw new BrowserProfileUnavailableError(
      "Chrome MCP endpoint arguments require http(s) for browserUrl or ws(s) for wsEndpoint.",
    );
  }
  const overridesConnection = endpoint !== undefined || argv.autoConnect !== undefined;
  const browserUrl = overridesConnection
    ? typeof endpoint === "string"
      ? endpoint
      : undefined
    : normalizeOptionalString(options.cdpUrl);
  const userDataDir = normalizeOptionalString(options.userDataDir);
  const connectionArgs = overridesConnection
    ? []
    : browserUrl
      ? [/^wss?:\/\//i.test(browserUrl) ? "--wsEndpoint" : "--browserUrl", browserUrl]
      : ["--autoConnect"];
  const defaultFeatureArgs = extraArgs.some((arg) => CHROME_MCP_USAGE_STATISTICS_FLAG_RE.test(arg))
    ? DEFAULT_CHROME_MCP_FEATURE_ARGS.filter((arg) => arg !== "--no-usage-statistics")
    : DEFAULT_CHROME_MCP_FEATURE_ARGS;
  const commonArgs = [...connectionArgs, ...defaultFeatureArgs];
  const trailingArgs = [
    ...(!overridesConnection && !browserUrl && userDataDir && argv.userDataDir === undefined
      ? ["--userDataDir", userDataDir]
      : []),
    ...extraArgs,
  ];
  const tmpDir = browserUrl ? resolvePreferredOpenClawTmpDir() : undefined;
  const tempEnv = tmpDir ? { TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir } : undefined;
  if (customCommand !== undefined) {
    return {
      command: customCommand,
      env: tempEnv,
      userDataDir,
      browserUrl,
      args: [...commonArgs, "--experimental-page-id-routing", ...trailingArgs],
    };
  }
  return {
    command: process.execPath,
    env: { ...tempEnv, CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
    userDataDir,
    browserUrl,
    args: [
      fileURLToPath(resolveRuntimeDependencyEntrypointUrl("chromeDevtoolsMcp", import.meta.url)),
      "--experimentalVision",
      ...commonArgs,
      // The server otherwise permits only its OS temp directory, which need
      // not contain either upload source accepted by the browser route.
      "--filesystemRoot",
      DEFAULT_UPLOAD_DIR,
      "--filesystemRoot",
      DEFAULT_INBOUND_MEDIA_DIR,
      ...trailingArgs,
    ],
  };
}

export function buildChromeMcpSessionCacheKey(
  profileName: string,
  options: NormalizedChromeMcpProfileOptions,
): string {
  return JSON.stringify([
    profileName,
    options.userDataDir ?? "",
    options.browserUrl ?? "",
    options.command,
    options.args,
    options.env ?? {},
  ]);
}
