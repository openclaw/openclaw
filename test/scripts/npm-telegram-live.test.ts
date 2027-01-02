import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import YAML from "yaml";
import { resolveFrozenTelegramScenarioOmissions } from "../../scripts/e2e/lib/npm-telegram-live/resolve-target-scenarios.mts";
import { testing } from "../../scripts/e2e/npm-telegram-live-runner.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DOCKER_SCRIPT_PATH = path.resolve(TEST_DIR, "../../scripts/e2e/npm-telegram-live-docker.sh");
const PREPARE_PACKAGE_PATH = path.resolve(
  TEST_DIR,
  "../../scripts/e2e/lib/npm-telegram-live/prepare-package.mts",
);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = readFileSync(DOCKER_SCRIPT_PATH, "utf8");
const exactMarker = "telegram-reply-chain-exact-marker";

const mkTempRoot = () => tempDirs.make("openclaw-npm-telegram-live-");

function frozenSource(files: Record<string, string>) {
  const fixtureRoot = mkTempRoot();
  const root = path.join(fixtureRoot, "target");
  mkdirSync(root);
  for (const [file, source] of Object.entries(files)) {
    writeFixture(root, file, source);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git(...gitIdentity, "commit", "-qm", "target", "--allow-empty");
  const sha = git("rev-parse", "HEAD");
  const output = path.join(fixtureRoot, "github.env");
  const qualify = (selectedSha = sha, allowOmissions = true) => {
    execFileSync(process.execPath, [resolver, root], {
      env: {
        ...process.env,
        OPENCLAW_SELECTED_SHA: selectedSha,
        GITHUB_ENV: output,
        OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: allowOmissions ? "1" : "0",
      },
      stdio: "pipe",
    });
    if (!existsSync(output)) {
      return {};
    }
    return Object.fromEntries(
      read(output)
        .trim()
        .split("\n")
        .map((line) => line.split(/[=](.*)/su, 2)),
    );
  };
  return { sha, qualify };
}

function writeFixture(
  root: string,
  relativePath: string,
  source: string | Record<string, unknown>,
) {
  const file = path.join(root, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof source === "string" ? source : JSON.stringify(source));
  return file;
}

function captureNpmDispatch(packageSpec: string) {
  const { result, containers } = captureDocker({
    OPENCLAW_CURRENT_PACKAGE_TGZ: "",
    OPENCLAW_NPM_TELEGRAM_PACKAGE_TGZ: "",
    OPENCLAW_NPM_TELEGRAM_PACKAGE_SPEC: packageSpec,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(containers).toHaveLength(2);
  const [install, suite] = containers;
  function setting(args: string[], name: string) {
    const values = args.filter(
      (arg, index) => args[index - 1] === "-e" && arg.startsWith(name + "="),
    );
    expect(values).toHaveLength(1);
    return values[0]!.slice(name.length + 1);
  }
  return {
    installBody: install!.input,
    suiteBody: suite!.input,
    installSource: setting(install!.args, "OPENCLAW_NPM_TELEGRAM_INSTALL_SOURCE"),
    requested: setting(suite!.args, "OPENCLAW_NPM_TELEGRAM_PACKAGE_SPEC"),
    kind: setting(suite!.args, "OPENCLAW_QA_PACKAGE_SOURCE_KIND"),
  };
}

function runHotpathCandidate({
  consentSupported = true,
  skipHotpath = false,
  packageSpec = "openclaw@beta",
  installedVersion = "2026.11.10-beta.2",
  sourceKind = "npm-package",
  candidateVersion,
}: {
  consentSupported?: boolean;
  skipHotpath?: boolean;
  packageSpec?: string;
  installedVersion?: string;
  sourceKind?: string;
  candidateVersion?: string;
}) {
  const root = mkTempRoot();
  // Replay both container inputs in order. Mounted packages have separate dispatch
  // tests, so only their source kind and sealed registry are simulated here.
  const { installBody, suiteBody, installSource, requested, kind } =
    captureNpmDispatch(packageSpec);
  expect(requested).toBe(packageSpec);
  expect(kind).toBe("npm-package");
  // The consent helper checks its direct invocation path, so a symlink to it
  // would silently suppress the capabilities flag.
  const compat = "scripts/e2e/lib/package-compat.mjs";
  writeFixture(root, compat, readFileSync(path.join(repoRoot, compat), "utf8"));
  symlinkSync(path.join(repoRoot, "scripts/lib"), path.join(root, "scripts/lib"), "dir");
  writeFixture(
    root,
    "scripts/e2e/lib/prepublish-plugin-registry.sh",
    "openclaw_prepublish_plugin_registry_start() { :; }",
  );
  writeFixture(root, "npm-global/lib/node_modules/openclaw/package.json", {
    version: installedVersion,
  });
  mkdirSync(path.join(root, "npm-global/bin"));
  writeFileSync(path.join(root, "argv.log"), "");

  function inFixture(body: string) {
    return body
      .replaceAll("/npm-global", "./npm-global")
      .replaceAll("/tmp/openclaw-npm-telegram-", "./openclaw-npm-telegram-")
      .replaceAll("/trusted-harness/", "./trusted-harness/")
      .replaceAll("/app", "./app");
  }
  const suite = inFixture(suiteBody).replace("ln -sfnT", "ln -sfn");
  writeFileSync(
    path.join(root, "npm-global/bin/openclaw"),
    `#!/usr/bin/env bash
if [[ "$0" == */npm ]]; then set -- npm "$@"; fi
{ printf '%s\\0' "$@"; printf '\\n'; } >> "$ARGV_LOG"
if [[ "$#" == 3 && "$1" == plugins && "$2" == install && "$3" == --help && "$CONSENT_SUPPORTED" == 1 ]]; then
  printf '  --accept-capabilities  Accept reviewed plugin capabilities\\n'
fi
`,
    { mode: 0o755 },
  );
  symlinkSync("openclaw", path.join(root, "npm-global/bin/npm"));
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -Eeuo pipefail
(
${inFixture(installBody)}
)
tsx() { test "$1" = scripts/e2e/npm-telegram-live-runner.ts; }
${suite}`,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: path.join(root, "npm-global/bin") + path.delimiter + process.env.PATH,
        ARGV_LOG: path.join(root, "argv.log"),
        CONSENT_SUPPORTED: consentSupported ? "1" : "0",
        OPENCLAW_E2E_NPM_INSTALL_TIMEOUT: "0",
        OPENCLAW_E2E_COMMAND_TIMEOUT: "0",
        OPENCLAW_DOCKER_E2E_SELECTED_SHA: "fixture",
        OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256: "fixture",
        OPENCLAW_NPM_TELEGRAM_SKIP_HOTPATH: skipHotpath ? "1" : "0",
        OPENCLAW_NPM_TELEGRAM_INSTALL_SOURCE: installSource,
        OPENCLAW_NPM_TELEGRAM_PACKAGE_SPEC: requested,
        OPENCLAW_QA_PACKAGE_SOURCE_KIND: sourceKind,
        OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: candidateVersion ? root : "",
        OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION: candidateVersion ?? "",
      },
    },
  );
  const calls = readFileSync(path.join(root, "argv.log"), "utf8")
    .split("\0\n")
    .slice(0, -1)
    .map((line) => line.split("\0"));
  expect(calls.shift()).toEqual(["npm", "install", "-g", packageSpec, "--no-fund", "--no-audit"]);
  expect(calls.some(([command]) => command === "npm")).toBe(false);
  if (result.status !== 0) {
    expect(calls).toEqual([]);
    throw result.error ?? new Error(result.stderr);
  }
  expect(calls.shift()).toEqual(["--version"]);
  expect(calls.some(([command]) => command === "--version")).toBe(false);
  if (skipHotpath) {
    expect(calls).toEqual([]);
    return [];
  }
  const onboard = calls.findIndex(([command]) => command === "onboard");
  expect(onboard).toBeGreaterThan(-1);
  const installs = calls.filter(
    ([command, action, ...args]) =>
      command === "plugins" && action === "install" && !(args.length === 1 && args[0] === "--help"),
  );
  for (const install of installs) {
    expect(calls.indexOf(install)).toBeLessThan(onboard);
  }
  return installs;
}

it("keeps bounded installation and redacted runtime logging", () => {
  expect(script).toMatch(
    /"\$timeout_bin" (?:--kill-after=\S+ )?"\$npm_install_timeout" npm install/u,
  );
  expect(script).not.toContain('cat "$run_log"');
});

it("prints redacted hotpath failures outside the failed command's log", () => {
  const root = mkTempRoot();
  const log = path.join(root, "openclaw-npm-telegram-codex-install.log");
  const redactor = writeFixture(
    root,
    "redactor.mjs",
    'export const redactSensitiveText = (text) => text.replaceAll("fixture-secret", "***");',
  );
  const diagnostics = script
    .slice(
      script.search(/\ndump_(?:hotpath_logs|debug_logs)\(\) \{/u),
      script.indexOf('\ntest -x "$sut_command"'),
    )
    .replaceAll("/tmp/openclaw-npm-telegram-", `${root}/openclaw-npm-telegram-`);
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -Eeuo pipefail
source scripts/lib/openclaw-e2e-instance.sh
${diagnostics}
openclaw_e2e_run_command /bin/sh -c 'echo "actionable failure fixture-secret"; exit 42' >"$FAILURE_LOG" 2>&1`,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        FAILURE_LOG: log,
        OPENCLAW_E2E_COMMAND_TIMEOUT: "0",
        OPENCLAW_E2E_REDACTOR_MODULE: redactor,
      },
    },
  );
  expect(result.status).toBe(42);
  expect(result.stderr).toContain("hot path failed with exit code 42");
  expect(result.stderr).toContain("actionable failure ***");
  expect(result.stderr).not.toContain("fixture-secret");
  expect(read(log)).toBe("actionable failure fixture-secret\n");
});

it("uses unique direct-run output dirs by default", () => {
  const root = mkTempRoot();
  const firstDir = testing.resolvePackageTelegramOutputDir({}, root);
  const secondDir = testing.resolvePackageTelegramOutputDir({}, root);

  expect(path.dirname(firstDir)).toBe(path.join(root, ".artifacts", "qa-e2e"));
  expect(path.basename(firstDir)).toMatch(/^npm-telegram-live-[a-z0-9]+-[a-f0-9]{8}$/u);
  expect(secondDir).not.toBe(firstDir);
  expect(
    testing.resolvePackageTelegramOutputDir(
      { OPENCLAW_NPM_TELEGRAM_OUTPUT_DIR: ".artifacts/custom" },
      root,
    ),
  ).toBe(".artifacts/custom");
});

it("keeps the installed OpenClaw command as the package SUT", async () => {
  const prefix = mkTempRoot();
  const command = path.join(prefix, "bin", "openclaw");
  const harnessCommand = path.join(mkTempRoot(), "bin", "openclaw");
  for (const executable of [command, harnessCommand]) {
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  }
  const env = { NPM_CONFIG_PREFIX: prefix };

  await expect(testing.resolveTrustedOpenClawCommand(command, env)).resolves.toEqual({
    executablePath: command,
    usePackagedPlugins: true,
  });
  await expect(testing.resolveTrustedOpenClawCommand(harnessCommand, env)).rejects.toThrow(
    "OPENCLAW_NPM_TELEGRAM_SUT_COMMAND must resolve inside NPM_CONFIG_PREFIX.",
  );
});

it("requires Convex leases instead of static credentials", () => {
  const { result, runs } = captureDocker({
    OPENCLAW_NPM_TELEGRAM_CREDENTIAL_SOURCE: "env",
    OPENCLAW_NPM_TELEGRAM_SKIP_CREDENTIAL_PREFLIGHT: "0",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Telegram package QA requires Convex credential mode.");
  expect(runs).toEqual([]);
});

it("leaves automatic Codex setup to older packages without consent support", () => {
  expect(
    runHotpathCandidate({ consentSupported: false, packageSpec: "openclaw@2026.11.10-beta.2" }),
  ).toEqual([]);
});

it.each(["openclaw@beta", "openclaw@latest"])("keeps catalog selection for %s", (packageSpec) => {
  expect(runHotpathCandidate({ packageSpec })).toEqual([
    ["plugins", "install", "@openclaw/codex", "--accept-capabilities"],
  ]);
});

it.each([
  ["2026.11.10-beta.2", "2026.11.10-beta.2"],
  ["2026.11.10", "2026.11.10"],
  ["2026.11.10-1", "2026.11.10"],
])("pins the published Codex companion for exact npm release %s", (installedVersion, companion) => {
  const installs = runHotpathCandidate({
    packageSpec: `openclaw@${installedVersion}`,
    installedVersion,
  });
  expect(installs).toEqual([
    ["plugins", "install", `npm:@openclaw/codex@${companion}`, "--pin", "--accept-capabilities"],
  ]);
});

it.each([
  { skipHotpath: false, consentSupported: true },
  { skipHotpath: true, consentSupported: true },
  { skipHotpath: false, consentSupported: false },
  { skipHotpath: false, consentSupported: true, candidateVersion: "2026.11.10-beta.3" },
])("rejects the wrong release before onboarding with %o", (options) => {
  expect(() =>
    runHotpathCandidate({ ...options, packageSpec: "openclaw@2026.11.10-beta.3" }),
  ).toThrow("Requested openclaw@2026.11.10-beta.3, installed openclaw@2026.11.10-beta.2");
});

it("checks the release without installing a plugin when onboarding is disabled", () => {
  expect(
    runHotpathCandidate({ skipHotpath: true, packageSpec: "openclaw@2026.11.10-beta.2" }),
  ).toEqual([]);
});

it.each(["packed-tarball", "prepared-package-set"])(
  "ignores the unused npm spec for a %s",
  (sourceKind) => {
    expect(runHotpathCandidate({ sourceKind, packageSpec: "openclaw@2026.11.9" })).toEqual([
      ["plugins", "install", "@openclaw/codex", "--accept-capabilities"],
    ]);
  },
);

it.each(["packed-tarball", "npm-package"])(
  "uses the sealed Codex companion for %s",
  (sourceKind) => {
    expect(
      runHotpathCandidate({
        candidateVersion: "2026.11.10",
        sourceKind,
        packageSpec: "openclaw@2026.11.9",
        installedVersion: "2026.11.9",
      }),
    ).toEqual([
      ["plugins", "install", "npm:@openclaw/codex@2026.11.10", "--pin", "--accept-capabilities"],
    ]);
  },
);

it("adds loadable private SDK exports without replacing existing harness exports", () => {
  const root = mkTempRoot();
  const harnessManifestPath = path.join(root, "package.json");
  const existingGatewayExport = {
    types: "./existing/gateway-runtime.d.ts",
    default: "./existing/gateway-runtime.js",
  };
  writeFixture(root, "package.json", {
    name: "openclaw",
    type: "module",
    exports: {
      "./kept": "./dist/kept.js",
      "./plugin-sdk/gateway-runtime": existingGatewayExport,
    },
  });

  execFileSync(process.execPath, [PREPARE_PACKAGE_PATH, harnessManifestPath]);

  const prepared = JSON.parse(readFileSync(harnessManifestPath, "utf8")) as {
    exports: Record<string, unknown>;
  };
  expect(prepared.exports["./kept"]).toBe("./dist/kept.js");
  expect(prepared.exports["./plugin-sdk/gateway-runtime"]).toEqual(existingGatewayExport);
  writeFixture(root, "dist/plugin-sdk/qa-lab.js", "export const harnessOnly = true;\n");
  const loader = writeFixture(
    root,
    "load-private.mjs",
    `import assert from "node:assert/strict";
assert.equal((await import("openclaw/plugin-sdk/qa-lab")).harnessOnly, true);`,
  );
  execFileSync(process.execPath, [loader], { cwd: root });
});

it.each([
  ["SOURCE", "convex", "env", testing.resolveCredentialSource],
  ["ROLE", "ci", "maintainer", testing.resolveCredentialRole],
] as const)("lets npm credential %s override shared QA env", (key, selected, shared, resolve) => {
  expect(
    resolve({
      [`OPENCLAW_NPM_TELEGRAM_CREDENTIAL_${key}`]: selected,
      [`OPENCLAW_QA_CREDENTIAL_${key}`]: shared,
    }),
  ).toBe(selected);
});

it.each([
  ["selects the explicit RTT scenario", undefined, [exactMarker], [exactMarker]],
  [
    "promotes RTT while deduplicating in order",
    `telegram-status-command,${exactMarker},telegram-status-command`,
    [exactMarker, "telegram-status-command", "telegram-status-command"],
    [exactMarker, "telegram-status-command"],
  ],
] as const)("%s", (_name, scenarios, requested, resolved) => {
  const env = {
    OPENCLAW_NPM_TELEGRAM_RTT_CHECKS: exactMarker,
    OPENCLAW_NPM_TELEGRAM_SCENARIOS: scenarios,
  };
  const seenScenarioIds: string[][] = [];
  const selection = testing.resolvePackageTelegramScenarios(env, (scenarioIds) => {
    seenScenarioIds.push([...scenarioIds]);
    return [...new Set(scenarioIds)];
  });

  expect(selection).toEqual({
    explicitRttScenarioId: exactMarker,
    scenarioIds: requested,
    resolvedScenarioIds: resolved,
  });
  expect(seenScenarioIds).toEqual([requested]);
  expect(testing.resolveRttOptions(env, selection.scenarioIds)).toMatchObject({
    scenarioId: exactMarker,
  });
});

it("qualifies default scenarios but preserves explicit selection", () => {
  const supported = "telegram-policy-hot-reload";
  const omitted = "telegram-group-policy-hot-reload";
  const { qualify } = frozenSource({
    [`qa/scenarios/channels/${supported}.yaml`]: `id: ${supported}`,
  });
  const env = qualify();
  const resolve = (ids: readonly string[]) => (ids.length ? [...ids] : [supported, omitted]);
  expect(testing.resolvePackageTelegramScenarios(env, resolve).resolvedScenarioIds).toEqual([
    supported,
  ]);
  for (const key of ["OPENCLAW_NPM_TELEGRAM_SCENARIOS", "OPENCLAW_NPM_TELEGRAM_RTT_CHECKS"]) {
    expect(
      testing.resolvePackageTelegramScenarios({ ...env, [key]: omitted }, resolve)
        .resolvedScenarioIds,
    ).toEqual([omitted]);
  }
  expect(() => qualify("0".repeat(40))).toThrow(
    "frozen Telegram source checkout does not match package source SHA",
  );
});

it("combines only the unsupported frozen Telegram scenario contracts", () => {
  const root = mkTempRoot();
  const writeOwner = (file: string, source: string) => writeFixture(root, file, source);
  writeOwner("src/agents/embedded-agent-subscribe.ts", "void params.onPartialReply(data);");
  writeOwner("extensions/telegram/src/draft-stream.ts", "flush: loop.flush,");
  writeOwner(
    "extensions/telegram/src/bot-message-dispatch.ts",
    "enqueueDraftLaneEvent(async () => {});",
  );

  const partial = "telegram-partial-failure-recovery";
  const sourceGated = "telegram-prepared-delivery-recovery";
  expect(resolveFrozenTelegramScenarioOmissions(root)).toEqual(
    expect.arrayContaining([partial, sourceGated]),
  );
  writeOwner("extensions/telegram/src/draft-stream.ts", "waitForInFlight();");
  expect(resolveFrozenTelegramScenarioOmissions(root)).not.toContain(partial);
  writeOwner(`qa/scenarios/channels/${sourceGated}.yaml`, `id: ${sourceGated}\n`);
  expect(resolveFrozenTelegramScenarioOmissions(root)).not.toContain(sourceGated);
});

it("rejects multiple explicit RTT scenario ids", () => {
  expect(() =>
    testing.resolvePackageTelegramScenarioSelection({
      OPENCLAW_NPM_TELEGRAM_RTT_CHECKS: `channel-canary,${exactMarker}`,
    }),
  ).toThrow("OPENCLAW_NPM_TELEGRAM_RTT_CHECKS accepts at most one scenario id; got 2");
});

it("continues the selected scenario with the leased primary participant", () => {
  const probe = testing.createRoundTripProbe(
    testing.resolveRttOptions({
      OPENCLAW_NPM_TELEGRAM_RTT_SAMPLES: "7",
      OPENCLAW_NPM_TELEGRAM_RTT_TIMEOUT_MS: "45000",
      OPENCLAW_NPM_TELEGRAM_RTT_MAX_FAILURES: "2",
      OPENCLAW_NPM_TELEGRAM_RTT_CHECKS: "channel-canary",
    }),
  );

  expect(probe).toMatchObject({
    scenarioId: "channel-canary",
    count: 7,
    timeoutMs: 45_000,
    maxFailures: 2,
    markerPrefix: "QA-TELEGRAM-RTT",
    textPrefix: "@openclaw Telegram RTT check. Reply exactly: ",
    chainReplies: true,
    input: { fromScenario: true, senderId: "primary" },
  });
});

it.each([
  [
    "keeps focused non-RTT selections unchanged",
    ["telegram-status-command"],
    ["telegram-status-command"],
  ],
  [
    "does not duplicate an already selected RTT canary",
    ["telegram-status-command", "channel-canary"],
    ["channel-canary", "telegram-status-command"],
  ],
] as const)("%s", (_name, requested, expected) => {
  const options = testing.resolveRttOptions({}, requested);

  expect(testing.prioritizeRoundTripProbeScenario(requested, options)).toEqual(expected);
});

it("projects current config for historical package 2026.7.2-beta.3", () => {
  const mutateConfig = testing.resolvePackageConfigMutation({
    OPENCLAW_NPM_TELEGRAM_PACKAGE_VERSION: "2026.7.2-beta.3",
  });
  const defaults = {
    workspace: "/tmp/qa",
    models: { "openai/gpt-5.6-luna": { alias: "qa", agentRuntime: { id: "openclaw" } } },
  };
  const memory = { backend: "builtin", citations: "off", qmd: { command: "qmd" } };
  const config = {
    agents: {
      defaults: {
        ...structuredClone(defaults),
        modelPolicy: { allow: ["openai/gpt-5.6-luna"] },
      },
      entries: { qa: { model: "mock-openai/qa" } },
    },
    memory: { ...structuredClone(memory), search: { enabled: false } },
    plugins: { enabled: true },
  } as Parameters<NonNullable<typeof mutateConfig>>[0];

  expect(mutateConfig?.(config)).toEqual({
    agents: {
      defaults,
      list: [{ id: "qa", model: "mock-openai/qa" }],
    },
    memory,
    plugins: config.plugins,
  });
  expect(config.agents).toHaveProperty("entries.qa");
  expect(config.memory).toHaveProperty("search.enabled", false);
});

it.each(["2026.7.2", "main"])(
  "leaves current or nonexact package version %s unchanged",
  (packageVersion) => {
    expect(
      testing.resolvePackageConfigMutation({
        OPENCLAW_NPM_TELEGRAM_PACKAGE_VERSION: packageVersion,
      }),
    ).toBeUndefined();
  },
);

it.each([
  ["passes when every scenario passes", "", true],
  ["does not read missing summaries when failures are allowed", "1", false],
] as const)("%s", async (_name, allowFailures, hasSummary) => {
  const summaryPath = path.join(mkTempRoot(), "qa-suite-summary.json");
  if (hasSummary) {
    writeFixture(path.dirname(summaryPath), path.basename(summaryPath), {
      run: { status: "completed" },
      scenarios: [{ status: "pass" }],
    });
  }

  await expect(
    testing.shouldFailPackageTelegramRun(
      { summaryPath },
      { OPENCLAW_NPM_TELEGRAM_ALLOW_FAILURES: allowFailures },
    ),
  ).resolves.toBe(false);
});

const scenarioPath = "qa/scenarios/channels/telegram-repeated-command-authorization.yaml";
const trusted = readFileSync(path.join(repoRoot, scenarioPath), "utf8");
const silent = "              - waitForNoOutbound:\n                  quietMs: 3000\n";
const explicit =
  "              - waitForOutbound:\n" +
  "                  conversation: { id: telegram-command-room, kind: channel }\n" +
  "                  textIncludes: You are not authorized to use this command.\n" +
  "                  timeoutMs: 60000\n";
const read = (file: string) => readFileSync(file, "utf8");
const gitIdentity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
const resolver = path.join(
  repoRoot,
  "scripts/e2e/lib/npm-telegram-live/resolve-target-scenarios.mts",
);

function resolveFixture(source: string, selectedSha?: string) {
  const { sha, qualify } = frozenSource({ [scenarioPath]: source });
  return { sha, env: qualify(selectedSha) };
}

function captureSuiteMounts(overlay?: string) {
  const { result, runs } = captureDocker({ OPENCLAW_NPM_TELEGRAM_COMMAND_SCENARIO: overlay ?? "" });
  assert.equal(result.status, 0, result.stderr);
  return runs[2]!;
}

it("mounts a source-qualified trusted denial action without changing restored command proof", () => {
  const { sha, env } = resolveFixture(
    trusted.replace(silent, explicit).replace("title:", "# target-only-untrusted-content\ntitle:"),
  );
  const overlay = env.OPENCLAW_NPM_TELEGRAM_COMMAND_SCENARIO;
  assert.ok(overlay);
  const actual = read(overlay);
  expect(actual).toContain(`# Frozen package source ${sha}: explicit authorization denial.`);
  expect(actual).not.toContain("target-only-untrusted-content");
  expect(YAML.parse(actual)).toEqual(YAML.parse(trusted.replace(silent, explicit)));
  expect(env.OPENCLAW_NPM_TELEGRAM_OMIT_DEFAULT_SCENARIOS).not.toContain(
    "telegram-repeated-command-authorization",
  );
  const mounts = captureSuiteMounts(overlay);
  const baseIndex = mounts.indexOf(`${repoRoot}/qa/scenarios:/app/qa/scenarios:ro`);
  expect(baseIndex).toBeGreaterThan(0);
  expect(mounts.indexOf(`${overlay}:/app/${scenarioPath}:ro`)).toBeGreaterThan(baseIndex);
});

it("keeps current silent denial on the normal trusted scenario mount", () => {
  const { env } = resolveFixture(trusted);
  expect(env.OPENCLAW_NPM_TELEGRAM_COMMAND_SCENARIO).toBeUndefined();
  expect(captureSuiteMounts().filter((arg) => arg.includes(scenarioPath))).toEqual([]);
});

it("uses a measured context list for frozen help-only targets without enabling omissions", () => {
  const contextPath = "qa/scenarios/channels/telegram-context-command.yaml";
  const reportPath = "src/auto-reply/reply/commands-context-report.ts";
  const currentScenario = read(path.join(repoRoot, contextPath));
  const currentReport = read(path.join(repoRoot, reportPath));
  const olderReport = currentReport.replace(
    'if (sub === "help") {',
    'if (!sub || sub === "help") {',
  );
  const { sha, qualify } = frozenSource({
    [reportPath]: olderReport,
    [contextPath]: "target-only-untrusted-content",
    [scenarioPath]: trusted.replace(silent, explicit),
  });
  const env = qualify(sha, false);
  expect(env.OPENCLAW_NPM_TELEGRAM_COMMAND_SCENARIO).toBeUndefined();
  expect(env.OPENCLAW_NPM_TELEGRAM_OMIT_DEFAULT_SCENARIOS).toBeUndefined();
  const overlay = env.OPENCLAW_NPM_TELEGRAM_CONTEXT_SCENARIO;
  assert.ok(overlay);
  const legacyScenario = read(overlay);
  expect(legacyScenario).toContain(sha);
  expect(legacyScenario).not.toContain("target-only-untrusted-content");
  expect(YAML.parse(legacyScenario).scenario.execution.config).toEqual({
    commandText: "/context list",
    replyMarker: "Context breakdown",
    expectedDetails: "System prompt (",
  });
  expect(YAML.parse(currentScenario).scenario.execution.config).toEqual({
    commandText: "/context",
    replyMarker: "Prompt budget",
    expectedDetails: "/context list",
  });
  const current = frozenSource({ [reportPath]: currentReport });
  expect(current.qualify(current.sha, false)).toEqual({});
  const { runs, result } = captureDocker({ OPENCLAW_NPM_TELEGRAM_CONTEXT_SCENARIO: overlay });
  expect(result.status, result.stderr).toBe(0);
  const base = runs[2]!.indexOf(`${repoRoot}/qa/scenarios:/app/qa/scenarios:ro`);
  expect(base).toBeGreaterThan(0);
  expect(runs[2]!.indexOf(`${overlay}:/app/${contextPath}:ro`)).toBeGreaterThan(base);
});

it("refuses unknown source contracts and mismatched selected source identities", () => {
  expect(() => resolveFixture(trusted.replace(silent, ""))).toThrow();
  expect(() => resolveFixture(trusted.replace(silent, explicit), "0".repeat(40))).toThrow();
  expect(() => captureSuiteMounts("/missing/frozen-scenario.yaml")).toThrow();
});

const scenario = "telegram-published-upgrade-bindings";
const published = "openclaw@2026.9.6";
const candidatePath = "/package-under-test/candidate.tgz";
function upgradeFixture() {
  const root = tempDirs.make("openclaw-telegram-upgrade-");
  const candidate = path.join(root, "candidate.tgz");
  writeFileSync(candidate, "package fixture");
  const executable = (name: string, source: string) =>
    writeFileSync(path.join(root, name), source, { mode: 0o755 });
  const run = (env: NodeJS.ProcessEnv, args = [DOCKER_SCRIPT_PATH]) =>
    spawnSync("bash", args, {
      encoding: "utf8",
      cwd: repoRoot,
      env: {
        ...process.env,
        PATH: `${root}${path.delimiter}${process.env.PATH}`,
        OPENCLAW_NPM_TELEGRAM_PACKAGE_TGZ: candidate,
        OPENCLAW_NPM_TELEGRAM_PACKAGE_DIR: "",
        OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: "",
        OPENCLAW_NPM_TELEGRAM_PROVIDER_MODE: "mock-openai",
        OPENCLAW_NPM_TELEGRAM_PACKAGE_SPEC: published,
        ...env,
      },
    });
  return { root, candidate, executable, run };
}

it.each([false, true])("uses the published registry only for baseline install=%s", (baseline) => {
  const { executable, run } = upgradeFixture();
  const start = script.indexOf('npm_install_timeout="');
  const install = script.slice(start, script.indexOf("\ncommand -v openclaw", start));
  executable("npm", '#!/bin/bash\nprintf "%s" "$NPM_CONFIG_REGISTRY"\n');
  const result = run(
    {
      OPENCLAW_E2E_NPM_INSTALL_TIMEOUT: "0",
      OPENCLAW_NPM_TELEGRAM_INSTALL_PUBLISHED_BASELINE: baseline ? "1" : "0",
      OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_URL: "https://candidate.invalid",
      OPENCLAW_NPM_REGISTRY_UPSTREAM: "https://registry.npmjs.org",
      NPM_CONFIG_REGISTRY: "https://candidate.invalid",
    },
    [
      "-c",
      `set -euo pipefail\nsource scripts/e2e/lib/prepublish-plugin-registry.sh\ninstall_source=${published}\n${install}`,
    ],
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(baseline ? "https://registry.npmjs.org" : "https://candidate.invalid");
});

it.each([
  [`${scenario},channel-canary`, published, "must run alone"],
  [`channel-canary,\n${scenario}`, published, "must run alone"],
  [scenario, "openclaw@latest", "exact published baseline"],
  [scenario, published, "deterministic mock-openai", "live-frontier"],
])(
  "rejects invalid upgrade requests: %s",
  (scenarios, spec, message, providerMode = "mock-openai") => {
    const result = upgradeFixture().run({
      OPENCLAW_NPM_TELEGRAM_SCENARIOS: scenarios,
      OPENCLAW_NPM_TELEGRAM_PACKAGE_SPEC: spec,
      OPENCLAW_NPM_TELEGRAM_PROVIDER_MODE: providerMode,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).not.toContain("Docker");
  },
);

function captureDocker(env: NodeJS.ProcessEnv = {}) {
  const { root, candidate, executable, run } = upgradeFixture();
  const callsPath = path.join(root, "docker.jsonl");
  executable(
    "docker",
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = args[0] === 'run' && args.includes('-i') ? fs.readFileSync(0, 'utf8') : '';
if (args[0] === 'run' && args.includes('-i') && process.env.CHECK_WRITABLE_PREFIX === '1') {
  const mount = args.find(arg => arg.endsWith(':/npm-global'));
  const mode = fs.statSync(mount.slice(0, -':/npm-global'.length)).mode & 0o007;
  if (mode !== 0o007) throw new Error('npm prefix is inaccessible to the container user: ' + mode);
}
fs.appendFileSync(process.env.DOCKER_CALLS, JSON.stringify({ args, input }) + '\\n');
if (args.includes('appuser:appuser')) process.exit(Number(process.env.OUTPUT_SETUP_EXIT_CODE || 0));
if (args.includes('ci') && args.includes('--ignore-scripts')) {
  const mount = args.find(arg => arg.endsWith(':/runtime'));
  const files = fs.readdirSync(mount.slice(0, -':/runtime'.length)).sort();
  if (files.join(',') !== 'package-lock.json,package.json') throw new Error("Unexpected runtime inputs");
  process.exit(Number(process.env.TDLIB_SETUP_EXIT_CODE || 0));
}
if (args.includes('--cidfile')) process.exit(Number(process.env.SUITE_EXIT_CODE || 0));
if (args.includes('/output')) process.exit(Number(process.env.ARTIFACT_EXIT_CODE || 0));
`,
  );
  const result = run({
    DOCKER_CALLS: callsPath,
    OPENCLAW_SKIP_DOCKER_BUILD: "1",
    OPENCLAW_NPM_TELEGRAM_COMMAND_SCENARIO: "",
    OPENCLAW_NPM_TELEGRAM_CONTEXT_SCENARIO: "",
    OPENCLAW_NPM_TELEGRAM_SCENARIOS: "",
    OPENCLAW_NPM_TELEGRAM_OUTPUT_DIR: path.join(root, "output"),
    OPENCLAW_NPM_TELEGRAM_CREDENTIAL_SOURCE: "convex",
    OPENCLAW_NPM_TELEGRAM_CREDENTIAL_ROLE: "ci",
    OPENCLAW_QA_CONVEX_SITE_URL: "https://broker.invalid",
    OPENCLAW_QA_CONVEX_SECRET_CI: "synthetic-fixture-secret",
    OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: "",
    ...env,
  });
  const calls = existsSync(callsPath)
    ? readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; input: string })
        .filter(({ args }) => args[0] === "run")
    : [];
  const runs = calls.map(({ args }) => args);
  return {
    root,
    candidate,
    result,
    containers: calls.filter(({ args }) => args.includes("-i")),
    allRuns: runs,
    runs: runs.filter((args) => !args.includes("appuser:appuser")),
  };
}

it("hands the artifact directory to the non-root suite before using it", () => {
  const { root, result, allRuns } = captureDocker();
  expect(result.status, result.stderr).toBe(0);
  const setup = allRuns[0]!;
  expect(setup).toEqual(expect.arrayContaining(["--network", "none", "--user", "0:0"]));
  expect(setup.flatMap((arg, index) => (arg === "-v" ? [setup[index + 1]] : []))).toEqual([
    `${path.join(root, "output")}:/output`,
  ]);
  expect(setup.slice(-4)).toEqual(["chown", "-h", "appuser:appuser", "/output"]);
  expect(setup.some((arg) => arg.startsWith("OPENCLAW_QA_CONVEX_SECRET_"))).toBe(false);
  expect(allRuns.find((args) => args.includes("--cidfile"))).toContain(
    `${path.join(root, "output")}:/app/.artifacts/qa-e2e/npm-telegram-live-output`,
  );
});

it("does not start the suite when the output handoff fails", () => {
  const { result, allRuns } = captureDocker({ OUTPUT_SETUP_EXIT_CODE: "23" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Could not prepare Telegram artifacts for the container user.");
  expect(allRuns.some((args) => args.includes("--cidfile"))).toBe(false);
  expect(allRuns.at(-1)).toContain("find");
});

it("stops before the package install or credentialed suite when the pinned runtime fails", () => {
  const { result, allRuns } = captureDocker({ TDLIB_SETUP_EXIT_CODE: "19" });
  expect(result.status).toBe(19);
  expect(allRuns.some((args) => args.includes("--cidfile") || args.includes("-i"))).toBe(false);
  expect(allRuns.at(-1)).toContain("find");
});

it("makes the disposable npm prefix writable to the container user", () => {
  const { result } = captureDocker({ CHECK_WRITABLE_PREFIX: "1" });
  expect(result.status, result.stderr).toBe(0);
});

it.each([false, true])("isolates install and runtime credentials (upgrade=%s)", (upgrade) => {
  const { root, candidate, result, runs } = captureDocker({
    OPENCLAW_NPM_TELEGRAM_SCENARIOS: upgrade ? scenario : "",
    OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: upgrade ? "1" : "",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(runs).toEqual([
    expect.arrayContaining([
      "npm",
      "ci",
      "--include=optional",
      "--ignore-scripts",
      "--user",
      "--workdir",
      "/runtime",
    ]),
    expect.arrayContaining([
      `OPENCLAW_NPM_TELEGRAM_INSTALL_SOURCE=${upgrade ? published : candidatePath}`,
      `OPENCLAW_NPM_TELEGRAM_INSTALL_PUBLISHED_BASELINE=${upgrade ? "1" : "0"}`,
    ]),
    expect.arrayContaining([
      "OPENCLAW_QA_CONVEX_SECRET_CI",
      `OPENCLAW_NPM_TELEGRAM_UPGRADE_CANDIDATE=${upgrade ? candidatePath : ""}`,
      "TMPDIR=/tmp",
      "OPENCLAW_NPM_TELEGRAM_OUTPUT_DIR=.artifacts/qa-e2e/npm-telegram-live-output",
      `${path.join(root, "output")}:/app/.artifacts/qa-e2e/npm-telegram-live-output`,
      `${repoRoot}/node_modules:/trusted-harness/node_modules:ro`,
    ]),
    expect.arrayContaining([
      "--network",
      "none",
      `${path.join(root, "output")}:/output`,
      "find",
      "-P",
      "/output",
      "/npm-global",
      "-exec",
      "chown",
      "-h",
    ]),
  ]);
  const [runtime, install, suite, cleanup] = runs;
  const runtimeMount = runtime!.find((arg) => arg.endsWith(":/runtime"))!;
  expect(runtimeMount).toBeDefined();
  const runtimeRoot = runtimeMount.slice(0, -":/runtime".length);
  expect(runtime!.filter((arg) => arg === "-v")).toHaveLength(1);
  expect(runtime!.filter((arg) => arg.startsWith("OPENCLAW_"))).toEqual([
    "OPENCLAW_NO_AUTO_UPDATE=1",
  ]);
  expect(runtime!.filter((_, i) => runtime![i - 1] === "-e").toSorted()).toEqual([
    "HOME=/tmp",
    "OPENCLAW_NO_AUTO_UPDATE=1",
  ]);
  expect(runtime!.some((arg) => arg.startsWith("--env"))).toBe(false);
  expect(suite).toContain(`${runtimeRoot}:/app/.agents/skills/telegram-e2e-userbot/runtime:ro`);
  expect(existsSync(runtimeRoot)).toBe(false);
  const npmPrefixMount = install!.find((arg) => arg.endsWith(":/npm-global"));
  expect(npmPrefixMount).toBeTruthy();
  expect(cleanup).toContain(npmPrefixMount);
  expect(existsSync(npmPrefixMount!.slice(0, -":/npm-global".length))).toBe(false);
  expect(install?.some((arg) => arg.startsWith("OPENCLAW_QA_CONVEX_SECRET_"))).toBe(false);
  expect(cleanup?.some((arg) => arg.startsWith("OPENCLAW_QA_CONVEX_SECRET_"))).toBe(false);
  expect(suite?.includes(`${candidate}:${candidatePath}:ro`)).toBe(upgrade);
  expect(install?.includes("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS")).toBe(false);
  expect(suite?.includes("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS")).toBe(upgrade);
  const harness = suite!.find((arg) => arg.endsWith(":/app/package.json:ro"));
  expect(harness).toBeDefined();
  expect(suite).toContain(
    harness!.replace(
      ":/app/package.json:ro",
      ":/app/extensions/qa-lab/node_modules/openclaw/package.json:ro",
    ),
  );
  expect(suite?.some((arg) => arg.startsWith(`${repoRoot}:/app`))).toBe(false);
  expect(readFileSync(path.join(root, "output/run-metadata.txt"), "utf8")).toBe(
    "schema=1\nexit_code=0\nlive_output=job_log\n",
  );
});

it.each([0, 7])("reports artifact handoff failure without masking suite exit %s", (suiteExit) => {
  const { root, result } = captureDocker({
    SUITE_EXIT_CODE: String(suiteExit),
    ARTIFACT_EXIT_CODE: "23",
  });
  const expectedExit = suiteExit || 1;
  expect(result.status, result.stderr).toBe(expectedExit);
  expect(result.stderr).toContain(
    "Could not return Telegram artifacts and npm prefix to the host user.",
  );
  expect(readFileSync(path.join(root, "output/run-metadata.txt"), "utf8")).toContain(
    `exit_code=${expectedExit}\n`,
  );
});

it("loads tool validation from the mounted Telegram source harness", () => {
  const { result, runs } = captureDocker();
  expect(result.status, result.stderr).toBe(0);
  const mountedRoot = mkTempRoot();
  writeFixture(mountedRoot, "package.json", { type: "module" });
  const mounts = runs[2]!.flatMap((arg, index, args) =>
    arg === "-v" ? [args[index + 1]!.split(":")] : [],
  );
  for (const [source, target] of mounts) {
    if (
      source &&
      target &&
      target !== "/app/package.json" &&
      path.posix.dirname(target) === "/app" &&
      [".mjs", ".json"].includes(path.posix.extname(target))
    ) {
      cpSync(source, path.join(mountedRoot, path.posix.basename(target)));
    }
    if (target === "/app/packages") {
      for (const name of ["llm-core", "normalization-core"]) {
        const packageRoot = path.join(mountedRoot, "packages", name);
        cpSync(path.join(source!, name, "src"), path.join(packageRoot, "src"), { recursive: true });
        cpSync(path.join(source!, name, "package.json"), path.join(packageRoot, "package.json"));
      }
    }
  }
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(mountedRoot, "node_modules"),
    "junction",
  );
  const loaded = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
import { validateToolArguments } from "./packages/llm-core/src/validation.ts";
const tool = {
  name: "count",
  parameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
};
assert.deepEqual(validateToolArguments(tool, { name: "count", arguments: { count: "2" } }), { count: 2 });`,
    ],
    { cwd: mountedRoot, encoding: "utf8", timeout: 30_000 },
  );
  expect(loaded.status, loaded.stderr).toBe(0);
});
