import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
type SourceFile = { filePath: string; relPath: string };
type ScanPlan = {
  files: SourceFile[];
  collect: (source: string, relPath: string) => string[];
  results: Map<string, string[]>;
};

const COMPAT_CONFIG_API_FILES = new Set([
  "src/commands/doctor-database-port.ts",
  "src/config/config.ts",
  "src/config/io.runtime.ts",
  "src/config/io.ts",
  "src/config/mutate.ts",
  "src/memory-host-sdk/runtime-core.ts",
  "src/plugin-sdk/memory-core-host-runtime-core.ts",
  "src/plugin-sdk/runtime-config-legacy.ts",
  "src/plugins/compat/registry.ts",
  "src/plugins/registry.runtime-config.test.ts",
  "src/plugins/registry.ts",
  "src/plugins/contracts/config-boundary-guard.test.ts",
  "src/plugins/contracts/deprecated-internal-config-api.test.ts",
  "src/plugins/runtime/runtime-config.test.ts",
  "src/plugins/runtime/runtime-config.ts",
  "src/plugins/runtime/types-core.ts",
]);

const AMBIENT_RUNTIME_LOAD_CONFIG_COMPAT_FILES = new Set([
  "src/plugins/runtime/load-context.ts",
  "src/plugins/runtime/runtime-config.ts",
  "src/plugins/runtime/runtime-plugin-boundary.ts",
]);

const PROCESS_BOUNDARY_DIRECT_CONFIG_LOAD_FILES = new Set([
  "src/cli/daemon-cli/status.gather.ts",
  "src/commands/agent-exec-input.ts",
  "src/cli/local-state-owner.ts",
  "src/commands/doctor-session-sqlite-targets.ts",
  "src/commands/migrate/context.ts",
]);

const BROAD_CONFIG_RUNTIME_COMPAT_FILES = new Set([
  "scripts/check-no-monolithic-plugin-sdk-entry-imports.ts",
  "src/plugins/bundled-capability-runtime.test.ts",
  "src/plugins/contracts/config-boundary-guard.test.ts",
]);

const SEMANTIC_CONFIG_MUTATION_HELPER_FILES = new Set([
  "extensions/browser/src/browser/config-mutations.ts",
  "src/auto-reply/reply/config-mutations.ts",
  "src/gateway/server-methods/agents-config-mutations.ts",
  "src/gateway/server-methods/config-write-flow.ts",
  "src/gateway/server-methods/plugin-install-provider-setup.ts",
  "src/gateway/server-methods/skills-config-mutations.ts",
]);

const SEMANTIC_CONFIG_MUTATION_SCOPE_PREFIXES = [
  "extensions/browser/src/browser/",
  "src/auto-reply/reply/",
  "src/gateway/server-methods/",
];

function collectTypeScriptFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "dist" || entry.name === "node_modules") {
        continue;
      }
      files.push(...collectTypeScriptFiles(fullPath));
      continue;
    }
    if (entry.isFile() && /\.tsx?$/u.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function repoRelative(repoRoot: string, filePath: string) {
  return relative(repoRoot, filePath).split(sep).join("/");
}

function isProductionExtensionFile(relPath: string) {
  if (
    relPath.includes("/test-support/") ||
    relPath.includes(".test.") ||
    relPath.includes(".test-d.") ||
    relPath.includes(".test-harness.") ||
    relPath.includes(".test-shared.") ||
    /(?:\.test-support|-test-helpers|-test-support)\.tsx?$/u.test(relPath)
  ) {
    return false;
  }
  return true;
}

function isTestOrHarnessFile(relPath: string) {
  return (
    relPath.includes("test-support") ||
    relPath.includes("/test-helpers/") ||
    relPath.includes(".test.") ||
    relPath.includes(".test-d.") ||
    relPath.includes(".test-harness.") ||
    relPath.includes(".test-shared.") ||
    /[.-]test-helpers\.tsx?$/u.test(relPath)
  );
}

function isSemanticConfigMutationFile(relPath: string) {
  return (
    SEMANTIC_CONFIG_MUTATION_SCOPE_PREFIXES.some((prefix) => relPath.startsWith(prefix)) &&
    !SEMANTIC_CONFIG_MUTATION_HELPER_FILES.has(relPath)
  );
}

function findLineNumbers(source: string, pattern: RegExp) {
  const lines = source.split(/\r?\n/);
  return lines.flatMap((line, index) => (pattern.test(line) ? [index + 1] : []));
}

function findMatchLineNumbers(source: string, pattern: RegExp) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  const lines: number[] = [];
  for (let match = regex.exec(source); match; match = regex.exec(source)) {
    lines.push(source.slice(0, match.index).split(/\r?\n/).length);
  }
  return lines;
}

function findNonCommentLineNumbers(source: string, pattern: RegExp) {
  return source.split(/\r?\n/).flatMap((line, index) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
      return [];
    }
    return pattern.test(line) ? [index + 1] : [];
  });
}

function repoCodeRoots(repoRoot: string) {
  return ["src", "extensions", "packages", "test", "scripts"].map((entry) =>
    resolve(repoRoot, entry),
  );
}

const DEPRECATED_RUNTIME_API_GUARDS = [
  {
    pattern:
      /(?:api\.runtime\.config|core\.config|runtime\.config|get[A-Za-z0-9]+Runtime\(\)\.config|rt\.config|configApi)\??\.loadConfig\b/,
    replacement: "use runtime.config.current() or pass the already loaded config",
  },
  {
    pattern:
      /(?:api\.runtime\.config|core\.config|runtime\.config|get[A-Za-z0-9]+Runtime\(\)\.config|rt\.config|configApi)\??\.writeConfigFile\b/,
    replacement:
      "use runtime.config.mutateConfigFile(...) or replaceConfigFile(...) with afterWrite",
  },
];

const staticImportPattern =
  /\b(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s+from\s+["']openclaw\/plugin-sdk\/config-runtime["']/g;
const dynamicImportPattern =
  /\b(?:const|let|var)\s+\{(?:[^{}]|\{[^{}]*\})*\}\s*=\s*(?:await\s+)?import\(["']openclaw\/plugin-sdk\/config-runtime["']\)/g;
const typeQueryPattern =
  /\b(?:typeof\s+)?import\(["']openclaw\/plugin-sdk\/config-runtime["']\)\.[A-Za-z_$][\w$]*/g;

const BROAD_CONFIG_RUNTIME_GUARDS = [
  staticImportPattern,
  dynamicImportPattern,
  typeQueryPattern,
].map((pattern) => ({
  pattern,
  replacement:
    "use narrow plugin-sdk config subpaths instead of openclaw/plugin-sdk/config-runtime",
}));

export function collectDeprecatedInternalConfigApiViolations({
  repoRoot = DEFAULT_REPO_ROOT,
}: { repoRoot?: string } = {}) {
  const srcRoot = resolve(repoRoot, "src");
  const extensionsRoot = resolve(repoRoot, "extensions");
  const gatewayServerMethodsRoot = resolve(srcRoot, "gateway/server-methods");
  const ambientRuntimeConfigRoots = [
    "src/gateway",
    "src/auto-reply",
    "src/agents",
    "src/infra",
    "src/mcp",
    "src/plugins/runtime",
    "src/config/sessions",
  ].map((entry) => resolve(repoRoot, entry));

  const scans: ScanPlan[] = [];
  const scan = (
    files: SourceFile[],
    guards: { pattern: RegExp; replacement: string; findLines?: typeof findMatchLineNumbers }[],
    findLines = findMatchLineNumbers,
  ) => {
    scans.push({
      files,
      results: new Map(),
      collect: (source, relPath) => {
        const violations: string[] = [];
        for (const { pattern, replacement, findLines: locate = findLines } of guards) {
          for (const line of locate(source, pattern)) {
            violations.push(`${relPath}:${line} ${replacement}`);
          }
        }
        return violations;
      },
    });
  };

  const productionExtensionFiles = collectTypeScriptFiles(extensionsRoot)
    .map((filePath) => ({ filePath, relPath: repoRelative(repoRoot, filePath) }))
    .filter(({ relPath }) => isProductionExtensionFile(relPath));
  scan(productionExtensionFiles, DEPRECATED_RUNTIME_API_GUARDS);
  scan(productionExtensionFiles, BROAD_CONFIG_RUNTIME_GUARDS);

  scan(
    productionExtensionFiles,
    [
      {
        pattern:
          /\b(?:import|export)\s+(?:type\s+)?\{[^}]*\bloadConfig\b[^}]*\}\s+from\s+["']openclaw\/plugin-sdk\/(?:config-runtime|memory-core-host-runtime-core)["']/,
        replacement:
          "use getRuntimeConfig(), runtime.config.current(), or pass the already loaded config",
      },
      {
        pattern: /(?<!\.)\bloadConfig\s*\(/,
        replacement: "use getRuntimeConfig(), runtime.config.current(), or passed config",
      },
      {
        pattern: /\bcreateConfigIO\b|\.\s*loadConfig\s*\(/,
        replacement: "use runtime.config.current(), getRuntimeConfig(), or passed config",
      },
      {
        pattern: /\bwriteConfigFile\s*\(/,
        replacement: "use mutateConfigFile(...) or replaceConfigFile(...) with afterWrite",
      },
    ],
    findLineNumbers,
  );

  const repoFiles = repoCodeRoots(repoRoot)
    .flatMap(collectTypeScriptFiles)
    .map((filePath) => ({ filePath, relPath: repoRelative(repoRoot, filePath) }));

  const nonCompatFiles = repoFiles.filter(({ relPath }) => !COMPAT_CONFIG_API_FILES.has(relPath));
  const productionFiles = nonCompatFiles.filter(
    ({ relPath }) => !isTestOrHarnessFile(relPath) && !relPath.startsWith("test/"),
  );
  scan(nonCompatFiles, DEPRECATED_RUNTIME_API_GUARDS);
  scan(productionFiles, BROAD_CONFIG_RUNTIME_GUARDS);
  scan(
    nonCompatFiles.filter(({ relPath }) => !BROAD_CONFIG_RUNTIME_COMPAT_FILES.has(relPath)),
    [
      {
        pattern: /["']openclaw\/plugin-sdk\/config-runtime["']/g,
        replacement:
          "use narrow plugin-sdk config subpaths instead of openclaw/plugin-sdk/config-runtime",
      },
    ],
  );

  scan(
    nonCompatFiles,
    [
      {
        pattern:
          /(?<=\b(?:import|export)\s+(?:type\s+)?\{[^}]*)\b(?:loadConfig|writeConfigFile)\b(?=[^}]*\}\s+from\s+["']openclaw\/plugin-sdk\/(?:config-runtime|memory-core-host-runtime-core)["'])/,
        replacement:
          "use getRuntimeConfig(), runtime.config.current(), or mutation helpers with afterWrite",
      },
      {
        pattern:
          /ReturnType<typeof import\(["']openclaw\/plugin-sdk\/(?:config-runtime|memory-core-host-runtime-core)["']\)\.(?:loadConfig|writeConfigFile)>/,
        replacement: "use OpenClawConfig or the explicit mutation helper type",
      },
    ],
    (source, pattern) =>
      source.includes("loadConfig") || source.includes("writeConfigFile")
        ? findMatchLineNumbers(source, pattern)
        : [],
  );

  scan(
    productionFiles,
    [
      {
        pattern:
          /(?<=\bimport\s+\{[^}]*)\bwriteConfigFile\b(?=[^}]*\}\s+from\s+["'][^"']*(?:config\/config|config\/io)\.js["'])/,
      },
      {
        pattern:
          /(?<=\bconst\s+\{(?:[^{}]|\{[^{}]*\})*)\bwriteConfigFile\b(?=(?:[^{}]|\{[^{}]*\})*\}\s*=\s*await\s+import\(["'][^"']*(?:config\/config|config\/io)\.js["']\))/,
      },
      { pattern: /\.\s*writeConfigFile\s*\(/, findLines: findNonCommentLineNumbers },
    ].map(({ pattern, findLines }) => ({
      pattern,
      findLines,
      replacement: "use replaceConfigFile(...) or mutateConfigFile(...) with afterWrite",
    })),
  );

  scan(
    nonCompatFiles.filter(
      ({ relPath }) => !isTestOrHarnessFile(relPath) && isSemanticConfigMutationFile(relPath),
    ),
    [
      {
        pattern:
          /(?<=\bimport\s+\{[^}]*)\b(?:mutateConfigFile|mutateConfigFileWithRetry|transformConfigFile|transformConfigFileWithRetry|replaceConfigFile)\b(?=[^}]*\}\s+from\s+["'][^"']*(?:config\/config|config\/mutate)\.js["'])/,
        replacement: "use the local domain config mutation helper instead of direct config writes",
      },
    ],
  );

  scan(
    productionFiles.filter(
      ({ relPath }) => !PROCESS_BOUNDARY_DIRECT_CONFIG_LOAD_FILES.has(relPath),
    ),
    [/(?<!\.)\bloadConfig\s*\(/, /\.\s*loadConfig\s*\(/].map((pattern) => ({
      pattern,
      replacement:
        "use a passed cfg, context.getRuntimeConfig(), or getRuntimeConfig() at an explicit process boundary",
    })),
    findNonCommentLineNumbers,
  );

  scan(
    collectTypeScriptFiles(gatewayServerMethodsRoot)
      .map((filePath) => ({ filePath, relPath: repoRelative(repoRoot, filePath) }))
      .filter(({ relPath }) => !isTestOrHarnessFile(relPath)),
    [
      {
        pattern:
          /(?<=\bimport\s+\{[^}]*)\bloadConfig\b(?=[^}]*\}\s+from\s+["'][^"']*(?:config\/config|config\/io)\.js["'])/,
      },
      { pattern: /(?<!\.)\bloadConfig\s*\(/, findLines: findNonCommentLineNumbers },
    ].map(({ pattern, findLines }) => ({
      pattern,
      findLines,
      replacement: "use context.getRuntimeConfig() in gateway request handlers",
    })),
  );

  const ambientFiles = ambientRuntimeConfigRoots
    .flatMap(collectTypeScriptFiles)
    .map((filePathLocal) => ({
      filePath: filePathLocal,
      relPath: repoRelative(repoRoot, filePathLocal),
    }))
    .filter(
      ({ relPath: relPathLocal }) =>
        !isTestOrHarnessFile(relPathLocal) &&
        !COMPAT_CONFIG_API_FILES.has(relPathLocal) &&
        !AMBIENT_RUNTIME_LOAD_CONFIG_COMPAT_FILES.has(relPathLocal),
    );
  scans.push({
    files: ambientFiles,
    results: new Map(),
    collect: (source, relPath) => {
      const loadConfigLines = findNonCommentLineNumbers(source, /(?<!\.)\bloadConfig\s*\(/);
      return loadConfigLines.length === 0
        ? []
        : [
            `${relPath}:${loadConfigLines.join(",")} has ${loadConfigLines.length} ambient loadConfig() calls. Pass cfg through the call path, use context.getRuntimeConfig(), or use getRuntimeConfig() at a process boundary.`,
          ];
    },
  });

  const filesToScan = new Map<string, { file: SourceFile; scans: ScanPlan[] }>();
  for (const plan of scans) {
    for (const file of plan.files) {
      let entry = filesToScan.get(file.filePath);
      if (!entry) {
        entry = { file, scans: [] };
        filesToScan.set(file.filePath, entry);
      }
      entry.scans.push(plan);
    }
  }

  for (const { file, scans: fileScans } of filesToScan.values()) {
    const source = readFileSync(file.filePath, "utf8");
    for (const plan of fileScans) {
      const results = plan.collect(source, file.relPath);
      if (results.length > 0) {
        plan.results.set(file.filePath, results);
      }
    }
  }

  const violations: string[] = [];
  for (const plan of scans) {
    for (const { filePath } of plan.files) {
      const results = plan.results.get(filePath);
      if (results) {
        for (const violation of results) {
          violations.push(violation);
        }
      }
    }
  }
  return [...new Set(violations)];
}

const CHANNEL_EXTENSION_IDS = new Set([
  "discord",
  "imessage",
  "irc",
  "line",
  "matrix",
  "mattermost",
  "nextcloud-talk",
  "signal",
  "slack",
  "telegram",
  "whatsapp",
]);

const RUNTIME_HELPER_BASENAME_PATTERNS = [
  /^action-runtime\.tsx?$/,
  /^actions(?:\..*)?\.tsx?$/,
  /^active-listener\.tsx?$/,
  /^access-control\.tsx?$/,
  /^channel\.tsx?$/,
  /^client(?:[-.].*)?\.tsx?$/,
  /^recipient-resolution\.tsx?$/,
  /^rich-menu\.tsx?$/,
  /^send(?:[-.].*)?\.tsx?$/,
  /^sent-message-cache\.tsx?$/,
  /^thread-bindings\.tsx?$/,
];

const RUNTIME_ACTION_FORBIDDEN_CONFIG_LOAD_PATTERNS = [
  /\bloadConfig\s*\(/,
  /\.config\.loadConfig\s*\(/,
];

function isRuntimeActionLoadConfigCandidate(relPath: string) {
  const parts = relPath.split("/");
  if (parts[0] !== "extensions" || parts[2] !== "src") {
    return false;
  }
  if (!CHANNEL_EXTENSION_IDS.has(parts[1]!)) {
    return false;
  }
  if (/\.(?:test|test-harness)\.tsx?$/u.test(relPath) || relPath.endsWith(".d.ts")) {
    return false;
  }
  if (parts.includes("monitor") || parts.includes("cli")) {
    return false;
  }
  if (parts.includes("actions")) {
    return true;
  }
  const basename = parts.at(-1) ?? "";
  return RUNTIME_HELPER_BASENAME_PATTERNS.some((pattern) => pattern.test(basename));
}

export function collectRuntimeActionLoadConfigViolations({
  repoRoot = DEFAULT_REPO_ROOT,
}: { repoRoot?: string } = {}) {
  return collectTypeScriptFiles(resolve(repoRoot, "extensions"))
    .map((filePath) => ({ filePath, relPath: repoRelative(repoRoot, filePath) }))
    .filter(({ relPath }) => isRuntimeActionLoadConfigCandidate(relPath))
    .flatMap(({ filePath, relPath }) => {
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      return lines.flatMap((line, index) =>
        RUNTIME_ACTION_FORBIDDEN_CONFIG_LOAD_PATTERNS.some((pattern) => pattern.test(line))
          ? [`${relPath}:${index + 1}: ${line.trim()}`]
          : [],
      );
    });
}
