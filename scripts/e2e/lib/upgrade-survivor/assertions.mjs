import assertStrict from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertServingUpdate } from "../../../../extensions/qa-lab/update-oracle.ts";
import {
  readSqliteTranscriptPayload,
  sqliteTranscriptPayloadColumns,
} from "../../../lib/sqlite-transcript-payload.mjs";
import {
  assertCompletedUpdate,
  assertTerminalUpdateReceipt,
} from "../../../lib/update-receipt.mjs";
import {
  UPGRADE_SURVIVOR_ASSERTION_SCENARIOS,
  usesCronOwnerAtBaseline,
  usesStructuredToolSearchAtBaseline,
} from "../../../lib/upgrade-survivor-policy.mjs";
import {
  inspectNpmPackageTarball,
  validatePrepublishPluginRegistryArtifact,
} from "../../../prepublish-plugin-registry-artifact.mjs";
import { readPositiveIntEnvWithEmptyFallback } from "../env-limits.mjs";
import { assert, readJson, write, writeJson } from "../fixtures/common.mjs";
import { readPluginInstallIndex } from "../plugin-index-sqlite.mjs";
import { recordSuccessfulUpdateCheck } from "./diagnostics.mjs";
import {
  assertExecApprovalPolicySurvived,
  seedLegacyExecApprovalPolicy,
} from "./exec-approval-fixture.mjs";
import { readDatabase } from "./observations.mjs";
import { captureSessionArchives, readSessionArchiveBytes } from "./session-archive-proof.mjs";
import * as sessionSourceFixture from "./session-source-fixture.mjs";
import {
  assertUpgradeVolumeMigrated,
  measureVolumeDoctorBudget,
  seedPublishedCronJobs,
  seedUpgradeVolume,
} from "./sqlite-volume.mjs";

const command = process.argv[2];
const legacyOperator =
  process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO === "legacy-operator-state" ||
  command?.includes("legacy-operator")
    ? await import("./legacy-operator-state.mjs")
    : undefined;
const SCENARIOS = new Set(UPGRADE_SURVIVOR_ASSERTION_SCENARIOS);
const PERSONA_FILES = new Map([
  ["BOOTSTRAP.md", "# Existing Bootstrap\n\nDo not overwrite me during update.\n"],
  ["SOUL.md", "# Existing Soul\n\nKeep this voice intact.\n"],
  ["USER.md", "# Existing User\n\nPrefers survivor tests.\n"],
  ["MEMORY.md", "# Existing Memory\n\nUpgrade reports came from real users.\n"],
]);

const LEGACY_SESSION_MAIN_ID = "upgrade-main-session";
const LEGACY_SESSION_DIRECT_ID = "upgrade-direct-session";
const LEGACY_SESSION_GROUP_ID = "upgrade-group-session";
const LEGACY_CHILD_KEY = "agent:main:subagent:upgrade-policy-child";
const LEGACY_ACP_META = {
  backend: "acpx",
  agent: "codex",
  runtimeSessionName: "upgrade-acp-session",
  identity: {
    state: "resolved",
    acpxRecordId: "upgrade-acpx-record",
    acpxSessionId: "upgrade-acpx-session",
    agentSessionId: "upgrade-agent-session",
    source: "ensure",
    lastUpdatedAt: 1710000000000,
  },
  mode: "persistent",
  runtimeOptions: { model: "gpt-5.5", runtimeMode: "plan", thinking: "low" },
  state: "idle",
  lastActivityAt: 1710000000000,
};
const PLUGIN_DECLARED_SURFACE_GROUPS = [
  "channels",
  "providers",
  "tools",
  "contracts",
  "hooks",
  "mcpServers",
  "cliCommands",
  "cliBackends",
  "skills",
  "dangerousConfigFlags",
];

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function readUpdateJson(file) {
  const raw = fs.readFileSync(file, "utf8");
  const jsonStart = raw.indexOf("{");
  assert(jsonStart !== -1, "update reported no JSON result");
  return JSON.parse(raw.slice(jsonStart));
}

function isCapabilityConsentReason(value) {
  return typeof value === "string" && value.includes("requires capability consent");
}

function resolveHomePath(value) {
  if (typeof value !== "string" || value.length === 0) {
    return "";
  }
  if (value === "~") {
    return process.env.HOME || value;
  }
  if (value.startsWith("~/")) {
    return path.join(process.env.HOME || "", value.slice(2));
  }
  return value;
}

function isPathInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isPathInsideManagedNpmProjectPackageRoot(params) {
  const relative = path.relative(path.join(params.stateDir, "npm", "projects"), params.installPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  const segments = relative.split(path.sep);
  const packageSegments = params.packageName.split("/");
  return (
    segments.length === 2 + packageSegments.length &&
    Boolean(segments[0]) &&
    segments[1] === "node_modules" &&
    packageSegments.every((segment, index) => segments[index + 2] === segment)
  );
}

function seedLegacySessionMetadata(stateDir) {
  const legacySessionsDir = path.join(stateDir, "agents", "main", "sessions");
  const baseUpdatedAt = Date.now() - 24 * 60 * 60 * 1000;
  const entry = (sessionId, offset) => ({
    sessionId,
    sessionFile: path.join(legacySessionsDir, `${sessionId}.jsonl`),
    modelProvider: "openai",
    model: "gpt-5.5",
    updatedAt: baseUpdatedAt + offset,
  });
  const sessions = {
    "agent:main:main": {
      ...entry(LEGACY_SESSION_MAIN_ID, 0),
      skillsSnapshot: {
        prompt: "legacy prompt survives as metadata",
        resolvedSkills: [
          {
            name: "legacy-heavy-skill-cache",
            filePath: "/tmp/openclaw-old-package/skills/legacy-heavy-skill-cache/SKILL.md",
          },
        ],
      },
    },
    "agent:main:+15551234567": entry(LEGACY_SESSION_DIRECT_ID, 100),
    "agent:main:slack:channel:cupgrade": {
      ...entry(LEGACY_SESSION_GROUP_ID, 200),
      lastChannel: "slack",
      lastTo: "CUPGRADE",
      ...(getScenario() === "acpx-openclaw-tools-bridge" ? { acp: LEGACY_ACP_META } : {}),
    },
    [LEGACY_CHILD_KEY]: {
      ...entry("upgrade-policy-child", 300),
      spawnedBy: "agent:main:main",
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["message"],
    },
  };
  writeJson(path.join(legacySessionsDir, "sessions.json"), sessions);
  for (const { sessionId, sessionFile } of Object.values(sessions)) {
    write(sessionFile, `${JSON.stringify({ type: "session", id: sessionId })}\n`);
  }
}

function seedLegacyMeetingTranscripts(stateDir) {
  const sessionDir = path.join(stateDir, "transcripts", "2026-07-01", "design-review");
  const session = {
    sessionId: "design-review",
    title: "Design review",
    source: { providerId: "manual-transcript" },
    startedAt: "2026-07-01T10:00:00.000Z",
    stoppedAt: "2026-07-01T10:30:00.000Z",
  };
  writeJson(path.join(sessionDir, "metadata.json"), session);
  write(
    path.join(sessionDir, "transcript.jsonl"),
    [
      JSON.stringify({
        id: "legacy-u-1",
        sessionId: session.sessionId,
        speaker: { label: "Alex" },
        text: "First shipped transcript line",
        final: true,
      }),
      JSON.stringify({
        id: "legacy-u-2",
        sessionId: session.sessionId,
        speaker: { label: "Sam" },
        text: "Second shipped transcript line",
        final: true,
      }),
    ].join("\n") + "\n",
  );
  const summary = {
    sessionId: session.sessionId,
    title: session.title,
    generatedAt: "2026-07-01T10:31:00.000Z",
    overview: "First shipped transcript line. Second shipped transcript line.",
    transcript: ["Alex: First shipped transcript line", "Sam: Second shipped transcript line"],
    decisions: [],
    actionItems: [],
    risks: [],
    utteranceCount: 2,
  };
  writeJson(path.join(sessionDir, "summary.json"), summary);
  write(path.join(sessionDir, "summary.md"), "# Design review\n\nShipped transcript summary.\n");
}

async function seedLegacyCronScheduledAuthority(stateDir, packageRoot) {
  const createdAtMs = Date.parse("2026-07-01T10:00:00.000Z");
  const anchorMs = Date.now();
  const base = {
    enabled: true,
    createdAtMs,
    updatedAtMs: createdAtMs,
    schedule: { kind: "every", everyMs: 86_400_000, anchorMs },
    sessionTarget: "isolated",
    wakeMode: "now",
    delivery: { mode: "none" },
    state: { nextRunAtMs: anchorMs + 86_400_000 },
  };
  const jobs = [
    {
      ...base,
      id: "cron-pre-cap",
      name: "Pre-cap agent job",
      payload: { kind: "agentTurn", message: "pre-cap" },
    },
    {
      ...base,
      id: "cron-ownerless-cap",
      name: "Ownerless capped job",
      payload: { kind: "agentTurn", message: "ownerless", toolsAllow: ["write"] },
    },
    {
      ...base,
      id: "cron-owner-session",
      name: "Persisted owner session",
      owner: {
        agentId: "main",
        sessionKey: "agent:main:discord:group:ops",
      },
      payload: { kind: "agentTurn", message: "owned", toolsAllow: ["write"] },
    },
    {
      ...base,
      id: "cron-encoded-account",
      name: "Encoded owner account",
      owner: {
        agentId: "main",
        sessionKey: "agent:main:discord:personal:direct:user-1",
      },
      payload: { kind: "agentTurn", message: "encoded", toolsAllow: ["write"] },
    },
    {
      ...base,
      id: "cron-agent-mismatch",
      name: "Mismatched owner agent",
      owner: {
        agentId: "other",
        sessionKey: "agent:main:discord:work:direct:user-2",
      },
      payload: { kind: "agentTurn", message: "mismatch", toolsAllow: ["write"] },
    },
    {
      ...base,
      id: "cron-paused-one-shot",
      name: "Paused one-shot reminder",
      enabled: false,
      deleteAfterRun: false,
      schedule: { kind: "at", at: "2026-07-02T10:00:00.000Z" },
      payload: { kind: "agentTurn", message: "paused reminder" },
      state: {},
    },
  ];
  if (!usesCronOwnerAtBaseline(requireEnv("OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION"))) {
    for (const job of jobs) {
      delete job.owner;
    }
  }
  const saved = await seedPublishedCronJobs(stateDir, packageRoot, jobs);
  assertStrict.deepEqual(saved, jobs, "published cron authority fixture round-trip changed");
}

function getScenario() {
  const scenario = process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO || "base";
  assert(SCENARIOS.has(scenario), `unknown upgrade survivor scenario: ${scenario}`);
  return scenario;
}

function getConfig() {
  return readJson(requireEnv("OPENCLAW_CONFIG_PATH"));
}

function getCoverage() {
  const file = process.env.OPENCLAW_UPGRADE_SURVIVOR_CONFIG_COVERAGE_JSON;
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  return readJson(file);
}

function acceptsIntent(coverage, id) {
  if (!coverage) {
    return true;
  }
  return Array.isArray(coverage.acceptedIntents) && coverage.acceptedIntents.includes(id);
}

function runtimeDependencyFixtures(stateDir, versioned) {
  const version = versioned ? requireEnv("OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION") : undefined;
  const plugins = versioned
    ? ["discord", "feishu", "telegram", "whatsapp"]
    : ["discord", "telegram", "whatsapp"];
  return plugins.map((plugin) => {
    const root = path.join(
      stateDir,
      "plugin-runtime-deps",
      versioned ? `openclaw-${version}-${plugin}` : plugin,
    );
    return {
      stampPath: path.join(root, ".openclaw-runtime-deps-stamp.json"),
      stamp: { ...(versioned ? { packageVersion: version } : { version: 0 }), plugin, stale: true },
      sentinel: path.join(
        root,
        ...(versioned ? [] : [".openclaw-runtime-deps-copy-stale"]),
        "node_modules",
        "stale-sentinel",
        "package.json",
      ),
    };
  });
}

function assertRuntimeDependenciesSurvived(stateDir, versioned) {
  for (const { sentinel } of runtimeDependencyFixtures(stateDir, versioned)) {
    assertStrict.deepEqual(
      readJson(sentinel),
      { name: "stale-sentinel", version: "0.0.0" },
      `${versioned ? "versioned shared runtime cache" : "shared plugin runtime cache"} changed during update/doctor: ${sentinel}`,
    );
  }
}

async function seedState(packageRoot) {
  const stateDir = requireEnv("OPENCLAW_STATE_DIR");
  const workspace = requireEnv("OPENCLAW_TEST_WORKSPACE_DIR");
  const scenario = getScenario();
  if (scenario === "legacy-operator-state") {
    return;
  }

  write(
    path.join(workspace, "IDENTITY.md"),
    "# Upgrade Survivor\n\nThis workspace must survive package update and doctor repair.\n",
  );
  if (scenario === "bootstrap-persona") {
    for (const [fileName, contents] of PERSONA_FILES) {
      write(path.join(workspace, fileName), contents);
    }
  }
  writeJson(path.join(workspace, "openclaw-workspace-state.json"), {
    version: 1,
    setupCompletedAt: "2026-04-01T00:00:00.000Z",
  });
  if (scenario === "watchos-direct-node" || scenario === "mobile-pairing-reconnect") {
    return;
  }
  writeJson(path.join(stateDir, "agents", "main", "sessions", "legacy-session.json"), {
    id: "legacy-session",
    agentId: "main",
    title: "Existing user session",
  });
  if (scenario === "acpx-openclaw-tools-bridge") {
    writeJson(path.join(workspace, "state/my-job/cursor.json"), { lastProcessed: 41 });
    const id = "agent:main:acp:retained";
    writeJson(path.join(workspace, "state/sessions", `${encodeURIComponent(id)}.json`), {
      schema: "acpx.session.v1",
      acpx_record_id: id,
      acp_session_id: "retained",
      name: id,
      agent_command: "fixture",
      cwd: workspace,
      created_at: "2026-09-01T00:00:00Z",
      last_used_at: "2026-09-01T00:00:00Z",
      last_seq: 0,
      messages: [],
      updated_at: "2026-09-01T00:00:00Z",
    });
  }
  seedLegacySessionMetadata(stateDir);
  sessionSourceFixture.recordLegacySessionSources(stateDir);
  seedLegacyExecApprovalPolicy(stateDir);
  if (scenario === "meeting-transcripts-sqlite") {
    seedLegacyMeetingTranscripts(stateDir);
  }
  if (scenario === "cron-scheduled-authority") {
    await seedLegacyCronScheduledAuthority(stateDir, packageRoot);
  }
  if (scenario === "auth-profile-v2026-7-2-beta-5") {
    const fixture = readJson(
      path.join(
        process.cwd(),
        "scripts/e2e/lib/upgrade-survivor/fixtures/auth-profile-v2026.7.2-beta.5.json",
      ),
    );
    assert(fixture.sourceTag === "v2026.7.2-beta.5", "auth profile fixture tag drifted");
    assert(fixture.sourceCommit === "34aefcf2fefa", "auth profile fixture commit drifted");
    assert(fixture.agentSchemaVersion === 15, "auth profile fixture schema drifted");
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    writeJson(path.join(agentDir, "auth-profiles.json"), fixture.authProfiles);
    writeJson(path.join(agentDir, "auth-state.json"), fixture.authState);
    writeJson(path.join(agentDir, "auth.json"), fixture.legacyAuth);
    writeJson(path.join(stateDir, "credentials", "oauth.json"), fixture.legacyOAuth);
  }

  for (const versioned of scenario === "versioned-runtime-deps" ? [false, true] : [false]) {
    for (const fixture of runtimeDependencyFixtures(stateDir, versioned)) {
      writeJson(fixture.stampPath, fixture.stamp);
      writeJson(fixture.sentinel, { name: "stale-sentinel", version: "0.0.0" });
    }
  }

  writeJson(path.join(stateDir, "survivor-baseline.json"), {
    agents: ["main", "ops"],
    discordGuild: "222222222222222222",
    discordChannel: "333333333333333333",
    telegramGroup: "-1001234567890",
    whatsappGroup: "120363000000000000@g.us",
    workspaceIdentity: path.join(workspace, "IDENTITY.md"),
    scenario,
  });
}

function assertConfigSurvived() {
  const config = getConfig();
  const coverage = getCoverage();
  const scenario = getScenario();
  if (scenario === "legacy-operator-state") {
    legacyOperator.assertLegacyOperatorConfig(
      process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival",
    );
    return;
  }
  if (scenario === "meeting-transcripts-sqlite") {
    return;
  }

  if (acceptsIntent(coverage, "update")) {
    const expectedChannel =
      process.env.OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL ||
      (scenario === "prerelease-plugin-registry" ? "beta" : "stable");
    assert(
      expectedChannel === "stable" || expectedChannel === "beta",
      "upgrade survivor update channel was invalid",
    );
    assert(config.update?.channel === expectedChannel, "update.channel was not preserved");
  }
  if (acceptsIntent(coverage, "gateway")) {
    const expectedAuthMode = scenario === "mobile-pairing-reconnect" ? "password" : "token";
    assert(config.gateway?.auth?.mode === expectedAuthMode, "gateway auth mode was not preserved");
  }

  if (acceptsIntent(coverage, "models")) {
    assert(config.models?.providers?.openai, "OpenAI model provider missing");
  }
  for (const [providerId, api, baseUrl, keyEnv] of [
    ["anthropic", "anthropic-messages", "https://api.anthropic.com", "ANTHROPIC_API_KEY"],
    [
      "google",
      "google-generative-ai",
      "https://generativelanguage.googleapis.com/v1beta",
      "GEMINI_API_KEY",
    ],
  ]) {
    if (!coverage || !acceptsIntent(coverage, `models-${providerId}`)) {
      continue;
    }
    const provider = config.models?.providers?.[providerId];
    assert(provider, `${providerId} model provider missing`);
    assert(provider.api === api, `${providerId} model provider API changed`);
    assert(provider.baseUrl === baseUrl, `${providerId} model provider URL changed`);
    assert(
      provider.apiKey?.source === "env" &&
        provider.apiKey.provider === "default" &&
        provider.apiKey.id === keyEnv,
      `${providerId} model provider env credential reference changed`,
    );
  }

  if (coverage && acceptsIntent(coverage, "tool-search")) {
    const toolSearch = config.tools?.toolSearch;
    const legacyBaseline =
      process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE === "baseline" &&
      !usesStructuredToolSearchAtBaseline(coverage.baselineVersion);
    assert(
      toolSearch?.mode === (legacyBaseline ? "code" : "tools"),
      "Tool Search mode was not preserved or migrated",
    );
    assert(toolSearch.enabled !== false, "Tool Search was disabled during migration");
    if (legacyBaseline) {
      assert(toolSearch.codeTimeoutMs === 5000, "Tool Search legacy timeout specimen changed");
    } else {
      assert(
        !Object.hasOwn(toolSearch, "codeTimeoutMs"),
        "Tool Search legacy timeout was not removed",
      );
    }
  }

  if (coverage && acceptsIntent(coverage, "workspace-only-read")) {
    assert(config.tools?.fs?.workspaceOnly === true, "Update dropped workspace-only file access");
  }

  if (coverage && acceptsIntent(coverage, "skill-library-split")) {
    const baseline = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE === "baseline";
    const mode = process.env.OPENCLAW_FROZEN_UPGRADE_SURVIVOR_SKILL_LIBRARY_MODE ?? "current";
    assert(mode === "current" || mode === "preserve", "Unknown skill library migration contract");
    const alreadySplit = coverage.baselineSkillLibraryToolSplit === true;
    const preserve = baseline || alreadySplit || mode === "preserve";
    assert(
      JSON.stringify(config.tools?.allow) ===
        JSON.stringify(
          preserve ? ["read", "skill_workshop"] : ["read", "skill_workshop", "skill_library"],
        ),
      "Pre-split skill_workshop allowlist did not keep covering skill_library exactly once",
    );
    assert(
      (baseline && coverage.baselineSkillLibraryToolSplit === undefined) ||
        config.meta?.migrations?.skillLibraryToolSplit ===
          (alreadySplit || (!baseline && mode === "current") ? true : undefined),
      "Skill library split migration marker was not recorded",
    );
  }

  if (coverage && acceptsIntent(coverage, "retired-openai-image-models")) {
    const baseline = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE === "baseline";
    assertStrict.deepEqual(config.agents?.defaults?.mediaModels?.image, {
      primary: baseline ? "openai/gpt-image-1" : "openai/gpt-image-2",
      fallbacks: [
        "other/image",
        baseline ? "openai/gpt-image-1-mini@openai:work" : "openai/gpt-image-2@openai:work",
      ],
    });
  }
  if (coverage && acceptsIntent(coverage, "silent-reply-internal-retirement")) {
    const baseline = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE === "baseline";
    assertStrict.deepEqual(
      config.agents?.defaults?.silentReply,
      baseline ? { group: "allow", internal: "allow" } : { group: "allow" },
      "default silent-reply policy was not preserved or migrated",
    );
    assertStrict.deepEqual(
      config.surfaces?.discord?.silentReply,
      baseline ? { group: "disallow", internal: "disallow" } : { group: "disallow" },
      "Discord silent-reply policy was not preserved or migrated",
    );
  }

  if (acceptsIntent(coverage, "agents")) {
    const legacyAgents = config.agents?.list ?? [];
    const mainAgent =
      config.agents?.entries?.main ?? legacyAgents.find((agent) => agent?.id === "main");
    const opsAgent =
      config.agents?.entries?.ops ?? legacyAgents.find((agent) => agent?.id === "ops");
    assert(mainAgent, "main agent missing");
    assert(opsAgent, "ops agent missing");
    assert(opsAgent.fastModeDefault === true, "ops fastModeDefault changed");
  }

  if (acceptsIntent(coverage, "skills")) {
    assert(config.skills?.allowBundled?.includes("memory"), "memory skill allowlist changed");
  }

  if (coverage && acceptsIntent(coverage, "skill-workshop-settings")) {
    const workshop = config.plugins?.entries?.["skill-workshop"]?.config ?? config.skills?.workshop;
    assertStrict.deepEqual(
      { mode: workshop?.autonomous?.mode, maxSkillBytes: workshop?.maxSkillBytes },
      { mode: "off", maxSkillBytes: 8000 },
      "Skill Workshop settings changed across the update",
    );
  }

  if (acceptsIntent(coverage, "plugins")) {
    const pluginAllow = config.plugins?.allow ?? [];
    assert(pluginAllow.includes("discord"), "discord plugin allow entry missing");
    assert(pluginAllow.includes("telegram"), "telegram plugin allow entry missing");
    if (coverage && acceptsIntent(coverage, "configured-plugin-installs")) {
      assert(pluginAllow.includes("matrix"), "matrix plugin allow entry missing");
    } else {
      assert(pluginAllow.includes("whatsapp"), "whatsapp plugin allow entry missing");
    }
    if (scenario === "codex-allowlist-survival") {
      assert(pluginAllow.includes("codex"), "Codex plugin allow entry missing");
    }
    if (coverage && acceptsIntent(coverage, "feishu-channel")) {
      assert(pluginAllow.includes("feishu"), "feishu plugin allow entry missing");
    }
  }

  if (coverage && acceptsIntent(coverage, "acpx-openclaw-tools-bridge")) {
    const pluginAllow = config.plugins?.allow ?? [];
    assert(pluginAllow.includes("acpx"), "ACPX plugin allow entry missing");
    assert(config.plugins?.entries?.acpx?.enabled === true, "ACPX plugin entry changed");
    assert(
      config.plugins?.entries?.acpx?.config?.openClawToolsMcpBridge === true,
      "ACPX OpenClaw tools bridge config changed",
    );
  }

  if (coverage && acceptsIntent(coverage, "configured-plugin-installs")) {
    const pluginAllow = config.plugins?.allow ?? [];
    assert(pluginAllow.includes("discord"), "configured install discord allow entry missing");
    assert(pluginAllow.includes("telegram"), "configured install telegram allow entry missing");
    assert(pluginAllow.includes("matrix"), "configured install matrix allow entry missing");
    assert(
      config.plugins?.entries?.matrix?.enabled === true,
      "configured install matrix entry changed",
    );
  }

  if (acceptsIntent(coverage, "discord-channel")) {
    const discord = config.channels?.discord;
    assert(discord?.enabled === true, "discord enabled flag changed");
    const stage = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival";
    const discordAllowFrom =
      stage === "baseline" ? (discord.allowFrom ?? discord.dm?.allowFrom) : discord.allowFrom;
    const discordDmPolicy =
      stage === "baseline" ? (discord.dmPolicy ?? discord.dm?.policy) : discord.dmPolicy;
    if (stage !== "baseline") {
      assert(!Object.hasOwn(discord, "dm"), "legacy Discord DM config survived update");
    }
    assert(discordDmPolicy === "allowlist", "discord DM policy changed");
    assert(
      Array.isArray(discordAllowFrom) && discordAllowFrom.includes("111111111111111111"),
      "discord allowFrom changed",
    );
    assert(
      discord.guilds?.["222222222222222222"]?.channels?.["333333333333333333"]?.requireMention ===
        true,
      "discord guild channel mention policy changed",
    );
    assert(discord.threadBindings?.idleHours === 72, "discord thread binding ttl changed");
  }

  if (acceptsIntent(coverage, "telegram-channel")) {
    const telegram = config.channels?.telegram;
    assert(telegram?.enabled === true, "telegram enabled flag changed");
    assert(
      telegram.groups?.["-1001234567890"]?.requireMention === true,
      "telegram group policy changed",
    );
  }

  if (
    acceptsIntent(coverage, "whatsapp-channel") &&
    !acceptsIntent(coverage, "configured-plugin-installs")
  ) {
    const whatsapp = config.channels?.whatsapp;
    assert(whatsapp?.enabled === true, "whatsapp enabled flag changed");
    const whatsappGroup = whatsapp.groups?.["120363000000000000@g.us"];
    if (coverage) {
      assert(whatsappGroup?.requireMention === true, "whatsapp group policy changed");
    } else {
      assert(
        whatsappGroup?.systemPrompt === "Use the existing WhatsApp group prompt.",
        "whatsapp group policy changed",
      );
    }
  }

  if (scenario === "channel-post-core-restore") {
    const whatsapp = config.channels?.whatsapp;
    assert(whatsapp?.enabled === true, "post-core channel restore dropped WhatsApp");
    assert(
      whatsapp.groups?.["120363000000000000@g.us"]?.requireMention === true,
      "post-core channel restore changed WhatsApp group config",
    );
  }

  if (coverage && acceptsIntent(coverage, "configured-plugin-installs")) {
    const matrix = config.channels?.matrix;
    assert(matrix?.enabled === true, "matrix enabled flag changed");
    assert(matrix?.homeserver === "https://matrix.example.invalid", "matrix homeserver changed");
    assert(matrix?.userId === "@upgrade-survivor:matrix.example.invalid", "matrix userId changed");
    assert(
      !config.channels?.whatsapp,
      "whatsapp channel config should be absent in matrix scenario",
    );
  }

  if (coverage && acceptsIntent(coverage, "feishu-channel")) {
    const feishu = config.channels?.feishu;
    assert(feishu?.enabled === true, "feishu enabled flag changed");
    assert(feishu?.connectionMode === "webhook", "feishu connection mode changed");
    assert(feishu?.defaultAccount === "default", "feishu default account changed");
    assert(feishu?.accounts?.default?.appId === "cli_upgrade_survivor", "feishu account changed");
    assert(
      feishu.groups?.oc_upgrade_survivor?.requireMention === true,
      "feishu group mention policy changed",
    );
  }

  if (coverage && acceptsIntent(coverage, "logging")) {
    assert(
      config.logging?.file === "~/openclaw-upgrade-survivor/gateway.jsonl",
      "logging.file tilde path changed",
    );
  }
}

function readLegacyOperatorPendingDelivery(db) {
  return db
    .prepare("SELECT current_session_id, entry_json FROM session_nodes WHERE session_key = ?")
    .get("agent:ops:legacy-pending-delivery");
}

function captureLegacyOperatorPendingDelivery([stateDir, artifactRoot]) {
  const fixturePath = path.join(artifactRoot, "legacy-operator-pending-delivery.json");
  const witnessPath = path.join(artifactRoot, "legacy-operator-pending-delivery-before-start.json");
  if (!fs.existsSync(fixturePath) || fs.existsSync(witnessPath)) {
    return;
  }
  let witness;
  try {
    captureSessionArchives(stateDir, path.join(artifactRoot, "session-archives"));
    readDatabase(path.join(stateDir, "agents/ops/agent/openclaw-agent.sqlite"), (db) => {
      witness = { row: readLegacyOperatorPendingDelivery(db) };
    });
  } catch (error) {
    witness = { error: String(error) };
  }
  try {
    fs.writeFileSync(witnessPath, `${JSON.stringify(witness)}\n`, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
  }
}

function assertLegacyOperatorPendingDelivery([updateJson, updateErr, restartRoute]) {
  const stateDir = requireEnv("OPENCLAW_STATE_DIR");
  const artifactRoot = requireEnv("OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT");
  const fixture = readJson(path.join(artifactRoot, "legacy-operator-pending-delivery.json"));
  for (const file of [updateJson, updateErr]) {
    assert(
      !fs.readFileSync(file, "utf8").includes("Legacy session entry state requires migration"),
      "published update stopped on legacy pending-delivery state",
    );
  }
  let liveRow;
  let recoveredInputs = [];
  readDatabase(path.join(stateDir, "agents/ops/agent/openclaw-agent.sqlite"), (db) => {
    liveRow = readLegacyOperatorPendingDelivery(db);
    if (
      liveRow &&
      JSON.parse(liveRow.entry_json).pendingFinalDelivery?.intentId !== "legacy-pending-intent"
    ) {
      recoveredInputs = db
        .prepare(
          `SELECT ${sqliteTranscriptPayloadColumns(db)} FROM transcript_events WHERE session_id = ? ORDER BY seq`,
        )
        .all("legacy-pending-delivery")
        .map((event) => JSON.parse(readSqliteTranscriptPayload(event)).message);
    }
  });
  let row = liveRow;
  const resident = restartRoute === "resident";
  if (!resident && process.env.OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE === "auto-auth") {
    const witness = readJson(
      path.join(artifactRoot, "legacy-operator-pending-delivery-before-start.json"),
    );
    assertStrict.equal(witness.error, undefined, "pre-start legacy delivery observation failed");
    row = witness.row;
  }
  assert(row, "published update did not import legacy session into SQLite");
  assertStrict.equal(row.current_session_id, "legacy-pending-delivery");
  const entry = JSON.parse(row.entry_json);
  assertStrict.equal(entry.sessionId, "legacy-pending-delivery");
  const expectedDelivery = {
    kind: "replayable",
    text: "Saved July reply",
    createdAt: 1710000000000,
    context: { channel: "telegram", to: "synthetic-recipient" },
    intentId: "legacy-pending-intent",
  };
  if (!resident || entry.pendingFinalDelivery !== undefined) {
    assertStrict.deepEqual(entry.pendingFinalDelivery, expectedDelivery);
    assertStrict.deepEqual(
      Object.keys(entry).filter((key) => key.startsWith("pendingFinalDelivery")),
      ["pendingFinalDelivery"],
    );
  }
  const runsDir = path.join(stateDir, "session-sqlite-migration-runs");
  const archived = fs
    .readdirSync(runsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson(path.join(runsDir, name)))
    .filter((run) => run.completedAt && !run.failedAt)
    .flatMap((run) =>
      run.targets
        .filter((target) => target.validationBeforeArchive === "passed")
        .flatMap((target) => target.completedMoves),
    )
    .some(
      (move) =>
        move.kind === "legacy-store" &&
        move.sourcePath === fixture.storePath &&
        readSessionArchiveBytes(move).toString("utf8") === fixture.original,
    );
  assert(archived, "published update did not archive the original legacy session bytes");
  assert(liveRow, "startup removed the imported legacy session");
  assertStrict.equal(liveRow.current_session_id, "legacy-pending-delivery");
  const liveEntry = JSON.parse(liveRow.entry_json);
  assertStrict.equal(liveEntry.sessionId, "legacy-pending-delivery");
  assertStrict.deepEqual(
    Object.keys(liveEntry).filter(
      (key) => key.startsWith("pendingFinalDelivery") && key !== "pendingFinalDelivery",
    ),
    [],
  );
  if (liveEntry.pendingFinalDelivery?.intentId === "legacy-pending-intent") {
    assertStrict.deepEqual(liveEntry.pendingFinalDelivery, expectedDelivery);
  } else {
    assert(
      recoveredInputs.some((message) => {
        const provenance = message?.provenance;
        const text =
          typeof message?.content === "string"
            ? message.content
            : (message?.content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n");
        return (
          message?.role === "user" &&
          provenance?.kind === "internal_system" &&
          provenance.sourceTool === "main_session_restart_recovery" &&
          provenance.sourceSessionKey === "agent:ops:legacy-pending-delivery" &&
          text.includes('The interrupted final reply was captured: "Saved July reply"')
        );
      }),
      "startup replaced the legacy pending delivery without retaining its saved reply in recovery input",
    );
  }
  console.log(
    "Published updater: legacy pending delivery imported into SQLite; original JSON archived unchanged and retained or verifiably retired.",
  );
}

function assertStateSurvived() {
  const stateDir = requireEnv("OPENCLAW_STATE_DIR");
  const workspace = requireEnv("OPENCLAW_TEST_WORKSPACE_DIR");
  const scenario = getScenario();
  const stage = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival";
  if (scenario === "legacy-operator-state") {
    legacyOperator.assertLegacyOperatorConfig(stage);
    return;
  }
  assert(fs.existsSync(path.join(workspace, "IDENTITY.md")), "workspace identity file missing");
  if (scenario === "acpx-openclaw-tools-bridge") {
    assertStrict.deepEqual(readJson(path.join(workspace, "state/my-job/cursor.json")), {
      lastProcessed: 41,
    });
  }
  if (scenario === "watchos-direct-node" || scenario === "mobile-pairing-reconnect") {
    return;
  }
  assert(
    fs.existsSync(path.join(stateDir, "agents", "main", "sessions", "legacy-session.json")),
    "legacy session file missing",
  );
  if (stage !== "baseline") {
    assertSessionMetadataMigrated(stateDir, stage);
  }
  if (scenario === "meeting-transcripts-sqlite") {
    assertMeetingTranscriptsMigrated(stateDir, stage);
  }
  if (scenario === "cron-scheduled-authority") {
    assertCronScheduledAuthorityMigrated(stateDir, stage);
  }
  if (scenario === "sqlite-volume") {
    assertUpgradeVolumeMigrated(stateDir, stage);
  }
  if (scenario === "auth-profile-v2026-7-2-beta-5") {
    assertAuthProfileMigrationSurvived(stateDir, stage);
  }
  assertRuntimeDependenciesSurvived(stateDir, false);
  if (scenario === "bootstrap-persona") {
    for (const [fileName, contents] of PERSONA_FILES) {
      const actual = fs.readFileSync(path.join(workspace, fileName), "utf8");
      assert(actual === contents, `${fileName} was changed during update/doctor`);
    }
  }
  if (scenario === "stale-source-plugin-shadow") {
    const staleRoot = path.join(stateDir, "extensions", "opik-openclaw");
    assert(
      fs.existsSync(path.join(staleRoot, "src", "index.ts")),
      "source-only plugin shadow fixture missing",
    );
  }
  if (scenario === "versioned-runtime-deps") {
    assertRuntimeDependenciesSurvived(stateDir, true);
  }
}

function assertAuthProfileMigrationSurvived(stateDir, stage) {
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const fixture = readJson(
    "scripts/e2e/lib/upgrade-survivor/fixtures/auth-profile-v2026.7.2-beta.5.json",
  );
  const sources = new Map([
    [path.join(agentDir, "auth-profiles.json"), fixture.authProfiles],
    [path.join(agentDir, "auth-state.json"), fixture.authState],
    [path.join(agentDir, "auth.json"), fixture.legacyAuth],
    [path.join(stateDir, "credentials", "oauth.json"), fixture.legacyOAuth],
  ]);
  if (stage === "baseline") {
    assert(
      [...sources.keys()].every((source) => fs.existsSync(source)),
      "auth profile fixture source missing",
    );
    return;
  }
  for (const [source, contents] of sources) {
    assert(!fs.existsSync(source), `legacy auth source remained active: ${source}`);
    const prefix = `${path.basename(source)}.migrated-`;
    const archives = fs
      .readdirSync(path.dirname(source))
      .filter((entry) => entry.startsWith(prefix));
    assert(archives.length === 1, `expected one legacy auth archive for ${source}`);
    assertStrict.equal(
      fs.readFileSync(path.join(path.dirname(source), archives[0]), "utf8"),
      `${JSON.stringify(contents, null, 2)}\n`,
      `auth archive changed for ${source}`,
    );
  }
  readDatabase(path.join(stateDir, "state", "openclaw.sqlite"), (stateDatabase) => {
    const read = stateDatabase.prepare(
      "SELECT value_json FROM config_machine_state WHERE state_key = ?",
    );
    const store = JSON.parse(read.get("authProfiles.store")?.value_json ?? "null");
    const expectedProfiles = {
      ...fixture.authProfiles.profiles,
      ...Object.fromEntries(
        Object.entries(fixture.legacyAuth).map(([provider, credential]) => [
          `${provider}:default`,
          credential,
        ]),
      ),
      ...Object.fromEntries(
        Object.entries(fixture.legacyOAuth).map(([provider, credential]) => [
          `${provider}:default`,
          { type: "oauth", provider, ...credential },
        ]),
      ),
    };
    for (const [profileId, credential] of Object.entries(expectedProfiles)) {
      assertStrict.deepEqual(
        store?.profiles?.[profileId],
        credential,
        `auth profile changed: ${profileId}`,
      );
    }
    const state = JSON.parse(read.get("authProfiles.state")?.value_json ?? "null");
    assertStrict.deepEqual(state?.order, fixture.authState.order, "auth state order changed");
    assertStrict.deepEqual(
      state?.lastGood,
      fixture.authState.lastGood,
      "auth state lastGood changed",
    );
    const receipt = stateDatabase
      .prepare(
        "SELECT COUNT(*) AS count FROM migration_sources WHERE migration_kind = ? AND status = 'completed' AND removed_source = 1",
      )
      .get("auth-profile-json-to-sqlite-v2");
    assert(
      receipt?.count === 4,
      `expected four completed auth migration receipts, got ${String(receipt?.count)}`,
    );
  });
}

function assertCronScheduledAuthorityMigrated(stateDir, stage) {
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  assert(
    !fs.existsSync(path.join(stateDir, "cron", "jobs.json")),
    "retired cron fixture store exists",
  );
  if (stage === "baseline") {
    assert(fs.existsSync(databasePath), "legacy cron authority fixture missing before update");
    readDatabase(databasePath, (db) => {
      const rows = db.prepare("SELECT job_json FROM cron_jobs WHERE job_id LIKE 'cron-%'").all();
      assert(rows.length === 6, "baseline cron authority fixture row count changed");
      assert(
        rows.every((row) => JSON.parse(row.job_json).scheduledToolPolicy === undefined),
        "baseline unexpectedly authored current scheduled authority provenance",
      );
    });
    return;
  }
  readDatabase(databasePath, (db) => {
    const rows = db
      .prepare("SELECT job_id, job_json FROM cron_jobs WHERE job_id LIKE 'cron-%'")
      .all();
    const jobs = new Map(
      rows.map((row) => {
        assert(typeof row.job_id === "string", "persisted cron fixture ID must be a string");
        return [row.job_id, JSON.parse(row.job_json)];
      }),
    );
    assert(jobs.size === 6, `cron authority fixture row count changed: ${jobs.size}`);
    const paused = jobs.get("cron-paused-one-shot");
    assert(paused?.enabled === false, "paused one-shot was enabled during update");
    assert(paused?.deleteAfterRun === false, "paused one-shot retention changed during update");
    assertStrict.deepEqual(paused?.schedule, { kind: "at", at: "2026-07-02T10:00:00.000Z" });
    assertStrict.deepEqual(paused?.payload, { kind: "agentTurn", message: "paused reminder" });
    const persistedOwner = usesCronOwnerAtBaseline(
      requireEnv("OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION"),
    );
    if (persistedOwner) {
      assert(
        jobs.get("cron-encoded-account")?.scheduledToolPolicy?.ownerAccountId === "personal",
        "session-encoded account authority was not recovered",
      );
      assert(
        jobs.get("cron-encoded-account")?.owner?.accountId === "personal",
        "session-encoded account was not projected onto the owner",
      );
    } else {
      for (const job of jobs.values()) {
        assert(job.owner === undefined, "ownerless baseline unexpectedly gained an owner");
        assert(
          job.scheduledToolPolicy === undefined,
          "ownerless baseline unexpectedly gained scheduled authority",
        );
      }
    }
    for (const id of [
      "cron-pre-cap",
      "cron-ownerless-cap",
      "cron-owner-session",
      "cron-agent-mismatch",
      "cron-paused-one-shot",
    ]) {
      assert(
        jobs.get(id)?.scheduledToolPolicy === undefined,
        `ambiguous legacy job unexpectedly gained scheduled authority: ${id}`,
      );
    }
  });
}

function assertMeetingTranscriptsMigrated(stateDir, stage) {
  const legacySessionDir = path.join(stateDir, "transcripts", "2026-07-01", "design-review");
  if (stage === "baseline") {
    assert(
      fs.existsSync(path.join(legacySessionDir, "transcript.jsonl")),
      "v2026.7.1 meeting transcript fixture missing before update",
    );
    return;
  }

  assert(!fs.existsSync(legacySessionDir), "legacy meeting transcript source was not archived");
  const archiveRoot = fs
    .readdirSync(stateDir)
    .find((entry) => entry.startsWith("transcripts.migrated-"));
  assert(archiveRoot, "meeting transcript migration archive missing");
  assert(
    fs.existsSync(
      path.join(stateDir, archiveRoot, "2026-07-01", "design-review", "transcript.jsonl"),
    ),
    "archived meeting transcript JSONL missing",
  );

  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  readDatabase(databasePath, (db) => {
    const session = db
      .prepare(
        "SELECT session_id, started_at, next_utterance_seq FROM meeting_transcript_sessions WHERE session_id = ?",
      )
      .get("design-review");
    assert(session?.started_at === "2026-07-01T10:00:00.000Z", "meeting session row missing");
    assert(session?.next_utterance_seq === 2, "meeting transcript sequence head changed");
    const utterances = db
      .prepare(
        "SELECT sequence, utterance_id, text FROM meeting_transcript_utterances WHERE session_id = ? ORDER BY sequence ASC",
      )
      .all("design-review");
    assert(
      JSON.stringify(utterances) ===
        JSON.stringify([
          {
            sequence: 0,
            utterance_id: "legacy-u-1",
            text: "First shipped transcript line",
          },
          {
            sequence: 1,
            utterance_id: "legacy-u-2",
            text: "Second shipped transcript line",
          },
        ]),
      "meeting transcript utterance ordering changed",
    );
    const receipt = db
      .prepare(
        "SELECT status, removed_source, source_record_count FROM migration_sources WHERE migration_kind = ?",
      )
      .get("meeting-transcripts-files-v1");
    assert(receipt?.status === "archived", "meeting transcript migration receipt incomplete");
    assert(receipt?.removed_source === 1, "meeting transcript source removal was not recorded");
    assert(receipt?.source_record_count === 2, "meeting transcript receipt count changed");
  });
}

function assertMeetingTranscriptExport(stateDir) {
  const legacySessionDir = path.join(stateDir, "transcripts", "2026-07-01", "design-review");
  const exportedDir = execFileSync(
    "openclaw",
    ["transcripts", "path", "2026-07-01/design-review", "--dir"],
    { encoding: "utf8", env: process.env },
  ).trim();
  assert(exportedDir === legacySessionDir, "meeting transcript export path changed");
  const exportedLines = fs
    .readFileSync(path.join(exportedDir, "transcript.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert(exportedLines[0]?.id === "legacy-u-1", "first exported utterance changed");
  assert(exportedLines[1]?.id === "legacy-u-2", "second exported utterance changed");
  assert(
    fs
      .readFileSync(path.join(exportedDir, "summary.md"), "utf8")
      .includes("Shipped transcript summary"),
    "summary.md was not materialized from SQLite",
  );
}

async function assertRestartServingTurn(file) {
  assert(file, "assert-restart-serving-turn requires an output path");
  const sessionKey = "agent:main:main";
  const marker = `OPENCLAW_E2E_SURVIVOR_${randomUUID().replaceAll("-", "").toUpperCase()}`;
  const token = requireEnv("GATEWAY_AUTH_TOKEN_REF");
  const deadline = Date.now() + 120_000;
  const call = (method, params) => {
    const remainingMs = deadline - Date.now();
    assert(remainingMs > 0, "managed serving turn exceeded its two-minute budget");
    const result = spawnSync(
      "openclaw",
      [
        "gateway",
        "call",
        method,
        "--url",
        "ws://127.0.0.1:18789",
        "--token",
        token,
        "--timeout",
        String(remainingMs),
        "--json",
        "--params",
        JSON.stringify(params),
      ],
      { timeout: remainingMs, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `${method} managed serving probe failed (status ${result.status ?? "unknown"})`,
      );
    }
    return JSON.parse(result.stdout);
  };
  const accepted = call("chat.send", {
    sessionKey,
    message: `Reply with exactly ${marker} and no other text. Do not use tools.`,
    idempotencyKey: randomUUID(),
    thinking: "off",
    deliver: false,
    timeoutMs: 90_000,
  });
  assert(
    accepted?.status === "started" &&
      typeof accepted.runId === "string" &&
      accepted.runId.length > 0,
    "managed serving turn did not start",
  );
  let completion;
  do {
    completion = call("agent.wait", { runId: accepted.runId, timeoutMs: 90_000 });
    assert(completion?.runId === accepted.runId, "managed serving wait changed the run identity");
    if (completion.status === "pending" || completion.status === "timeout") {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now())));
      });
    }
  } while (completion.status === "pending" || completion.status === "timeout");
  assert(
    completion?.runId === accepted.runId &&
      completion.status === "ok" &&
      Number.isFinite(completion.endedAt) &&
      !completion.error,
    "managed serving turn did not complete successfully",
  );
  const history = call("chat.history", { sessionKey, limit: 100 });
  assert(
    history?.sessionId === LEGACY_SESSION_MAIN_ID,
    "serving turn changed the migrated main session",
  );
  const reply = history.messages?.find(
    (message) =>
      message?.role === "assistant" &&
      (typeof message.content === "string"
        ? message.content === marker
        : Array.isArray(message.content) &&
          message.content.some((block) => block?.type === "text" && block.text === marker)),
  );
  assert(reply, "managed serving reply was not persisted in migrated main history");
  writeJson(file, {
    sessionKey,
    sessionId: history.sessionId,
    marker,
    runId: accepted.runId,
    completion,
    reply,
  });
}

function assertSessionMetadataMigrated(stateDir, stage) {
  const legacyStorePath = path.join(stateDir, "sessions", "sessions.json");
  const agentSessionsDir = path.join(stateDir, "agents", "main", "sessions");
  const targetStorePath = path.join(agentSessionsDir, "sessions.json");
  const { source, store } = readMigratedSessionStore(stateDir, targetStorePath);
  sessionSourceFixture.assertLegacySessionSourceDisposition(legacyStorePath, source);
  const main = store["agent:main:main"];
  const direct = store["agent:main:+15551234567"];
  const group = store["agent:main:slack:channel:cupgrade"];
  assert(main?.sessionId === LEGACY_SESSION_MAIN_ID, "main legacy session row missing");
  assert(direct?.sessionId === LEGACY_SESSION_DIRECT_ID, "direct legacy session row missing");
  assert(group?.sessionId === LEGACY_SESSION_GROUP_ID, "channel legacy session row missing");
  const child = store[LEGACY_CHILD_KEY];
  assertStrict.equal(child?.sessionId, "upgrade-policy-child");
  assertStrict.deepEqual(child.inheritedToolAllow, ["message"]);
  assertStrict.equal(child.inheritedTelegramPostingRestrictions, undefined);
  if (getScenario() === "acpx-openclaw-tools-bridge") {
    assertStrict.deepEqual(
      readSavedAcpMetadata(stateDir, group),
      LEGACY_ACP_META,
      "saved ACP session or model selection changed",
    );
  }
  const migratedSessions = [
    [LEGACY_SESSION_MAIN_ID, main],
    [LEGACY_SESSION_DIRECT_ID, direct],
    [LEGACY_SESSION_GROUP_ID, group],
  ];
  for (const [sessionId, entry] of migratedSessions) {
    assert(
      !Object.hasOwn(entry ?? {}, "sessionFile"),
      `legacy session row retained retired sessionFile metadata for ${sessionId}`,
    );
  }
  if (source !== "file") {
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    readDatabase(dbPath, (db) => {
      const count = db.prepare(
        "SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ?",
      );
      for (const [sessionId] of migratedSessions) {
        const row = count.get(sessionId);
        assert(
          Number(row?.count ?? 0) > 0,
          `legacy session transcript was not imported for ${sessionId}`,
        );
      }
    });
  } else {
    for (const [sessionId] of migratedSessions) {
      const expectedPath = path.join(agentSessionsDir, `${sessionId}.jsonl`);
      assert(
        fs.existsSync(expectedPath),
        `legacy session transcript was not moved for ${sessionId}`,
      );
    }
  }
  if (stage === "post-inference") {
    const snapshot = main.skillsSnapshot;
    assert(
      typeof snapshot?.prompt === "string" &&
        snapshot.prompt !== "legacy prompt survives as metadata" &&
        Array.isArray(snapshot.skills) &&
        Number.isSafeInteger(snapshot.promptFormatVersion) &&
        snapshot.promptFormatVersion > 0,
      "serving turn did not persist a valid refreshed skills snapshot",
    );
  } else {
    assert(
      main.skillsSnapshot?.prompt === "legacy prompt survives as metadata",
      `legacy session metadata prompt was not preserved (${getScenario()}, ${stage}, ${source}): ${
        typeof main.skillsSnapshot?.prompt === "string"
          ? "prompt replaced before inference; check for unexpected turns or scheduled jobs"
          : "prompt missing from migrated skills snapshot"
      }`,
    );
  }
  assert(
    main.skillsSnapshot?.resolvedSkills === undefined,
    "heavy resolvedSkills cache was persisted into migrated session metadata",
  );
}

function readSavedAcpMetadata(stateDir, group) {
  const dbPath = path.join(stateDir, "state", "openclaw.sqlite");
  if (!fs.existsSync(dbPath)) {
    return group.acp;
  }
  return readDatabase(dbPath, (db) => {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acp_sessions'")
        .get()
    ) {
      return group.acp;
    }
    const row = db
      .prepare("SELECT * FROM acp_sessions WHERE session_key = ?")
      .get("@acp:v1:WyJtYWluIiwiYWdlbnQ6bWFpbjpzbGFjazpjaGFubmVsOmN1cGdyYWRlIl0");
    if (!row) {
      return undefined;
    }
    assert(row.session_id === LEGACY_SESSION_GROUP_ID, "saved ACP session binding changed");
    return {
      backend: row.backend,
      agent: row.agent,
      runtimeSessionName: row.runtime_session_name,
      ...(row.identity_json != null ? { identity: JSON.parse(row.identity_json) } : {}),
      mode: row.mode,
      ...(row.runtime_options_json != null
        ? { runtimeOptions: JSON.parse(row.runtime_options_json) }
        : {}),
      ...(row.cwd != null ? { cwd: row.cwd } : {}),
      state: row.state,
      lastActivityAt: row.last_activity_at,
      ...(row.last_error != null ? { lastError: row.last_error } : {}),
    };
  });
}

function readMigratedSessionStore(stateDir, targetStorePath) {
  const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  if (fs.existsSync(dbPath)) {
    const snapshot = readDatabase(dbPath, (db) => {
      const tables = new Set(
        db
          .prepare(
            `SELECT name
             FROM sqlite_master
             WHERE type = 'table'
               AND name IN ('session_nodes', 'session_entries', 'cache_entries')`,
          )
          .all()
          .map((row) => row.name),
      );
      const source = ["session_nodes", "session_entries", "cache_entries"].find((table) =>
        tables.has(table),
      );
      if (source) {
        const query =
          source === "session_nodes"
            ? `SELECT session_key AS key, current_session_id AS session_id, entry_json AS value_json
               FROM session_nodes`
            : source === "session_entries"
              ? `SELECT session_key AS key, session_id, entry_json AS value_json
                 FROM session_entries`
              : "SELECT key, value_json FROM cache_entries WHERE scope = ?";
        const rows = db
          .prepare(query)
          .all(...(source === "cache_entries" ? ["session_entries"] : []));
        const store = {};
        for (const row of rows) {
          if (typeof row?.key !== "string" || typeof row?.value_json !== "string") {
            continue;
          }
          const entry = JSON.parse(row.value_json);
          store[row.key] =
            typeof row.session_id === "string" ? { ...entry, sessionId: row.session_id } : entry;
        }
        if (
          source === "session_nodes" &&
          db.prepare("PRAGMA user_version").get().user_version >= 24
        ) {
          for (const row of db
            .prepare("SELECT session_key, field, value_json FROM session_entry_snapshots")
            .all()) {
            assert(Object.hasOwn(store, row.session_key), "orphaned session snapshot");
            assert(
              ["sessionDiffBaseline", "skillsSnapshot", "systemPromptReport"].includes(row.field),
              "unknown session snapshot field",
            );
            assert(
              !Object.hasOwn(store[row.session_key], row.field),
              "duplicate inline session snapshot",
            );
            store[row.session_key][row.field] = JSON.parse(row.value_json);
          }
        }
        return { source, store };
      }
      return undefined;
    });
    if (snapshot) {
      return snapshot;
    }
  }

  assert(
    fs.existsSync(targetStorePath),
    `agent session store missing: ${targetStorePath} or ${dbPath}`,
  );
  return { source: "file", store: readJson(targetStorePath) };
}

function readInstalledPluginIndex() {
  const stateDir = requireEnv("OPENCLAW_STATE_DIR");
  const index = readPluginInstallIndex({ stateDir, summary: true });
  assert(index.installRecords, "installed plugin index missing");
  return index;
}

function assertBaselinePlugin([expectedVersion, pluginId, tag]) {
  assert(["latest", "beta", "alpha"].includes(tag), "baseline plugin selector is not moving");
  const records = readInstalledPluginIndex().installRecords;
  const record = records[pluginId];
  const installed =
    record?.source === "npm"
      ? readJson(path.join(resolveHomePath(record.installPath), "package.json"))
      : assertExternalPluginInstall(records, pluginId, `@openclaw/${pluginId}`);
  const prefix = record.source === "clawhub" ? "clawhub:" : "";
  assert(
    record.spec === `${prefix}@openclaw/${pluginId}@${tag}`,
    "baseline plugin selector changed",
  );
  assert(installed.name === `@openclaw/${pluginId}`, "baseline plugin package identity changed");
  assert(installed.version === expectedVersion, "baseline plugin is not the baseline version");
  console.log(`Baseline plugin: @openclaw/${pluginId}@${expectedVersion}, selector=${tag}.`);
}

function assertExternalPluginInstall(records, pluginId, packageName) {
  const record = records[pluginId];
  assert(record, `configured external ${pluginId} plugin install record missing`);
  const installedFromNpm = record.source === "npm";
  const installedFromOfficialClawHubNpmPack =
    record.source === "clawhub" &&
    record.clawhubChannel === "official" &&
    record.artifactKind === "npm-pack";
  assert(
    installedFromNpm || installedFromOfficialClawHubNpmPack,
    `configured external ${pluginId} plugin must be installed from npm or official ClawHub npm-pack, got: ${record.source}`,
  );
  const installPath = resolveHomePath(record.installPath);
  assert(
    installPath,
    `configured external ${pluginId} plugin installPath missing: ${JSON.stringify(record)}`,
  );
  assert(
    fs.existsSync(installPath),
    `configured external ${pluginId} plugin installPath missing on disk: ${installPath}`,
  );
  assert(
    fs.existsSync(path.join(installPath, "package.json")),
    `configured external ${pluginId} plugin package.json missing: ${installPath}`,
  );
  const packageJson = readJson(path.join(installPath, "package.json"));
  assert(
    packageJson.name === packageName,
    `configured external ${pluginId} package name changed: ${packageJson.name}`,
  );
  if (installedFromNpm) {
    const stateDir = requireEnv("OPENCLAW_STATE_DIR");
    assert(
      isPathInsideManagedNpmProjectPackageRoot({ stateDir, installPath, packageName }),
      `configured external ${pluginId} npm install path outside managed npm project root: ${installPath}`,
    );
    assert(
      String(record.spec ?? record.resolvedSpec ?? "").startsWith(packageName),
      `configured external ${pluginId} plugin npm spec changed`,
    );
    return packageJson;
  }
  assert(
    record.clawhubPackage === packageName,
    `configured external ${pluginId} ClawHub package changed: ${record.clawhubPackage}`,
  );
  const extensionsRoot = path.join(requireEnv("OPENCLAW_STATE_DIR"), "extensions");
  assert(
    isPathInside(extensionsRoot, installPath),
    `configured external ${pluginId} ClawHub install path outside managed extensions root: ${installPath}`,
  );
  return packageJson;
}

function pluginInstallIntegrity(record) {
  return record.integrity ?? record.npmIntegrity ?? record.clawpackSha256 ?? record.gitCommit;
}

function acceptedSurfaceHash(surface) {
  const canonical = Object.fromEntries(
    PLUGIN_DECLARED_SURFACE_GROUPS.map((group) => [group, surface[group].toSorted()]),
  );
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function hasCompanionPluginConsent(record) {
  return [
    record.acceptedSurface,
    record.acceptedSurfaceHash,
    record.acceptedSurfaceAt,
    record.acceptedSurfaceIntegrity,
  ].some((value) => value !== undefined);
}

function assertCompanionPluginConsent(record, pluginId, integrity) {
  assert(
    record.acceptedSurface && typeof record.acceptedSurface === "object",
    `${pluginId} plugin accepted surface missing`,
  );
  for (const group of PLUGIN_DECLARED_SURFACE_GROUPS) {
    assert(
      Array.isArray(record.acceptedSurface[group]),
      `${pluginId} plugin accepted surface ${group} missing`,
    );
  }
  assert(
    record.acceptedSurfaceHash === acceptedSurfaceHash(record.acceptedSurface),
    `${pluginId} plugin consent hash changed`,
  );
  assert(
    record.acceptedSurfaceIntegrity === integrity,
    `${pluginId} plugin consent integrity changed`,
  );
  assert(
    typeof record.acceptedSurfaceAt === "string" &&
      Number.isFinite(Date.parse(record.acceptedSurfaceAt)),
    `${pluginId} plugin consent timestamp missing`,
  );
}

function assertNpmPluginInstall([
  pluginId,
  packageName,
  expectedVersion,
  capabilityConsentSupported,
  pendingUpdateFile,
  observationRoot,
  baselineVersion,
  publishedCompanionTarball,
  expectedRegistryVersion = expectedVersion,
]) {
  assert(
    pluginId && packageName && expectedVersion,
    "npm plugin assertion requires identity and version",
  );
  assert(
    capabilityConsentSupported === "0" || capabilityConsentSupported === "1",
    "npm plugin assertion requires candidate capability-consent support",
  );
  if (
    pendingUpdateFile &&
    assertRecoverableUpdateJson([
      pendingUpdateFile,
      expectedVersion,
      observationRoot,
      baselineVersion,
    ]).has(pluginId)
  ) {
    process.stdout.write(`Plugin "${pluginId}" is awaiting fixture capability consent.\n`);
    return;
  }
  const records = readInstalledPluginIndex().installRecords ?? {};
  const packageJson = assertExternalPluginInstall(records, pluginId, packageName);
  const record = records[pluginId];
  assertPluginArtifactConsent(
    record,
    pluginId,
    packageJson,
    expectedVersion,
    capabilityConsentSupported,
  );
  const artifactDir = requireEnv("OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR");
  const { manifest } = validatePrepublishPluginRegistryArtifact({
    artifactDir,
    expectedSourceSha: requireEnv("OPENCLAW_DOCKER_E2E_SELECTED_SHA"),
    expectedCandidateVersion: expectedRegistryVersion,
    expectedManifestSha256: requireEnv("OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256"),
    requiredPackages: [packageName],
  });
  const artifact = manifest.packages.find((entry) => entry.name === packageName);
  let expectedTarball = path.join(artifactDir, artifact.tarball);
  if (publishedCompanionTarball) {
    const published = inspectNpmPackageTarball(publishedCompanionTarball).packageJson;
    assert(
      published.name === packageName && published.version === expectedVersion,
      "published companion identity must match the unchanged candidate version",
    );
    expectedTarball = publishedCompanionTarball;
  }
  const archive = fs.readFileSync(expectedTarball);
  const npmIntegrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const expectedDigests =
    record.source === "clawhub"
      ? {
          integrity: `sha256-${createHash("sha256").update(archive).digest("base64")}`,
          npmIntegrity,
          clawpackSha256: createHash("sha256").update(archive).digest("hex"),
        }
      : { integrity: npmIntegrity };
  const recordedDigests = Object.keys(expectedDigests).filter(
    (field) => record[field] !== undefined,
  );
  assert(
    recordedDigests.length > 0 &&
      recordedDigests.every((field) => record[field] === expectedDigests[field]),
    `${pluginId} plugin registry artifact integrity changed`,
  );
}

function assertCompanionPluginInstalls([expectedVersion, capabilityConsentSupported]) {
  assert(expectedVersion, "assert-companion-installs requires <expected-version>");
  assert(
    capabilityConsentSupported === "0" || capabilityConsentSupported === "1",
    "assert-companion-installs requires candidate capability-consent support",
  );
  const records = readInstalledPluginIndex().installRecords ?? {};
  for (const [pluginId, packageName, source] of [
    ["discord", "@openclaw/discord", "npm"],
    ["whatsapp", "@openclaw/whatsapp", "clawhub"],
    ["codex", "@openclaw/codex", "npm"],
  ]) {
    const packageJson = assertExternalPluginInstall(records, pluginId, packageName);
    const record = records[pluginId];
    assert(record.source === source, `${pluginId} plugin source changed: ${record.source}`);
    assertPluginArtifactConsent(
      record,
      pluginId,
      packageJson,
      expectedVersion,
      capabilityConsentSupported,
    );
  }
}

function assertPluginArtifactConsent(
  record,
  pluginId,
  packageJson,
  expectedVersion,
  capabilityConsentSupported,
) {
  const installedVersion = record.source === "clawhub" ? record.version : record.resolvedVersion;
  assert(
    installedVersion === expectedVersion,
    `${pluginId} plugin version changed: ${String(installedVersion)}`,
  );
  assert(
    packageJson.version === expectedVersion,
    `${pluginId} installed package version changed: ${String(packageJson.version)}`,
  );
  const integrity = pluginInstallIntegrity(record);
  assert(
    typeof integrity === "string" && integrity.length > 0,
    `${pluginId} plugin integrity missing`,
  );
  if (capabilityConsentSupported === "1") {
    const inspection = JSON.parse(
      execFileSync("openclaw", ["plugins", "inspect", pluginId, "--json"], {
        encoding: "utf8",
        timeout: 120_000,
      }),
    );
    assert(inspection.plugin?.id === pluginId, `${pluginId} inspected plugin id changed`);
    assert(
      inspection.plugin.packageName === packageJson.name,
      `${pluginId} inspected package name changed`,
    );
    assert(
      typeof inspection.plugin.rootDir === "string" &&
        fs.realpathSync(inspection.plugin.rootDir) ===
          fs.realpathSync(resolveHomePath(record.installPath)),
      `${pluginId} inspected install path changed`,
    );
    assertStrict.deepEqual(
      inspection.install,
      record,
      `${pluginId} inspected install record changed`,
    );
    if (inspection.plugin.trustedOfficialInstall === true && !hasCompanionPluginConsent(record)) {
      process.stdout.write(
        `Plugin "${pluginId}" has verified official capability-consent exemption.\n`,
      );
      return;
    }
    assertCompanionPluginConsent(record, pluginId, integrity);
  }
}

function assertRecoveredPluginInstalls(args) {
  const [, expectedVersion] = args;
  const ids = assertRecoverableUpdateJson(args);
  const records = readInstalledPluginIndex().installRecords ?? {};
  for (const pluginId of ids) {
    const record = records[pluginId];
    assert(record, `${pluginId} recovered plugin install record missing`);
    const packageName = record.source === "npm" ? record.resolvedName : record.clawhubPackage;
    assert(
      typeof packageName === "string" && packageName.length > 0,
      `${pluginId} recovered package name missing`,
    );
    const packageJson = assertExternalPluginInstall(records, pluginId, packageName);
    assertPluginArtifactConsent(record, pluginId, packageJson, expectedVersion, "1");
  }
}

function assertConfiguredPluginInstalls() {
  const coverage = getCoverage();
  const stage = process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival";
  if (!coverage || !acceptsIntent(coverage, "configured-plugin-installs")) {
    return;
  }
  if (stage === "baseline") {
    return;
  }
  const index = readInstalledPluginIndex();
  const records = index.installRecords ?? {};
  assertOptionalConfiguredPluginIndex(records, index.plugins ?? [], {
    bundled: true,
    packageName: "@openclaw/matrix",
    pluginId: "matrix",
  });
  assertOptionalConfiguredPluginIndex(records, index.plugins ?? [], {
    packageName: "@openclaw/brave-plugin",
    pluginId: "brave",
  });
  assert(!records.telegram, "internal telegram plugin should not be installed externally");
}

function assertOptionalConfiguredPluginIndex(
  records,
  plugins,
  { bundled = false, packageName, pluginId },
) {
  const record = records[pluginId];
  const plugin = plugins.find((entry) => entry?.pluginId === pluginId);
  if (record) {
    assertExternalPluginInstall(records, pluginId, packageName);
  }
  if (plugin) {
    assert(
      plugin.enabled !== false,
      `configured ${bundled ? "bundled" : "external"} ${pluginId} plugin is disabled`,
    );
  }
}

function assertRetainedArtifact(receipt, build, hasTrial, installedTarball) {
  assertStrict.equal(receipt.coreDisposition, "already-current");
  assert(
    path.isAbsolute(installedTarball ?? "") && installedTarball.endsWith(".tgz"),
    "Expected candidate-first tarball",
  );
  assert(!hasTrial, "Retained artifact started a release trial");
  assertStrict.equal(receipt.mode, "npm");
  const { run } = receipt;
  assertStrict.equal(run?.trigger, "cli");
  assertStrict.equal(run.target?.kind, "package");
  assertStrict.equal(run.target.tag, installedTarball, "Update targeted another artifact");
  assertStrict.equal(run.target.version, build.version);
  assertStrict.equal(run.runId, receipt.runId);
  if (receipt.status === "skipped") {
    assertTerminalUpdateReceipt(run, "skipped");
    assertStrict.equal(receipt.reason, "already-current");
    assertStrict.equal(run.reason, receipt.reason);
  } else {
    assertCompletedUpdate(receipt);
    assertTerminalUpdateReceipt(run, "succeeded");
    assert(receipt.reason == null && run.reason == null, "Unexpected maintenance failure reason");
  }
  assert(
    typeof build.version === "string" && build.version.length > 0,
    "Missing candidate version",
  );
  for (const identity of [receipt.before, receipt.after, run.before, run.after]) {
    assertStrict.equal(identity?.version, build.version);
    assertStrict.equal(identity?.buildId, build.buildId);
  }
  assert(
    !receipt.failedStep &&
      receipt.postUpdate?.plugins?.status !== "error" &&
      (!run.origin?.cause || run.origin.cause === "none"),
    "Failed maintenance",
  );
  for (const result of [receipt, run]) {
    const { verification, recovery } = result;
    assert(
      !verification?.booted &&
        !verification?.serviceRunning &&
        !verification?.runningBuildId &&
        !verification?.runningVersion &&
        !result.restart,
      "Unexpected Gateway activation",
    );
    for (const outcome of [result.rollbackOutcome, verification?.rollbackOutcome]) {
      assert(outcome == null || outcome.status === "not-needed", "Unexpected rollback");
    }
    for (const state of [recovery, verification?.recovery]) {
      assert(
        !state?.packageRollbackVerified &&
          state?.serviceRestartSafe !== false &&
          state?.service !== "failed",
        "Unexpected package recovery",
      );
    }
  }
  const mutation =
    /(?:^|[ :_-])(?:swap|activating|activation|restart|restarting|rollback|rolled-back)(?:$|[ :_-])/u;
  assert(
    receipt.steps.some(({ name }) => name === "package-install" || name === "global update"),
    "Missing package installation",
  );
  for (const step of receipt.steps) {
    assert(
      typeof step.name === "string" &&
        !mutation.test(step.name) &&
        step.exitCode === 0 &&
        !step.failureFacts?.length &&
        !step.killed &&
        !step.signal &&
        (!step.termination || step.termination === "exit"),
      "Unexpected package mutation or failure",
    );
  }
  assert(
    run.steps.some(
      ({ step, status }) =>
        (step === "global update" || step === "package-install") && status === "completed",
    ),
    "Missing completed package installation",
  );
  for (const row of run.steps) {
    assert(
      typeof row.step === "string" &&
        (row.status === "skipped" || (row.status === "completed" && !mutation.test(row.step))) &&
        (row.exitCode == null || row.exitCode === 0) &&
        !row.signal &&
        (!row.termination || row.termination === "exit") &&
        !row.failureFacts?.length,
      "Unexpected update mutation or failure",
    );
  }
}

function assertStatusJson([file, candidate, trialFile, updateFile, installedTarball]) {
  const status = readJson(file);
  if (candidate) {
    assertStrict.equal(status.rpc?.ok, true, "Updated Gateway must answer RPC");
    const build = readJson(candidate);
    let trial;
    if (updateFile) {
      const receipt = readUpdateJson(updateFile);
      const run = receipt.run ?? receipt;
      const hasTrial = fs.lstatSync(trialFile, { throwIfNoEntry: false }) !== undefined;
      if (installedTarball) {
        assert(receipt.run?.phase, "Candidate-first update omitted its run receipt");
      }
      if (receipt.coreDisposition !== undefined) {
        assertRetainedArtifact(receipt, build, hasTrial, installedTarball);
      } else if (
        !installedTarball &&
        run.status === "skipped" &&
        run.reason === "already-current"
      ) {
        assertTerminalUpdateReceipt(run, "skipped");
        assert(!hasTrial, "Already-current update started a release trial");
      } else {
        const prepared = run.phase === "activating" && run.status === "running";
        if (!prepared) {
          assertCompletedUpdate(receipt);
          if (receipt.run && run.phase !== undefined) {
            assertTerminalUpdateReceipt(run, "succeeded");
          }
        }
        const inPlaceSwap =
          receipt.run &&
          receipt.mode === "npm" &&
          receipt.steps?.some(
            (step) =>
              (step.name === "package-swap" || step.name === "global install swap") &&
              step.exitCode === 0,
          );
        if (hasTrial || prepared || (run.phase !== undefined && !inPlaceSwap)) {
          assert(hasTrial, "Update reported activation without a launcher trial");
          trial = readJson(trialFile);
          assert(trial.runId && trial.runId === run.runId, "Launcher settled a different update");
        }
      }
    } else if (trialFile) {
      trial = readJson(trialFile);
    }
    assertServingUpdate(build.buildId, status.rpc.server?.buildId, trial);
    assertStrict.equal(
      status.rpc.server?.version,
      build.version,
      "Gateway is not serving the candidate version",
    );
    return;
  }
  assert(status && typeof status === "object", "gateway status JSON was not an object");
  const text = JSON.stringify(status);
  assert(/running|connected|ok|ready/u.test(text), "gateway status did not report a healthy state");
}

function assertRecoverableUpdateJson([file, expectedVersion, , baselineVersion]) {
  const result = readUpdateJson(file);
  assertStrict.ok(baselineVersion, "Expected baseline version is required.");
  assertStrict.ok(result.status === "error" || result.status === "ok");
  assertStrict.equal(result.mode, "npm");
  assertStrict.equal(result.reason, result.status === "error" ? "post-update-plugins" : undefined);
  assertStrict.equal(result.before?.version, baselineVersion);
  assertStrict.equal(result.after?.version, expectedVersion);
  assertStrict.ok(result.steps?.length > 0);
  assertStrict.ok(result.steps.every((step) => step.exitCode === 0));
  for (const name of ["global update", "global install swap"]) {
    assertStrict.ok(result.steps.some((step) => step.name === name));
  }
  const plugins = result.postUpdate?.plugins;
  assertStrict.equal(plugins?.status, result.status === "error" ? "error" : "warning");
  assertStrict.deepEqual(plugins.integrityDrifts, []);
  const reviewed = new Set(["acpx", "brave", "codex", "discord", "feishu", "matrix", "whatsapp"]);
  const denied = new Set();
  assertStrict.ok(Array.isArray(plugins.npm?.outcomes));
  for (const outcome of plugins.npm.outcomes) {
    assertStrict.ok(reviewed.has(outcome.pluginId), "Unexpected plugin update outcome.");
    if (outcome.status === "error") {
      assertStrict.equal(outcome.code, "PLUGIN_CAPABILITY_CONSENT_REQUIRED");
      denied.add(outcome.pluginId);
    } else {
      assertStrict.ok(outcome.status === "updated" || outcome.status === "unchanged");
      assertStrict.equal(outcome.nextVersion, expectedVersion);
    }
  }
  const typedConsentOnly = plugins.reason === undefined && denied.size > 0;
  assertStrict.equal(
    plugins.reason,
    result.status === "error" && !typedConsentOnly
      ? "post-plugin-doctor-invalid-config"
      : undefined,
  );
  assertStrict.ok(Array.isArray(plugins.sync?.errors));
  assertStrict.ok(Array.isArray(plugins.warnings));
  for (const warning of [
    ...plugins.warnings,
    ...plugins.sync.errors.map((reason) => ({ reason, message: reason })),
  ]) {
    if (warning.reason === "Config remained invalid after updated plugin migrations.") {
      assertStrict.equal(result.status, "error");
      assertStrict.equal(
        warning.message,
        "Post-update plugin migration did not produce a valid config; refusing to restart.",
      );
      continue;
    }
    const reason = warning.reason.replace(
      /^Kept installed plugin "([^"]+)"; replacement deferred\. (?=Plugin "\1")/,
      "",
    );
    const match =
      /^Plugin "([^"]+)" requires capability consent(?:\. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry\.|; rerun with --accept-capabilities\.)$/.exec(
        reason,
      );
    assertStrict.ok(match && reviewed.has(match[1]), "Unexpected plugin convergence failure.");
    assertStrict.ok(
      warning.message.includes(warning.reason),
      "Unexpected plugin convergence message.",
    );
    denied.add(match[1]);
  }
  assertStrict.ok(denied.size > 0, "No reviewed plugin requested capability consent.");
  return denied;
}

function assertExpectedMissingCodexOutcomes(result, expectedVersion) {
  const plugins = result.postUpdate?.plugins;
  assert(result.before?.version === "2026.9.2", "missing Codex fixture used the wrong baseline");
  assert(result.run?.status === "succeeded", "missing Codex update run did not finish");
  assert(plugins?.status === "warning", "missing Codex update omitted its final plugin warning");
  const failures = plugins.npm?.outcomes?.filter((outcome) => outcome?.status === "error") ?? [];
  assert(
    failures.length === 1 || failures.length === 2,
    "missing Codex update must retain only its named failed source history",
  );
  const failure = failures.at(-1);
  const missingNpmPackage =
    `Failed to install missing configured plugin "codex" from @openclaw/codex: ` +
    `Package not found on npm: @openclaw/codex@${expectedVersion}.`;
  const missingClawHubPackage =
    'Failed to install missing configured plugin "codex" from clawhub:@openclaw/codex: Package not found on ClawHub.';
  assert(
    failure.pluginId === "codex" &&
      failure.code === undefined &&
      typeof failure.message === "string" &&
      (failure.message.startsWith(missingNpmPackage) || failure.message === missingClawHubPackage),
    "missing Codex update retained an unexpected plugin failure",
  );
  if (failures.length === 2) {
    const transition = failures[0];
    assert(
      failure.message === missingClawHubPackage &&
        transition.pluginId === "codex" &&
        transition.code === undefined &&
        transition.message ===
          "@openclaw/codex unavailable; using clawhub:@openclaw/codex instead.",
      "missing Codex update retained an unexpected source transition",
    );
  }
  const repairCommand = "openclaw plugins update codex";
  for (const outcome of failures) {
    assert(
      plugins.warnings?.some(
        (warning) =>
          warning.pluginId === "codex" &&
          warning.reason === outcome.message &&
          warning.guidance?.includes(repairCommand) &&
          warning.message?.includes(`Run \`${repairCommand}\``),
      ),
      "missing Codex update omitted matching actionable recovery guidance",
    );
  }
  return failures;
}

function assertSuccessfulUpdateJson([file, expectedVersion, observationRoot, verifyRestart]) {
  let result;
  let outcome = "failed";
  let message;
  try {
    assert(file && expectedVersion, "assert-successful-update-json requires a path and version");
    result = readUpdateJson(file);
    const lifecycle = assertSuccessfulUpdateResult(result, expectedVersion);
    if (lifecycle && verifyRestart === "1") {
      assertStrict.equal(result.target?.version, expectedVersion);
      assertStrict.equal(result.verification?.runningVersion, expectedVersion);
      assertStrict.equal(result.verification?.runningBuildId, result.after?.buildId);
      assert(result.after?.buildId, "serving Gateway did not report an activated build");
      assert(
        result.verification.booted &&
          result.verification.serviceRunning &&
          result.verification.coreReady &&
          result.verification.versionMatch &&
          result.steps.some(({ step, status }) => step === "activating" && status === "completed"),
        "update did not verify activation of the serving Gateway",
      );
      process.stdout.write("resident");
    }
    outcome = "passed";
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    recordSuccessfulUpdateCheck(observationRoot, {
      outcome,
      message,
      plugins: result?.postUpdate?.plugins ?? null,
    });
  }
}

function assertSuccessfulUpdateResult(result, expectedVersion) {
  const plugins = result?.postUpdate?.plugins;
  const lifecycle = assertCompletedUpdate(result);
  if (lifecycle) {
    assert(
      result.steps?.every((step) => step.status === "completed" || step.status === "skipped"),
      "successful update contained an unfinished step",
    );
  }
  if (["projects-doctor", "projects-startup-migration"].includes(getScenario())) {
    assertStrict.equal(
      result.before?.version,
      "2026.9.4",
      "Worker cell used the wrong published driver",
    );
  }
  const expectedMissingPluginFailures =
    getScenario() === "missing-configured-plugin-migration"
      ? assertExpectedMissingCodexOutcomes(result, expectedVersion)
      : [];
  assert(
    plugins?.status !== "error" &&
      !plugins?.sync?.errors?.length &&
      !plugins?.npm?.outcomes?.some(
        (outcome) =>
          outcome?.status === "error" && !expectedMissingPluginFailures.includes(outcome),
      ) &&
      !plugins?.integrityDrifts?.length,
    "successful update failed plugin convergence",
  );
  assert(
    !plugins?.warnings?.some((warning) => isCapabilityConsentReason(warning?.reason)),
    "successful update still requires capability consent",
  );
  assert(
    result?.after?.version === expectedVersion,
    `successful update version changed: ${String(result?.after?.version)}`,
  );
  if (lifecycle) {
    return true;
  }
  const rejectedStepIndex = Array.isArray(result?.steps)
    ? result.steps.findIndex(
        (step) =>
          !(
            step?.exitCode === 0 ||
            (step?.name === "openclaw doctor" &&
              step.exitCode === 86 &&
              step.advisory?.kind === "package-post-install-doctor") ||
            (step?.name === "activated-gateway-startup" &&
              step.exitCode === null &&
              step.advisory?.kind === "recoverable-maintenance" &&
              !step.termination &&
              !step.signal &&
              !step.killed &&
              !step.outputLimitExceeded &&
              !step.failureFacts?.length) ||
            (step?.name === "candidate-gateway-startup-cleanup" &&
              step.exitCode === null &&
              step.advisory?.kind === "recoverable-maintenance" &&
              !step.termination &&
              !step.signal &&
              !step.killed &&
              !step.outputLimitExceeded &&
              !step.failureFacts?.length &&
              result.steps.some(
                (primary) =>
                  primary?.name === "candidate-gateway-startup" && primary.exitCode === 0,
              )) ||
            (step?.name === "post-activation doctor inspections" &&
              step.exitCode === 1 &&
              step.advisory?.kind === "recoverable-maintenance" &&
              step.termination === "exit" &&
              !step.signal &&
              !step.killed &&
              !step.outputLimitExceeded &&
              !step.failureFacts?.length &&
              Array.isArray(step.doctorLintFindings) &&
              step.doctorLintFindings.length > 0 &&
              step.doctorLintFindings.every((finding) => finding?.severity === "info"))
          ),
      )
    : -1;
  const rejectedStep = result?.steps?.[rejectedStepIndex];
  const rejectedDoctorFindings = Array.isArray(rejectedStep?.doctorLintFindings)
    ? rejectedStep.doctorLintFindings
    : undefined;
  const rejectedStepMetadata = {
    termination: String(rejectedStep?.termination).slice(0, 24),
    signal: String(rejectedStep?.signal).slice(0, 24),
    killed: Boolean(rejectedStep?.killed),
    outputLimitExceeded: Boolean(rejectedStep?.outputLimitExceeded),
    failureFactsCount: Array.isArray(rejectedStep?.failureFacts)
      ? rejectedStep.failureFacts.length
      : "missing",
    doctorFindingsCount: rejectedDoctorFindings?.length ?? "missing",
    doctorFindings: rejectedDoctorFindings?.slice(0, 8).map((finding) => ({
      checkId: String(finding?.checkId).slice(0, 120),
      severity: String(finding?.severity).slice(0, 16),
      target: String(finding?.target ?? "").slice(0, 160),
    })),
  };
  const rejectedStepContext =
    rejectedStepIndex < 0
      ? ""
      : `: step ${rejectedStepIndex + 1} of ${result.steps.length}; name=${JSON.stringify(String(rejectedStep?.name).slice(0, 160))}; exitCode=${String(rejectedStep?.exitCode).slice(0, 16)}; advisory=${JSON.stringify(String(rejectedStep?.advisory?.kind).slice(0, 80))}; metadata=${JSON.stringify(rejectedStepMetadata)}`;
  assert(
    Array.isArray(result?.steps) && rejectedStepIndex === -1,
    `successful update contained a failed core step${rejectedStepContext}`,
  );
  return false;
}

function assertRepairJson([file]) {
  assert(file, "assert-repair-json requires a path");
  const result = readJson(file);
  assert(result?.status === "ok", `update repair did not report ok: ${String(result?.status)}`);
  assert(result?.mode === "finalize", `update repair mode changed: ${String(result?.mode)}`);
  assert(result?.restart === false, "update repair unexpectedly restarted the Gateway");
  assert(result?.postUpdate?.doctor?.status === "ok", "update repair doctor did not pass");
  assert(result?.postUpdate?.plugins?.status === "ok", "update repair plugins did not pass");
}

function assertMobilePairingEvidence(files) {
  const expectedPhases = ["baseline", "candidate-first", "candidate-restart", "final"];
  const expectedNodeSurfaceAdditions = ["watch.notify", "watch.status"];
  assert(
    files.length === expectedPhases.length,
    "mobile pairing evidence requires all four reconnect phases",
  );
  const evidence = files.map((file, index) => {
    const value = readJson(file);
    assert(value?.phase === expectedPhases[index], "mobile pairing evidence phase changed");
    assert(value?.ok === true, "mobile pairing reconnect did not pass");
    assert(value?.health === true, "mobile pairing health check did not pass");
    assert(
      value?.connectedDevicePresent === true,
      "mobile pairing connected device assertion did not pass",
    );
    assert(value?.pendingDevicePairingCount === 0, "mobile device pairing left a pending request");
    assert(value?.pairedDevicePresent === true, "paired mobile device missing");
    assert(value?.pairedNodePresent === true, "paired mobile node missing");
    const cleanPairingState =
      value?.pendingPairingCount === 0 &&
      value?.pendingNodePairingCount === 0 &&
      value?.nodeSurfaceReapprovalRequired === false &&
      Array.isArray(value?.nodeSurfaceCommandAdditions) &&
      value.nodeSurfaceCommandAdditions.length === 0;
    const scopedNodeSurfaceReapproval =
      index > 0 &&
      value?.pendingPairingCount === 1 &&
      value?.pendingNodePairingCount === 1 &&
      value?.nodeSurfaceReapprovalRequired === true &&
      JSON.stringify(value?.nodeSurfaceCommandAdditions) ===
        JSON.stringify(expectedNodeSurfaceAdditions);
    assert(
      typeof value?.nodeSurfaceReapprovalExpected === "boolean",
      "mobile node pairing reapproval expectation missing",
    );
    assert(
      value.nodeSurfaceReapprovalExpected ? scopedNodeSurfaceReapproval : cleanPairingState,
      "mobile node pairing pending state exceeded the known command-surface reapproval",
    );
    assert(value?.missingPasswordReason === true, "mobile pairing password_missing proof missing");
    assert(
      value?.missingPasswordClose1008 === true,
      "mobile pairing password_missing close code proof missing",
    );
    for (const role of ["node", "operator"]) {
      const credential = value?.credentials?.[role];
      assert(
        /^[a-f0-9]{64}$/u.test(credential?.usedTokenHash),
        `mobile pairing ${role} used token hash missing`,
      );
      assert(
        /^[a-f0-9]{64}$/u.test(credential?.storedTokenHash),
        `mobile pairing ${role} stored token hash missing`,
      );
      assert(
        typeof credential?.deviceTokenReturned === "boolean",
        `mobile pairing ${role} token return flag missing`,
      );
      assert(
        typeof credential?.tokenRotated === "boolean",
        `mobile pairing ${role} rotation flag missing`,
      );
    }
    return value;
  });

  for (let index = 1; index < evidence.length; index += 1) {
    for (const role of ["node", "operator"]) {
      assert(
        evidence[index - 1]?.credentials?.[role]?.storedTokenHash ===
          evidence[index]?.credentials?.[role]?.usedTokenHash,
        `mobile pairing ${role} reconnect did not use the newest stored token`,
      );
    }
  }
}

const commands = {
  "list-scenarios": () => process.stdout.write(`${JSON.stringify([...SCENARIOS])}\n`),
  "missing-load-path": () => import("./missing-load-path.mjs"),
  seed: ([packageRoot]) => seedState(packageRoot),
  "seed-legacy-operator": legacyOperator?.seedLegacyOperatorState,
  "seed-legacy-operator-external-plugin": legacyOperator?.seedLegacyOperatorExternalPlugin,
  "assert-legacy-operator-external-plugin": ([version]) =>
    legacyOperator.assertLegacyOperatorExternalPlugin(version),
  "assert-baseline-plugin": assertBaselinePlugin,
  "seed-legacy-operator-default-cron": legacyOperator?.seedLegacyOperatorDefaultCron,
  "seed-legacy-operator-agent": legacyOperator?.seedLegacyOperatorAgent,
  "seed-legacy-operator-gateway": legacyOperator?.seedLegacyOperatorGatewayState,
  "seed-legacy-operator-pending-delivery": legacyOperator?.seedLegacyOperatorPendingDelivery,
  "capture-legacy-operator-pending-delivery": () =>
    captureLegacyOperatorPendingDelivery(process.argv.slice(3)),
  "assert-legacy-operator-pending-delivery": () =>
    assertLegacyOperatorPendingDelivery(process.argv.slice(3)),
  "assert-legacy-operator-gateway": ([stage]) =>
    legacyOperator.assertLegacyOperatorGatewayState(stage || "candidate"),
  "legacy-operator-turn": ([stage]) => legacyOperator.runLegacyOperatorTurn(stage),
  "assert-exec-approvals": () => {
    if (getScenario() === "legacy-operator-state") {
      legacyOperator.assertLegacyOperatorApprovals(
        process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival",
      );
    } else if (!["watchos-direct-node", "mobile-pairing-reconnect"].includes(getScenario())) {
      assertExecApprovalPolicySurvived(
        requireEnv("OPENCLAW_STATE_DIR"),
        process.env.OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE || "survival",
      );
    }
  },
  "volume-doctor-budget": ([file]) => {
    const measured = measureVolumeDoctorBudget(requireEnv("OPENCLAW_STATE_DIR"));
    const budgetSeconds = readPositiveIntEnvWithEmptyFallback(
      "OPENCLAW_UPGRADE_SURVIVOR_VOLUME_IDEMPOTENCE_BUDGET_SECONDS",
      measured.computedSeconds,
    );
    const budget = { ...measured, budgetSeconds };
    writeJson(file, budget);
    console.error(`SQLite volume Doctor budget: ${JSON.stringify(budget)}`);
    process.stdout.write(String(budgetSeconds));
  },
  "seed-volume": async ([volume]) => {
    assert(getScenario() === "sqlite-volume", "seed-volume requires the sqlite-volume scenario");
    const stateDir = requireEnv("OPENCLAW_STATE_DIR");
    await seedUpgradeVolume(stateDir, volume);
  },
  "assert-config": assertConfigSurvived,
  "assert-restart-serving-turn": ([file]) => assertRestartServingTurn(file),
  "assert-state": () => {
    assertStateSurvived();
    assertConfiguredPluginInstalls();
  },
  "assert-meeting-transcript-export": () => {
    assert(
      getScenario() === "meeting-transcripts-sqlite",
      "transcript export requires the meeting scenario",
    );
    assertMeetingTranscriptExport(requireEnv("OPENCLAW_STATE_DIR"));
  },
  "assert-npm-plugin-install": assertNpmPluginInstall,
  "assert-companion-installs": assertCompanionPluginInstalls,
  "assert-recovered-plugin-installs": assertRecoveredPluginInstalls,
  "assert-status-json": assertStatusJson,
  "assert-recoverable-update-json": assertRecoverableUpdateJson,
  "assert-successful-update-json": assertSuccessfulUpdateJson,
  "assert-repair-json": assertRepairJson,
  "assert-mobile-pairing-evidence": assertMobilePairingEvidence,
};
if (!Object.hasOwn(commands, command)) {
  throw new Error(`unknown upgrade-survivor assertion command: ${command ?? "<missing>"}`);
}
await commands[command](process.argv.slice(3));
