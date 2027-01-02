#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseRecorderReady, readScenarioFile, resolveChatTarget } from "./scenario.mjs";
import {
  currentTelegramRun,
  withTelegramRun,
  runTelegramCli,
  fetchWithLease,
} from "./telegram-run-scope.mjs";
import { USER_DRIVER_PATH } from "./telegram-runtime.mjs";
import { startTelegramTestApiProxy, telegramTestApiPath } from "./telegram-test-api-proxy.mjs";
import { acquireTelegramTestCredential } from "./telegram-test-credential.mjs";

const SKILL_DIR = path.dirname(path.dirname(USER_DRIVER_PATH));
const TELEGRAM_API_IGNORE_ABORT_PRELOAD_PATH = path.resolve(
  SKILL_DIR,
  "scripts/telegram-api-ignore-abort-preload.mjs",
);
const FOLLOWUP_DRAIN_CONTROL_PRELOAD_PATH = path.resolve(
  SKILL_DIR,
  "scripts/followup-drain-control-preload.mjs",
);
const CHILD_ENV_DENIED_PREFIXES = [
  "BWS_",
  "CLAWSWEEPER_",
  "CRABFLEET_",
  "GH_",
  "GITHUB_",
  "OPENCLAW_QA_CONVEX_",
  "TELEGRAM_USER_DRIVER_TDLIB_",
];
const CHILD_ENV_DENIED_KEYS = new Set([
  "DYLD_LIBRARY_PATH",
  "LD_LIBRARY_PATH",
  "TELEGRAM_E2E_STATE_DIR",
  "TELEGRAM_USER_DRIVER_STATE_DIR",
]);
const CHILD_ENV_SECRET_KEY =
  /(?:^|_)(?:ACCESS_KEY|API_KEY|AUTH|COOKIE|CREDENTIAL|PASS|PASSWORD|PRIVATE_KEY|SECRET|SESSION|TOKEN)(?:_|$)/u;

export function sanitizeChildEnvironment(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) =>
        value !== undefined &&
        !CHILD_ENV_DENIED_KEYS.has(key) &&
        !CHILD_ENV_DENIED_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
        !CHILD_ENV_SECRET_KEY.test(key),
    ),
  );
}

function createControlEnvironment({ baseEnv = process.env, configPath, stateDir }) {
  return {
    ...sanitizeChildEnvironment(baseEnv),
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_STATE_DIR: stateDir,
  };
}

export function createScenarioCommandEnvironment({ gatewayEnv, driverEnv, telegramApiRoot }) {
  return {
    ...gatewayEnv,
    ...driverEnv,
    TELEGRAM_E2E_TEST_API_ROOT: telegramApiRoot,
  };
}

export function summarizeScenarioCommand({ action, result, elapsedMs, durationMs }) {
  return {
    type: action.type,
    elapsedMs,
    durationMs,
    status: result.status === 0 && !result.timedOut ? "completed" : "failed",
    cwd: action.cwd,
    exitCode: result.status,
    timedOut: result.timedOut,
  };
}

export function summarizeScenarioCompletion(code, actionFailure, gatewayActions) {
  const completed =
    code === 0 && !actionFailure && !gatewayActions.some((action) => action.status === "failed");
  return { exitCode: completed ? 0 : code || 1, completed };
}

export function createGatewayEnvironment({ baseEnv = process.env, configPath, stateDir }) {
  return {
    ...sanitizeChildEnvironment(baseEnv),
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_STATE_DIR: stateDir,
    OPENAI_API_KEY: "openclaw-e2e-mock-key",
  };
}

function assertRunnerActive() {
  currentTelegramRun().assertActive();
}

export function ownChild(child) {
  return currentTelegramRun().ownChild(child, stopChildProcess);
}

function removeRunnerScratch(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function parseArgs(argv) {
  const args = {
    text: "@{sut} Please answer with OPENCLAW_E2E_OK only.",
    textProvided: false,
    photos: [],
    caption: "",
    expect: [],
    expectPassed: false,
    timeoutMs: 60_000,
    gatewayPort: 19_879,
    mockPort: 19_882,
    // "mock" runs the deterministic mock-openai provider through the embedded
    // runner. "claude-cli" runs the real Claude CLI backend, which renders
    // progress through a different code path and needs no mock provider.
    backend: process.env.E2E_TELEGRAM_BACKEND || "mock",
    anySutReply: false,
    output: "",
    chat: "",
    dm: false,
    createForum: false,
    createDmTopic: false,
    // Messages posted as the QA user before the driven turn, so history-scoped
    // scenarios (historyLimit, context visibility) have prior turns to scope.
    preSend: [],
    scenarioPath: "",
    scenario: null,
    sourceGateway: false,
    gatewayReadyTimeoutMs: undefined,
    recorderReadyTimeoutMs: undefined,
  };
  let i = 0;
  // An option that appeared must carry a value: a missing, empty or option-shaped
  // token must not silently fall back to an empty string or a default.
  const value = (option) => {
    const next = argv[++i];
    if (!next || next.startsWith("--")) {
      throw new Error(`Missing value for ${option}.`);
    }
    return next;
  };
  for (; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--text") {
      args.text = value(arg);
      args.textProvided = true;
    } else if (arg === "--photo") {
      args.photos.push(value(arg));
    } else if (arg === "--caption") {
      args.caption = value(arg);
    } else if (arg === "--expect") {
      args.expectPassed = true;
      args.expect.push(value(arg));
    } else if (arg === "--timeout-ms") {
      args.timeoutMs = Number(value(arg));
    } else if (arg === "--gateway-port") {
      args.gatewayPort = Number(value(arg));
    } else if (arg === "--mock-port") {
      args.mockPort = Number(value(arg));
    } else if (arg === "--backend") {
      const backend = value(arg).trim();
      if (!["mock", "qa-mock", "claude-cli"].includes(backend)) {
        throw new Error(`--backend takes "mock", "qa-mock", "claude-cli", got "${backend}".`);
      }
      args.backend = backend;
    } else if (arg === "--any-sut-reply") {
      args.anySutReply = true;
    } else if (arg === "--output") {
      args.output = value(arg);
    }
    // Recording mode captures evidence for agent inspection. It does not turn
    // Telegram observations into a test verdict.
    else if (arg === "--record") {
      args.record = value(arg);
    } else if (arg === "--expect-edit" || arg === "--expect-delete") {
      throw new Error(
        `${arg} was removed; record the live timeline and inspect the captured event.`,
      );
    } else if (arg === "--chat") {
      args.chat = value(arg);
    } else if (arg === "--dm") {
      args.dm = true;
    } else if (arg === "--create-forum") {
      args.createForum = true;
    } else if (arg === "--create-dm-topic") {
      args.createDmTopic = true;
    } else if (arg === "--pre-send") {
      args.preSend.push(value(arg));
    } else if (arg === "--scenario") {
      args.scenarioPath = value(arg);
    } else if (arg === "--source-gateway") {
      args.sourceGateway = true;
    } else if (arg === "--dual-stack-api") {
      args.dualStackApi = true;
    } else if (arg === "--gateway-ready-timeout-ms") {
      const ms = Number(value(arg));
      if (!Number.isInteger(ms) || ms <= 0) {
        throw new Error("--gateway-ready-timeout-ms takes a positive integer.");
      }
      args.gatewayReadyTimeoutMs = ms;
    } else if (arg === "--recorder-ready-timeout-ms") {
      const ms = Number(value(arg));
      if (!Number.isInteger(ms) || ms <= 0) {
        throw new Error("--recorder-ready-timeout-ms takes a positive integer.");
      }
      args.recorderReadyTimeoutMs = ms;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (args.record && (args.expectPassed || args.anySutReply)) {
    throw new Error(
      "--record captures live evidence; use --expect/--any-sut-reply only without --record.",
    );
  }
  if (args.photos.length && args.textProvided && args.caption) {
    throw new Error("Use --text or --caption as the photo caption, not both.");
  }
  if (args.photos.length && args.textProvided) {
    args.caption = args.text;
  }
  if (args.photos.length && !args.record) {
    throw new Error(
      "Photo turns require recording; use --record and inspect the captured timeline.",
    );
  }
  if (args.scenarioPath) {
    if (!args.record) {
      throw new Error(
        "Scenarios require recording; use --record and inspect the captured timeline.",
      );
    }
    if (args.textProvided || args.photos.length) {
      throw new Error("Use --scenario instead of --text/--photo for the driven turn.");
    }
    args.scenario = readScenarioFile(path.resolve(args.scenarioPath));
    if (!args.dm && args.scenario.actions.some((action) => action.type === "forwardBurst")) {
      throw new Error("Scenario forwardBurst actions require --dm.");
    }
  }
  if (args.createForum) {
    if (!args.scenario || args.dm || args.chat) {
      throw new Error("--create-forum takes a --scenario and replaces --dm/--chat.");
    }
    if (args.scenario.actions.some((action) => action.forumTopicId !== undefined)) {
      throw new Error("--create-forum sends every scenario message to its created topic.");
    }
  }
  if (args.createDmTopic) {
    if (!args.scenario || !args.dm || args.chat || args.createForum) {
      throw new Error("--create-dm-topic requires --dm and a --scenario.");
    }
    if (args.scenario.actions.some((action) => action.forumTopicId !== undefined)) {
      throw new Error("--create-dm-topic sends every scenario message to its created topic.");
    }
  }
  if (!args.expectPassed) {
    args.expect.push("OPENCLAW_E2E_OK");
  }
  return args;
}

function printHelp() {
  console.log(`Usage:
  node .agents/skills/telegram-e2e-userbot/scripts/run-mock-sut-user-e2e.mjs \\
    --text '@{sut} Please answer with OPENCLAW_E2E_OK only.' \\
    --expect OPENCLAW_E2E_OK

  node .agents/skills/telegram-e2e-userbot/scripts/run-mock-sut-user-e2e.mjs \\
    --text '@{sut} <prompt>' --record /tmp/events.ndjson \\
    --output /tmp/summary.json

  node .agents/skills/telegram-e2e-userbot/scripts/run-mock-sut-user-e2e.mjs \\
    --photo /tmp/readable.png --caption '@{sut} Describe this image.' \\
    --record /tmp/events.ndjson --output /tmp/summary.json

  node .agents/skills/telegram-e2e-userbot/scripts/run-mock-sut-user-e2e.mjs \\
    --backend qa-mock --scenario /tmp/scenario.json \\
    --record /tmp/events.ndjson --output /tmp/summary.json

  Scenario files use a closed JSON action list. See features/README.md for supported actions.
  Add health.intervalMs to sample Gateway liveness during the timeline.

Runtime:
  --source-gateway     run core and the Telegram plugin from TypeScript source; other
                       plugins use built output when present (rebuild to refresh)
  --dual-stack-api     serve the Test Bot API adapter as localhost on ::1 and 127.0.0.1,
                       so telegramApiReject "family" can fault one transport route
  --gateway-ready-timeout-ms N
                       Gateway startup budget (default 45000 built, 900000 source);
                       raise it on a heavily loaded host
  --recorder-ready-timeout-ms N
                       Recorder readiness budget (default 30000);
                       raise it on a heavily loaded host

Chat selection:
  --dm                direct chat with the leased SUT
  --chat TARGET       TDLib id, username, or supported Telegram link
  --create-forum      create a run-owned forum and topic for a --scenario, send its
                      messages to that topic, and delete the forum during cleanup
  --create-dm-topic   enable the leased bot's Threaded Mode, create a DM topic for a
                      --dm --scenario, then delete it and disable Threaded Mode at cleanup
  Scenario send actions accept forumTopicId for a specific forum topic.
  Scenario forwardBurst actions require --dm and forward bot-authored text and photo in one TDLib call.

Backends:
  --backend mock          (default) basic deterministic mock-openai
  --backend qa-mock       OpenClaw QA mock with tool and delayed-response fixtures
  --backend claude-cli    real Claude CLI backend; no mock provider, uses your Claude
                        CLI credentials. Model via E2E_TELEGRAM_CLI_MODEL
                        (default claude-haiku-4-5).

Credentials are acquired and released through the shared Convex pool.

Run from the OpenClaw repo under test. The runner restores one bot and
independent TDLib session. It starts mock-openai and a temporary SUT
gateway, drives the bot as the real QA user, then removes credential state.
Recording captures evidence without applying probe expectations.`);
}

function readJson(pathname) {
  try {
    return JSON.parse(fs.readFileSync(pathname, "utf8"));
  } catch {
    return {};
  }
}

function countNdjsonRows(pathname) {
  return fs.existsSync(pathname)
    ? fs.readFileSync(pathname, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeConfig(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return patch;
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
      continue;
    }
    merged[key] = isPlainObject(value)
      ? mergeConfig(isPlainObject(merged[key]) ? merged[key] : {}, value)
      : value;
  }
  return merged;
}

function readConfigPatch(name) {
  const value = process.env[name];
  if (!value) {
    return {};
  }
  const patch = JSON.parse(value);
  if (!isPlainObject(patch)) {
    throw new Error(`${name} must be a JSON object.`);
  }
  return patch;
}

function writePrivateJson(pathname, data) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  fs.writeFileSync(pathname, `${JSON.stringify(data, null, 2)}\n`);
  fs.chmodSync(pathname, 0o600);
}

function markScenarioBarrier(directory, index) {
  fs.writeFileSync(path.join(directory, String(index)), "", { mode: 0o600 });
}

export async function applyScenarioConfigPatch({
  configPath,
  patch,
  gateway,
  stopGateway,
  startGateway,
  markApplied,
}) {
  const current = readJson(configPath);
  writePrivateJson(configPath, mergeConfig(current, patch));
  await stopGateway(gateway);
  const restarted = await startGateway();
  markApplied();
  return restarted;
}

async function readTester(driverEnv, repoRoot) {
  let result;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    result = await runCommand(process.execPath, [USER_DRIVER_PATH, "status", "--json"], {
      cwd: repoRoot,
      env: driverEnv,
      timeoutMs: 30_000,
    });
    if (result.status === 0) {
      break;
    }
    if (attempt < 3) {
      // A restored TDLib archive reported unauthorized once, then became ready
      // 1.2s later (observed 2026-08). Bound this restore-only startup race.
      await currentTelegramRun().sleep(1_000);
    }
  }
  if (!result || result.status !== 0) {
    throw new Error(
      `Telegram user driver is not authorized.\n${result?.stdout ?? ""}${result?.stderr ?? ""}`,
    );
  }
  const payload = JSON.parse(result.stdout);
  if (!payload.ok || !payload.user?.id || payload.user.isBot) {
    throw new Error(`Telegram user driver returned invalid tester identity.\n${result.stdout}`);
  }
  return {
    id: String(payload.user.id),
    username: payload.user.username || "",
    firstName: payload.user.firstName || "",
  };
}

export function assertTesterMatchesLease(tester, credential) {
  if (String(tester.id) !== String(credential.testerUserId)) {
    throw new Error("TDLib Test Server user identity does not match the lease.");
  }
}

export function assertSutMatchesLease(sut, credential) {
  if (String(sut.id) !== String(credential.sutBotId) || sut.username !== credential.sutUsername) {
    throw new Error("Telegram Test Server bot identity does not match the lease.");
  }
}

// Commentary and preamble behavior is transport-shaped: only the completions
// transport tags assistant text before a tool call as commentary. Hardcoding the
// api made those scenarios untestable without forking this runner.
const PROVIDER_API = process.env.E2E_TELEGRAM_PROVIDER_API || "openai-responses";

export function writeConfig(params) {
  const root = fs.mkdtempSync(
    path.join(params.driverEnv?.TMPDIR || os.tmpdir(), "openclaw-tg-user-mock-sut-"),
  );
  currentTelegramRun().ownScratch(root, removeRunnerScratch);
  const stateDir = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(root, "telegram-bot-token");
  fs.writeFileSync(tokenFile, params.sutToken, { mode: 0o600 });
  const configPath = path.join(root, "openclaw.json");
  // The Claude CLI backend authenticates through the operator's own Claude CLI
  // credentials and needs no model provider entry; it also must not point at
  // mock-openai, or the CLI would talk to the mock instead of Anthropic.
  const claudeCliModelRef = `anthropic/${process.env.E2E_TELEGRAM_CLI_MODEL || "claude-haiku-4-5"}`;
  const usesClaudeCli = params.backend === "claude-cli";
  const modelsBlock = usesClaudeCli
    ? {
        providers: {
          anthropic: {
            models: [{ id: claudeCliModelRef.slice("anthropic/".length), name: "Claude CLI" }],
          },
        },
      }
    : {
        providers: {
          openai: {
            api: PROVIDER_API,
            apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
            baseUrl: `http://127.0.0.1:${params.mockPort}/v1`,
            request: { allowPrivateNetwork: true },
            models: [{ id: "gpt-5.5", name: "gpt-5.5", api: PROVIDER_API, contextWindow: 128000 }],
          },
        },
      };
  const agentModelRef = usesClaudeCli ? claudeCliModelRef : "openai/gpt-5.5";
  const agentModelPolicy = usesClaudeCli
    ? { [claudeCliModelRef]: { agentRuntime: { id: "claude-cli" } } }
    : { "openai/gpt-5.5": { params: { transport: "sse", openaiWsWarmup: false } } };
  const pluginEntries = usesClaudeCli
    ? { telegram: { enabled: true }, anthropic: { enabled: true } }
    : { telegram: { enabled: true }, openai: { enabled: true } };
  let config = {
    gateway: {
      mode: "local",
      port: params.gatewayPort,
      bind: "loopback",
      auth: { mode: "none" },
      controlUi: { enabled: false },
    },
    // Scope logs to this run. The default /tmp/openclaw/<date>.log is shared by
    // every gateway on the box, so it is useless as evidence. Only the config
    // option works: the gateway reads no log-dir environment variable.
    logging: { file: params.gatewayLog || path.join(root, "gateway.log") },
    ...(modelsBlock ? { models: modelsBlock } : {}),
    agents: {
      defaults: {
        model: { primary: agentModelRef },
        modelPolicy: { allow: [] },
        models: agentModelPolicy,
      },
      entries: {
        main: {
          name: "Main",
          workspace,
          model: { primary: agentModelRef },
        },
      },
    },
    plugins: {
      enabled: true,
      allow: usesClaudeCli ? ["telegram", "anthropic"] : ["telegram", "openai"],
      entries: pluginEntries,
      // Gateways run built bundled plugins when dist exists. Selecting the bundled
      // source entry keeps its trust and runs the checkout's Telegram plugin instead.
      ...(params.sourceGateway
        ? { load: { paths: [path.join(params.repoRoot, "extensions", "telegram")] } }
        : {}),
    },
    channels: {
      telegram: {
        enabled: true,
        tokenFile,
        apiRoot: params.telegramApiRoot,
        dmPolicy: "allowlist",
        allowFrom: [params.testerId],
        groupPolicy: "allowlist",
        groupAllowFrom: [params.testerId],
        commands: { native: true, nativeSkills: false },
        groups: {
          [params.groupId]: {
            groupPolicy: "allowlist",
            // Ack-reaction scope treats "group-mentions" as mention-*required*
            // groups, so reaction scenarios need this on.
            requireMention: process.env.E2E_REQUIRE_MENTION === "true",
            allowFrom: [params.testerId],
          },
        },
      },
    },
    messages: { groupChat: { visibleReplies: "automatic" } },
  };
  config.channels.telegram = mergeConfig(
    config.channels.telegram,
    readConfigPatch("E2E_TELEGRAM_CONFIG_PATCH"),
  );
  config = mergeConfig(config, readConfigPatch("E2E_ROOT_CONFIG_PATCH"));
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { root, stateDir, workspace, configPath };
}

export async function requestTelegramTestApi(token, method, body, lease, fetchImpl = fetch) {
  return await fetchWithLease(
    `https://api.telegram.org${telegramTestApiPath(`/bot${token}/${method}`)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    lease,
    fetchImpl,
  );
}

async function telegram(token, method, body, lease, fetchImpl = fetch) {
  const { response, payload } = await requestTelegramTestApi(token, method, body, lease, fetchImpl);
  lease.assertHealthy();
  if (!response.ok || !payload.ok) {
    throw new Error(payload.description || `${method} failed with status ${response.status}`);
  }
  return payload.result;
}

export async function drainSutUpdates(sutToken, lease, fetchImpl = fetch) {
  const before = await telegram(sutToken, "getWebhookInfo", {}, lease, fetchImpl);
  if (before.url) {
    await telegram(sutToken, "deleteWebhook", { drop_pending_updates: true }, lease, fetchImpl);
  }
  const updates = await telegram(
    sutToken,
    "getUpdates",
    { timeout: 0, allowed_updates: ["message", "edited_message"] },
    lease,
    fetchImpl,
  );
  if (updates.length) {
    await telegram(
      sutToken,
      "getUpdates",
      { timeout: 0, offset: updates.at(-1).update_id + 1 },
      lease,
      fetchImpl,
    );
  }
  const after = await telegram(sutToken, "getWebhookInfo", {}, lease, fetchImpl);
  return {
    webhookUrlSet: Boolean(before.url),
    pendingBefore: before.pending_update_count,
    drained: updates.length,
    pendingAfter: after.pending_update_count,
  };
}

async function sutIdentity(credential, lease) {
  const me = await telegram(credential.sutToken, "getMe", {}, lease);
  if (!me.username) {
    throw new Error("SUT bot has no username; DM mode and mention targeting need a bot username.");
  }
  const sut = { id: String(me.id), username: me.username };
  assertSutMatchesLease(sut, credential);
  return sut;
}

function spawnProcess(command, args, options) {
  assertRunnerActive();
  const child = ownChild(
    spawn(command, args, {
      cwd: options.cwd,
      // Readiness detection regex-matches child output; ANSI color between
      // "[gateway]" and "ready" breaks it, so force plain logs.
      env: { ...options.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.output = "";
  const capture = (chunk) => {
    child.output = `${child.output}${chunk}`.slice(-8000);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  child.on("error", (error) => {
    child.spawnError = error;
    capture(error instanceof Error ? error.stack || error.message : String(error));
  });
  return child;
}

export async function runCommand(command, args, options) {
  assertRunnerActive();
  const child = ownChild(
    spawn(command, args, {
      cwd: options.cwd,
      detached: true,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-1024 * 1024);
  });
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-1024 * 1024);
  });
  const completion = new Promise((resolveRun) => {
    let settled = false;
    const finish = (status) => {
      if (settled) {
        return;
      }
      settled = true;
      resolveRun({ status: child.spawnError ? null : status, stdout, stderr, timedOut: false });
    };
    // Exit may precede the last stderr bytes. Readiness evidence must include
    // everything drained from the child's pipes before cleanup removes state.
    child.once("close", finish);
    child.once("error", (error) => {
      child.spawnError = error;
      stderr = `${stderr}${error instanceof Error ? error.message : String(error)}`.slice(
        -1024 * 1024,
      );
    });
  });
  let timeout;
  const outcomes = [completion.then((result) => ({ type: "exit", result }))];
  if (options.timeoutMs) {
    outcomes.push(
      new Promise((resolveTimeout) => {
        timeout = setTimeout(() => resolveTimeout({ type: "timeout" }), options.timeoutMs);
      }),
    );
  }
  let outcome;
  try {
    outcome = await currentTelegramRun().wait(Promise.race(outcomes));
  } catch (error) {
    await currentTelegramRun().stopConsumers();
    throw error;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }

  if (outcome.type === "timeout") {
    await stopChild(child);
    const result = await completion;
    return { ...result, timedOut: true };
  }
  return outcome.result;
}

async function runCronScenarioAction({
  repoRoot,
  gatewayEnv,
  cronDeliveryTarget,
  message,
  bestEffort,
  isStopped,
  assertActionsActive,
}) {
  let jobId;
  let runResult;
  let cronError;
  try {
    if (isStopped()) {
      throw new Error("Cron scenario cancelled after lease loss.");
    }
    assertActionsActive();
    const added = await runCommand(
      "pnpm",
      [
        "openclaw",
        "cron",
        "add",
        "--name",
        "telegram-e2e-isolated-cron",
        "--at",
        "+1h",
        "--session",
        "isolated",
        "--message",
        message,
        "--announce",
        "--channel",
        "telegram",
        "--to",
        cronDeliveryTarget,
        ...(bestEffort ? ["--best-effort-deliver"] : []),
        "--json",
        "--keep-after-run",
      ],
      { cwd: repoRoot, env: gatewayEnv },
    );
    if (added.status !== 0) {
      throw new Error(added.stderr || added.stdout || "cron add failed");
    }
    jobId = JSON.parse(added.stdout).id;
    if (typeof jobId !== "string" || !jobId) {
      throw new Error("cron add returned no id");
    }
    if (isStopped()) {
      throw new Error("Cron scenario cancelled after lease loss.");
    }
    assertActionsActive();
    const run = await runCommand(
      "pnpm",
      ["openclaw", "cron", "run", jobId, "--wait", "--wait-timeout", "1m", "--json"],
      { cwd: repoRoot, env: gatewayEnv },
    );
    if (run.status !== 0) {
      throw new Error(run.stderr || run.stdout || "cron run failed");
    }
    runResult = JSON.parse(run.stdout);
  } catch (error) {
    cronError = error instanceof Error ? error : new Error(String(error));
  } finally {
    if (jobId && !isStopped()) {
      const removed = await runCommand("pnpm", ["openclaw", "cron", "rm", jobId, "--json"], {
        cwd: repoRoot,
        env: gatewayEnv,
      });
      if (removed.status !== 0 && !cronError) {
        cronError = new Error(removed.stderr || removed.stdout || "cron cleanup failed");
      }
    }
  }
  if (cronError) {
    throw cronError;
  }
  return {
    jobId,
    runId: typeof runResult?.runId === "string" ? runResult.runId : null,
    runStatus: typeof runResult?.status === "string" ? runResult.status : null,
    cronDeliveryTarget,
    cleanup: "removed",
  };
}

function waitForOutput(child, pattern, label, timeoutMs) {
  const scope = currentTelegramRun();
  scope.assertActive();
  return new Promise((resolve, reject) => {
    let output = "";
    const finish = (error) => {
      clearTimeout(timer);
      scope.signal.removeEventListener("abort", aborted);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      child.off("error", failed);
      child.off("exit", exited);
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve(output);
      }
    };
    const aborted = () => finish(scope.signal.reason);
    const failed = (error) => finish(error);
    const exited = (code) =>
      finish(new Error(`${label} exited before ready with code ${code}\n${output.slice(-4000)}`));
    const onData = (chunk) => {
      output += chunk;
      if (pattern.test(output)) {
        finish();
      }
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(`${label} did not become ready within ${timeoutMs}ms\n${output.slice(-4000)}`),
        ),
      timeoutMs,
    );
    scope.signal.addEventListener("abort", aborted, { once: true });
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", failed);
    child.once("exit", exited);
  });
}

async function waitForGatewayReady(child, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.spawnError) {
      throw child.spawnError;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `gateway exited before ready: ${child.signalCode ?? child.exitCode}\n${child.output}`,
      );
    }
    try {
      const { response } = await fetchWithLease(
        `http://127.0.0.1:${port}/readyz`,
        {
          signal: AbortSignal.timeout(1_000),
        },
        currentTelegramRun().health,
        fetch,
        (reply) => reply.arrayBuffer(),
      );
      if (response.ok) {
        return;
      }
    } catch {
      // Startup owns the port but has not reached RPC readiness yet.
    }
    await currentTelegramRun().sleep(250);
  }
  throw new Error(`gateway did not become ready within ${timeoutMs}ms\n${child.output}`);
}

function waitForExit(child, timeoutMs) {
  if (!child || child.spawnError || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolveWait) => {
    const timeout = setTimeout(() => finish(false), timeoutMs);
    const finish = (exited) => {
      clearTimeout(timeout);
      child.off("exit", onExit);
      resolveWait(exited);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
  });
}

function processGroupState(child) {
  if (!child.pid) {
    return "gone";
  }
  try {
    process.kill(-child.pid, 0);
    return "alive";
  } catch (error) {
    if (error.code === "ESRCH") {
      return "gone";
    }
    // macOS can report EPERM while an exiting group awaits reap. Keep waiting
    // for ESRCH; EPERM never confirms cleanup, and setuid ps cannot run confined.
    if (error.code === "EPERM") {
      return "unconfirmed";
    }
    throw error;
  }
}

export function watchChildCompletion(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };
    child.once("exit", (code) => finish({ type: "exit", code }));
    child.once("error", (error) => {
      child.spawnError = error;
      finish({ type: "spawn-error", error });
    });
  });
}

function waitForProcessGroupExit(child, timeoutMs, acceptedTimeoutMs = timeoutMs) {
  return new Promise((resolveWait, reject) => {
    const startedAt = Date.now();
    let accepted = false;
    const poll = () => {
      let state;
      try {
        state = processGroupState(child);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (state === "gone") {
        resolveWait(true);
        return;
      }
      accepted ||= state === "alive";
      if (Date.now() - startedAt >= (accepted ? acceptedTimeoutMs : timeoutMs)) {
        resolveWait(false);
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

function signalChild(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

async function stopChild(child, graceMs) {
  return await currentTelegramRun().stopChild(child, graceMs);
}

// The kernel delivers SIGKILL only when an uninterruptible syscall returns; loaded
// macOS hosts held APFS rename() for 15-194 s (2026-10). A member that answers a
// probe after SIGKILL has it pending, so a later EPERM means exiting, not unkillable.
const KILLED_GROUP_EXIT_MS = 300_000;

async function stopChildProcess(child, graceMs = 5_000) {
  if (!child) {
    return;
  }
  signalChild(child, "SIGTERM");
  const [childExited, groupExited] = await Promise.all([
    waitForExit(child, graceMs),
    waitForProcessGroupExit(child, graceMs),
  ]);
  if (childExited && groupExited) {
    return;
  }
  signalChild(child, "SIGKILL");
  // A group that only ever answers EPERM cannot be confirmed: fail closed quickly.
  // A gone group means the child was reaped, so its exit wait returns at once.
  if (
    !(await waitForProcessGroupExit(child, 2_000, KILLED_GROUP_EXIT_MS)) ||
    !(await waitForExit(child, 2_000))
  ) {
    throw new Error(`Telegram process group did not stop: ${child.pid}`);
  }
}

async function waitForRecorderReady(pathname, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.spawnError) {
      throw child.spawnError;
    }
    if (fs.existsSync(pathname)) {
      return parseRecorderReady(JSON.parse(fs.readFileSync(pathname, "utf8")));
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Telegram recorder exited before ready: ${child.signalCode ?? child.exitCode}.`,
      );
    }
    await currentTelegramRun().sleep(50);
  }
  throw new Error(`Telegram recorder did not become ready within ${timeoutMs}ms.`);
}

async function waitForScenarioOffset(startedAt, atMs, isStopped) {
  while (!isStopped()) {
    const remaining = atMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      return true;
    }
    await currentTelegramRun().sleep(Math.min(remaining, 50));
  }
  return false;
}

async function sampleGatewayHealth(port, health, startedAt, isStopped) {
  const samples = [];
  let sampleAt = 0;
  while (await waitForScenarioOffset(startedAt, sampleAt, isStopped)) {
    const beganAt = Date.now();
    try {
      const { response } = await fetchWithLease(
        `http://127.0.0.1:${port}/healthz`,
        {
          signal: AbortSignal.timeout(health.timeoutMs),
        },
        currentTelegramRun().health,
        fetch,
        (reply) => reply.arrayBuffer(),
      );
      samples.push({
        elapsedMs: beganAt - startedAt,
        durationMs: Date.now() - beganAt,
        status: response.status,
        ok: response.ok,
      });
    } catch (error) {
      samples.push({
        elapsedMs: beganAt - startedAt,
        durationMs: Date.now() - beganAt,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    sampleAt += health.intervalMs;
  }
  return samples;
}

async function main(signal) {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  if (
    args.backend === "mock" &&
    !fs.existsSync(path.join(repoRoot, "scripts/e2e/mock-openai-server.mjs"))
  ) {
    throw new Error("Run from the OpenClaw repo root; missing scripts/e2e/mock-openai-server.mjs.");
  }

  const result = await runTelegramTestScenario({ args, repoRoot, signal });
  console.log(JSON.stringify(result.report, null, 2));
  process.exitCode = result.exitCode;
}

async function checkScenarioCredential(credential, { signal, args }) {
  const { checkTelegramTestCredential } = await import("./telegram-test-doctor.mjs");
  return await checkTelegramTestCredential({
    credential,
    signal,
    dm: args?.dm,
    chat: args?.chat,
    requireForum:
      !args?.createDmTopic &&
      args?.scenario?.actions.some((action) => action.forumTopicId !== undefined),
    createForum: args?.createForum,
    createDmTopic: args?.createDmTopic,
  });
}

export async function runTelegramTestScenario({
  args,
  repoRoot,
  signal,
  acquireCredential = acquireTelegramTestCredential,
  checkCredential = checkScenarioCredential,
  driveScenario = drive,
}) {
  let credential;
  try {
    return await withTelegramRun(
      async (scope) => {
        scope.assertActive();
        credential = await scope.acquire(acquireCredential({ signal: scope.signal }));
        scope.observeLease(credential);
        await checkCredential(credential, { signal: scope.signal, args });
        scope.assertActive();
        const forumTopicId =
          credential.testForum?.setup.forumTopicId ?? credential.testDmTopic?.setup.forumTopicId;
        if (forumTopicId) {
          for (const action of args.scenario.actions) {
            if (action.type === "send") {
              action.forumTopicId = forumTopicId;
            }
          }
        }
        const result = await driveScenario(args, repoRoot, credential, {
          signal: scope.signal,
        });
        scope.assertActive();
        return result;
      },
      { signal },
    );
  } finally {
    if (args?.output && credential?.readinessDiagnostic) {
      writePrivateJson(
        path.join(path.dirname(path.resolve(args.output)), "readiness.json"),
        credential.readinessDiagnostic,
      );
    }
    if (args?.output && credential?.testGroup) {
      const evidenceDir = path.dirname(path.resolve(args.output));
      fs.mkdirSync(evidenceDir, { recursive: true });
      writePrivateJson(path.join(evidenceDir, "test-group.json"), credential.testGroup);
    }
    for (const fixtureKey of ["testForum", "testDmTopic"]) {
      if (args?.output && credential?.[fixtureKey]) {
        // Release has run: preserve both creation and restoration evidence.
        const summaryPath = path.resolve(args.output);
        writePrivateJson(summaryPath, {
          ...readJson(summaryPath),
          [fixtureKey]: credential[fixtureKey],
        });
      }
    }
  }
}

async function drive(args, repoRoot, creds) {
  const scope = currentTelegramRun();
  const leaseHealth = scope.health;
  let telegramProxy;
  try {
    leaseHealth.assertHealthy();
    telegramProxy = scope.ownProxy(
      await startTelegramTestApiProxy({ leaseHealth, dualStackLoopback: args.dualStackApi }),
    );
    leaseHealth.assertHealthy();
    return await driveWithTelegramProxy(
      args,
      repoRoot,
      {
        ...creds,
        telegramApiRoot: telegramProxy.apiRoot,
        telegramProxy,
      },
      leaseHealth,
    );
  } finally {
    await scope.closeProxy(telegramProxy);
  }
}

async function driveWithTelegramProxy(args, repoRoot, creds, leaseHealth) {
  const driverEnv = { ...sanitizeChildEnvironment(), ...creds.driverEnv };
  const tester = await readTester(driverEnv, repoRoot);
  assertTesterMatchesLease(tester, creds);
  const lease = leaseHealth;
  const sut = await sutIdentity(creds, lease);
  const drained = await drainSutUpdates(creds.sutToken, lease);
  let selectedChatTarget = creds.chatTarget;
  const evidenceDir = args.output ? path.dirname(path.resolve(args.output)) : "";
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
  }
  const temp = writeConfig({
    ...creds,
    testerId: tester.id,
    gatewayPort: args.gatewayPort,
    mockPort: args.mockPort,
    backend: args.backend,
    sourceGateway: args.sourceGateway,
    repoRoot,
    telegramApiRoot: creds.telegramApiRoot,
    gatewayLog: evidenceDir ? path.join(evidenceDir, "gateway.log") : "",
  });
  if (evidenceDir) {
    fs.copyFileSync(temp.configPath, path.join(evidenceDir, "sut-config.json"));
  }
  const requestLog = evidenceDir
    ? path.join(evidenceDir, "mock-openai-requests.ndjson")
    : path.join(temp.root, "mock-openai-requests.ndjson");
  const outputPath = args.output
    ? path.resolve(args.output)
    : path.join(temp.root, "probe-result.json");
  const normalizedScenarioPath = args.scenario ? path.join(temp.root, "scenario.json") : "";
  const scenarioBarrierDir = args.scenario ? path.join(temp.root, "scenario-barriers") : "";
  const followupControlCommandPath = path.join(temp.root, "followup-control-command.json");
  const followupControlStatusPath = path.join(temp.root, "followup-control-status.json");
  if (args.scenario) {
    writePrivateJson(normalizedScenarioPath, args.scenario);
    fs.mkdirSync(scenarioBarrierDir, { recursive: true, mode: 0o700 });
  }
  // Fence scenario mutations, not the lease: the recorder must keep observing.
  // Read its durable failure receipt at each admission check. fs.watch needs
  // shared ancestor metadata on macOS even when this directory is runner-owned.
  const actionFailurePath = args.scenario
    ? path.join(scenarioBarrierDir, "action-failure.json")
    : "";
  let actionFailure;
  const readActionFailure = () => {
    if (!actionFailure && actionFailurePath && fs.existsSync(actionFailurePath)) {
      actionFailure = readJson(actionFailurePath);
    }
    return actionFailure;
  };
  const assertScenarioActionsActive = () => {
    if (readActionFailure()) {
      throw new Error(`Scenario actions stopped after recorder failure: ${actionFailure.error}`);
    }
  };

  let mock;
  let gateway;
  try {
    leaseHealth.assertHealthy();
    if (args.backend === "mock") {
      fs.writeFileSync(requestLog, "");
      mock = spawnProcess(
        "node",
        [process.env.E2E_MOCK_SERVER_PATH || "scripts/e2e/mock-openai-server.mjs"],
        {
          cwd: repoRoot,
          env: {
            ...sanitizeChildEnvironment(driverEnv),
            MOCK_PORT: String(args.mockPort),
            MOCK_REQUEST_LOG: requestLog,
            SUCCESS_MARKER: process.env.E2E_TELEGRAM_MOCK_RESPONSE ?? "OPENCLAW_E2E_OK",
          },
        },
      );
      await waitForOutput(mock, /mock-openai listening/u, "mock-openai", 10_000);
    } else if (args.backend === "qa-mock") {
      mock = spawnProcess(
        args.sourceGateway ? "pnpm" : process.execPath,
        [
          args.sourceGateway ? "openclaw" : "dist/entry.js",
          "qa",
          "mock-openai",
          "--host",
          "127.0.0.1",
          "--port",
          String(args.mockPort),
        ],
        {
          cwd: repoRoot,
          env: {
            ...sanitizeChildEnvironment(driverEnv),
            OPENCLAW_BUILD_PRIVATE_QA: "1",
            OPENCLAW_ENABLE_PRIVATE_QA_CLI: "1",
          },
        },
      );
      await waitForOutput(mock, /QA mock OpenAI:/u, "QA mock OpenAI", 30_000);
    }

    const runtimeEnv = {
      ...driverEnv,
      ...(args.backend === "claude-cli" ? { HOME: process.env.HOME } : {}),
    };
    const gatewayEnv = createGatewayEnvironment({
      baseEnv: runtimeEnv,
      configPath: temp.configPath,
      stateDir: temp.stateDir,
    });
    const heldTelegramMethods = [
      ...new Set(
        (args.scenario?.actions ?? [])
          .filter((action) => action.type === "telegramApiHold")
          .map((action) => action.method),
      ),
    ];
    if (heldTelegramMethods.length > 0) {
      gatewayEnv.NODE_OPTIONS = [
        gatewayEnv.NODE_OPTIONS,
        `--import=${TELEGRAM_API_IGNORE_ABORT_PRELOAD_PATH}`,
      ]
        .filter(Boolean)
        .join(" ");
      gatewayEnv.TELEGRAM_E2E_IGNORE_ABORT_METHODS = JSON.stringify(heldTelegramMethods);
    }
    const hasFollowupControl = (args.scenario?.actions ?? []).some((action) =>
      ["followupDrainHold", "followupDrainWaitHeld", "followupDrainRelease"].includes(action.type),
    );
    if (hasFollowupControl) {
      gatewayEnv.NODE_OPTIONS = [
        gatewayEnv.NODE_OPTIONS,
        `--import=${FOLLOWUP_DRAIN_CONTROL_PRELOAD_PATH}`,
      ]
        .filter(Boolean)
        .join(" ");
      gatewayEnv.TELEGRAM_E2E_FOLLOWUP_CONTROL_COMMAND = followupControlCommandPath;
      gatewayEnv.TELEGRAM_E2E_FOLLOWUP_CONTROL_STATUS = followupControlStatusPath;
    }
    if (args.sourceGateway) {
      // Built plugins still load dist core modules; pin their bundled root to the
      // same source tree so the configured Telegram alias merges everywhere.
      gatewayEnv.OPENCLAW_BUNDLED_PLUGINS_DIR = path.join(repoRoot, "extensions");
    }
    const controlEnv = createControlEnvironment({
      baseEnv: runtimeEnv,
      configPath: temp.configPath,
      stateDir: temp.stateDir,
    });
    const commandEnv = createScenarioCommandEnvironment({
      gatewayEnv,
      driverEnv: creds.driverEnv,
      telegramApiRoot: creds.telegramApiRoot,
    });
    const startGateway = async () => {
      assertScenarioActionsActive();
      const command = "node";
      const gatewayArgs = args.sourceGateway
        ? [
            "--import",
            "./scripts/tsx.mjs",
            "src/entry.ts",
            "gateway",
            "--port",
            String(args.gatewayPort),
          ]
        : ["dist/entry.js", "gateway", "--port", String(args.gatewayPort)];
      const child = spawnProcess(command, gatewayArgs, { cwd: repoRoot, env: gatewayEnv });
      try {
        // Source startup transforms the Telegram plugin; loaded hosts took 4-9+ minutes.
        await waitForGatewayReady(
          child,
          args.gatewayPort,
          args.gatewayReadyTimeoutMs ?? (args.sourceGateway ? 900_000 : 45_000),
        );
        return child;
      } catch (error) {
        await stopChild(child);
        throw error;
      }
    };
    gateway = await startGateway();
    leaseHealth.assertHealthy();

    for (const text of args.preSend) {
      leaseHealth.assertHealthy();
      const sent = await runCommand(
        process.execPath,
        [USER_DRIVER_PATH, "send", "--chat", selectedChatTarget.recorderSelector, "--text", text],
        {
          cwd: repoRoot,
          env: driverEnv,
          timeoutMs: args.timeoutMs,
        },
      );
      if (sent.status !== 0 || sent.timedOut) {
        throw new Error(`pre-send failed: ${sent.stderr || sent.stdout}`);
      }
      await currentTelegramRun().sleep(1000);
    }

    const recording = Boolean(args.record);
    leaseHealth.assertHealthy();
    const recorderReadyPath = path.join(temp.root, "recorder-ready.json");
    const probeArgs = [USER_DRIVER_PATH, recording ? "record" : "probe"];
    if (recording) {
      if (args.scenario) {
        probeArgs.push(
          ...(args.scenario.actions.some((action) => action.type === "forwardBurst")
            ? ["--proof-dm-peer"]
            : []),
          "--scenario",
          normalizedScenarioPath,
          "--ready-file",
          recorderReadyPath,
          "--barrier-dir",
          scenarioBarrierDir,
        );
      } else if (args.photos.length) {
        probeArgs.push("--send-caption", args.caption);
        for (const photo of args.photos) {
          probeArgs.push("--send-photo", photo);
        }
      } else {
        probeArgs.push("--send", args.text);
      }
      probeArgs.push(
        "--seconds",
        String(Math.ceil(args.timeoutMs / 1000)),
        "--record",
        args.record,
        "--output",
        outputPath,
      );
    } else {
      probeArgs.push(
        "--text",
        args.text,
        "--timeout-ms",
        String(args.timeoutMs),
        "--output",
        outputPath,
      );
    }
    probeArgs.push("--chat", selectedChatTarget.recorderSelector);
    if (!recording) {
      for (const value of args.expect) {
        probeArgs.push("--expect", value);
      }
      if (args.anySutReply) {
        probeArgs.push("--any-sut-reply");
      }
    }
    const probe = ownChild(
      spawn(process.execPath, probeArgs, {
        cwd: repoRoot,
        detached: true,
        env: driverEnv,
        stdio: ["inherit", "pipe", "pipe"],
      }),
    );
    const probeCompletion = watchChildCompletion(probe);
    let recorderStdout = "";
    let recorderStderr = "";
    probe.stdout.setEncoding("utf8");
    probe.stderr.setEncoding("utf8");
    probe.stdout.on("data", (chunk) => {
      recorderStdout = `${recorderStdout}${chunk}`.slice(-64_000);
    });
    probe.stderr.on("data", (chunk) => {
      recorderStderr = `${recorderStderr}${chunk}`.slice(-64_000);
    });
    const persistRecorderLogs = () => {
      if (!evidenceDir) {
        return;
      }
      fs.writeFileSync(path.join(evidenceDir, "recorder.stdout.log"), recorderStdout, {
        mode: 0o600,
      });
      fs.writeFileSync(path.join(evidenceDir, "recorder.stderr.log"), recorderStderr, {
        mode: 0o600,
      });
    };
    currentTelegramRun().preserveEvidence(persistRecorderLogs);
    let recorderReady;
    if (args.scenario) {
      const readiness = waitForRecorderReady(recorderReadyPath, probe, args.recorderReadyTimeoutMs);
      try {
        recorderReady = await readiness;
        leaseHealth.assertHealthy();
      } catch (error) {
        await stopChild(probe);
        await readiness.catch(() => {});
        persistRecorderLogs();
        throw error;
      }
      selectedChatTarget = resolveChatTarget(selectedChatTarget, recorderReady.chatId);
    }
    const scenarioStartedAt = recorderReady?.startedAtUnixMs ?? Date.now();
    let controlsStopped = false;
    const scenarioActionsStopped = () => controlsStopped || Boolean(readActionFailure());
    const gatewayActions = [];
    let followupControlSeq = 0;
    const runFollowupControl = async (command, action) => {
      const seq = ++followupControlSeq;
      writePrivateJson(followupControlCommandPath, {
        seq,
        command,
        ...(action.sessionKey ? { sessionKey: action.sessionKey } : {}),
      });
      const deadline = Date.now() + action.timeoutMs;
      while (Date.now() < deadline) {
        assertScenarioActionsActive();
        const status = readJson(followupControlStatusPath);
        if (status.seq === seq) {
          if (status.status !== "completed") {
            throw new Error(status.error || `Followup control ${command} failed.`);
          }
          return status;
        }
        await currentTelegramRun().sleep(25);
      }
      throw new Error(`Followup control ${command} timed out after ${action.timeoutMs}ms.`);
    };
    const gatewayControl = currentTelegramRun().trackTask(
      (async () => {
        const actions = (args.scenario?.actions ?? [])
          .map((action, index) => ({ action, index }))
          .filter(({ action }) =>
            [
              "restartGateway",
              "patchConfig",
              "systemEvent",
              "cron",
              "command",
              "telegramApiHold",
              "telegramApiReject",
              "telegramApiWaitHeld",
              "telegramApiRelease",
              "followupDrainHold",
              "followupDrainWaitHeld",
              "followupDrainRelease",
            ].includes(action.type),
          )
          .toSorted((left, right) => left.action.atMs - right.action.atMs);
        const backgroundActions = [];
        for (const { action, index } of actions) {
          if (
            !(await waitForScenarioOffset(scenarioStartedAt, action.atMs, scenarioActionsStopped))
          ) {
            break;
          }
          // The recorder owns native reply attribution. Timed controls must not
          // overtake a send whose visible reply has not crossed that boundary.
          const replyBarriers = args.scenario.actions
            .slice(0, index)
            .flatMap((prior, priorIndex) =>
              prior.awaitReply ? [path.join(scenarioBarrierDir, String(priorIndex))] : [],
            );
          while (!scenarioActionsStopped() && replyBarriers.some((file) => !fs.existsSync(file))) {
            await currentTelegramRun().sleep(50);
          }
          const beganAt = Date.now();
          leaseHealth.assertHealthy();
          if (scenarioActionsStopped()) {
            break;
          }
          if (action.type === "cron") {
            const actionRecord = {
              type: action.type,
              elapsedMs: beganAt - scenarioStartedAt,
              durationMs: 0,
              status: "running",
            };
            gatewayActions.push(actionRecord);
            const recordFailure = (error) => {
              actionRecord.durationMs = Date.now() - beganAt;
              actionRecord.status = "failed";
              actionRecord.error = error instanceof Error ? error.message : String(error);
            };
            backgroundActions.push(
              currentTelegramRun().trackTask(
                runCronScenarioAction({
                  repoRoot,
                  gatewayEnv: controlEnv,
                  cronDeliveryTarget: selectedChatTarget.cronDeliveryTarget,
                  message: action.message,
                  bestEffort: action.bestEffort,
                  isStopped: () => controlsStopped,
                  assertActionsActive: assertScenarioActionsActive,
                }).then((result) => {
                  Object.assign(actionRecord, result);
                  actionRecord.durationMs = Date.now() - beganAt;
                  actionRecord.status = "completed";
                }, recordFailure),
              ),
            );
            continue;
          }
          try {
            let telegramApi;
            let followupControl;
            if (action.type === "restartGateway") {
              await stopChild(gateway, action.graceMs);
              if (controlsStopped) {
                throw new Error("Gateway restart cancelled after lease loss.");
              }
              leaseHealth.assertHealthy();
              gateway = await startGateway();
              markScenarioBarrier(scenarioBarrierDir, index);
            } else if (action.type === "patchConfig") {
              gateway = await applyScenarioConfigPatch({
                configPath: temp.configPath,
                patch: action.patch,
                gateway,
                stopGateway: stopChild,
                startGateway,
                markApplied: () => markScenarioBarrier(scenarioBarrierDir, index),
              });
            } else if (action.type === "systemEvent") {
              const result = await runCommand(
                "pnpm",
                ["openclaw", "system", "event", "--text", action.text, "--mode", "now", "--json"],
                { cwd: repoRoot, env: controlEnv, timeoutMs: action.timeoutMs ?? 60_000 },
              );
              if (result.status !== 0 || result.timedOut) {
                throw new Error(result.stderr || result.stdout || "system event failed");
              }
            } else if (action.type === "command") {
              const cwd = {
                repo: repoRoot,
                workspace: temp.workspace,
                state: temp.stateDir,
                root: temp.root,
              }[action.cwd];
              const result = await runCommand(action.argv[0], action.argv.slice(1), {
                cwd,
                env: commandEnv,
                timeoutMs: action.timeoutMs,
              });
              gatewayActions.push(
                summarizeScenarioCommand({
                  action,
                  result,
                  elapsedMs: beganAt - scenarioStartedAt,
                  durationMs: Date.now() - beganAt,
                }),
              );
              continue;
            } else if (action.type === "telegramApiHold") {
              creds.telegramProxy.holdNextResponse({ method: action.method, skip: action.skip });
              telegramApi = { method: action.method, skip: action.skip };
            } else if (action.type === "telegramApiReject") {
              creds.telegramProxy.rejectNextRequest({
                method: action.method,
                family: action.family,
                skip: action.skip,
                bodyIncludes: action.bodyIncludes,
                times: action.times,
                retryAfter: action.retryAfter,
                reset: action.reset,
                description: action.description,
              });
              telegramApi = { method: action.method, skip: action.skip };
            } else if (action.type === "telegramApiWaitHeld") {
              const held = await creds.telegramProxy.waitForHeldResponse(
                action.method,
                action.timeoutMs,
              );
              telegramApi = { method: held.method, ordinal: held.ordinal };
            } else if (action.type === "telegramApiRelease") {
              const held = creds.telegramProxy.releaseHeldResponse();
              telegramApi = {
                method: held.method,
                ordinal: held.ordinal,
                providerRequestsBeforeRelease: countNdjsonRows(requestLog),
              };
            } else if (action.type === "followupDrainHold") {
              followupControl = await runFollowupControl("arm", action);
            } else if (action.type === "followupDrainWaitHeld") {
              followupControl = await runFollowupControl("waitHeld", action);
            } else if (action.type === "followupDrainRelease") {
              followupControl = await runFollowupControl("release", action);
            }
            gatewayActions.push({
              type: action.type,
              elapsedMs: beganAt - scenarioStartedAt,
              durationMs: Date.now() - beganAt,
              status: "completed",
              ...(telegramApi ? { telegramApi } : {}),
              ...(followupControl ? { followupControl } : {}),
            });
          } catch (error) {
            gatewayActions.push({
              type: action.type,
              elapsedMs: beganAt - scenarioStartedAt,
              durationMs: Date.now() - beganAt,
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await Promise.all(backgroundActions);
      })(),
    );
    const gatewayHealth = args.scenario?.health
      ? currentTelegramRun().trackTask(
          sampleGatewayHealth(
            args.gatewayPort,
            args.scenario.health,
            scenarioStartedAt,
            () => controlsStopped,
          ),
        )
      : Promise.resolve([]);
    const probeOutcome = await currentTelegramRun().wait(probeCompletion);
    if (probeOutcome.type === "spawn-error") {
      throw probeOutcome.error;
    }
    const code = probeOutcome.code;
    await stopChild(probe);
    persistRecorderLogs();
    controlsStopped = true;
    await gatewayControl;
    const gatewayHealthSamples = await gatewayHealth;
    readActionFailure();
    if (recording && args.scenario) {
      const summary = readJson(outputPath);
      writePrivateJson(outputPath, {
        ...summary,
        scenario: {
          recorderReady,
          selectedChatTarget,
          ...(actionFailure ? { actionFailure } : {}),
          gatewayActions,
          gatewayHealth: gatewayHealthSamples,
          telegramApiResponseHolds: creds.telegramProxy.getResponseHoldEvents(),
          telegramApiRequestRejections: creds.telegramProxy.getRequestRejectionEvents(),
          telegramApiRequestLog: creds.telegramProxy.getRequestLog(),
        },
      });
    }
    const { exitCode, completed } = summarizeScenarioCompletion(
      code,
      actionFailure,
      gatewayActions,
    );
    const requestRows = countNdjsonRows(requestLog);
    const redactRunnerText = (text) =>
      [creds.sutToken, tester.id, tester.username, sut.id, sut.username, temp.root, repoRoot]
        .filter(Boolean)
        .reduce((redacted, value) => redacted.replaceAll(String(value), "<redacted>"), text);
    return {
      exitCode,
      report: {
        completed,
        credentialSource: creds.credentialSource,
        mode: recording ? "record" : "probe",
        scratchRemovedAfterExit: true,
        mockRequests: requestRows,
        ...(actionFailure
          ? {
              actionFailure: {
                actionType: actionFailure.actionType,
                actionIndex: actionFailure.actionIndex,
                status: actionFailure.status,
                ...(actionFailure.sendOutcome ? { sendOutcome: actionFailure.sendOutcome } : {}),
                error: redactRunnerText(actionFailure.error),
              },
            }
          : {}),
        gatewayActions: gatewayActions.map((action) => ({
          type: action.type,
          status: action.status,
        })),
        gatewayHealthSamples: gatewayHealthSamples.length,
        drainedUpdates: drained.drained,
        gatewayLogTail:
          exitCode === 0 ? "" : redactRunnerText((gateway?.output ?? "").slice(-4000)),
        mockLogTail: exitCode === 0 ? "" : redactRunnerText((mock?.output ?? "").slice(-2000)),
      },
    };
  } finally {
    await stopChild(gateway);
    await stopChild(mock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reportFailure = (error) => {
    // An AggregateError carries the run failure and the cleanup failure; both are needed to diagnose.
    const describe = (value) =>
      value instanceof AggregateError
        ? [value.message, ...value.errors.map((cause) => `  - ${describe(cause)}`)].join("\n")
        : value instanceof Error
          ? value.message
          : String(value);
    console.error(describe(error));
    process.exitCode ||= 1;
  };
  runTelegramCli(main).catch(reportFailure);
}
