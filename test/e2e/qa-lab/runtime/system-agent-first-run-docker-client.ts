import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runGuidedOnboarding } from "../../../../dist/commands/onboard-guided.js";
import { clearConfigCache } from "../../../../dist/config/config.js";
import type { OpenClawConfig } from "../../../../dist/config/types.openclaw.js";
import type { RuntimeEnv } from "../../../../dist/runtime.js";
import { activateSetupInference } from "../../../../dist/setup-inference/setup-inference.js";
import {
  beginLocalOnboarding,
  readLocalOnboardingStateForConfig,
} from "../../../../dist/state/local-onboarding-state.js";
import { createE2eStateDir } from "../../../../scripts/e2e/lib/temp-state-dir.ts";
import type { GuidedOrchestrationFixture } from "../../../../src/commands/onboard-guided-runtime.test-support.js";
import type { GuidedOnboardingDeps } from "../../../../src/commands/onboard-guided.js";
import type { OpenClawConfigWithLegacyRoster } from "../../../../src/config/legacy.roster.js";

type FirstRunSpec = {
  dockerDefaultWorkspace: string;
  askMessage: string;
  askReply: string;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function setEnvValue(key: string, value: string): void {
  Reflect.set(process.env, key, value);
}

function createRuntime(): { runtime: RuntimeEnv; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    runtime: {
      log: (...args) => lines.push(args.join(" ")),
      error: (...args) => lines.push(args.join(" ")),
      exit: (code) => {
        throw new Error(`exit ${code}`);
      },
    },
  };
}

async function readFirstRunSpec(): Promise<FirstRunSpec> {
  return JSON.parse(
    await fs.readFile(
      path.join(process.cwd(), "scripts", "e2e", "system-agent-first-run-spec.json"),
      "utf8",
    ),
  ) as FirstRunSpec;
}

const PACKAGED_CLI_TIMEOUT_MS = 60_000;
const INFERENCE_PROBE_PROMPT = "Reply with the single word OK";
const EXPECTED_PERSISTED_MODEL = "anthropic/claude-opus-5-5";
const GUIDED_SETUP_INTERRUPTION = "first-run fixture interrupted before setup apply";

type PackagedCommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

async function readFakeClaudePromptLines(promptLogPath: string): Promise<string[]> {
  return (await fs.readFile(promptLogPath, "utf8"))
    .split("\n")
    .filter((line) => line.trim().length > 0);
}

function resolveDefaultModel(config: OpenClawConfig): string | undefined {
  const model = config.agents?.defaults?.model;
  return typeof model === "string" ? model : model?.primary;
}

async function installFakeClaudeCli(
  fakeBinDir: string,
  promptLogPath: string,
  spec: FirstRunSpec,
): Promise<void> {
  await fs.mkdir(fakeBinDir, { recursive: true });
  const packageRoot = path.dirname(fakeBinDir);
  const scriptPath = path.join(fakeBinDir, "claude");
  await fs.writeFile(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify({
      name: "@anthropic-ai/claude-code",
      version: "99.0.0",
      private: true,
      bin: { claude: "bin/claude" },
    })}\n`,
  );
  await fs.writeFile(
    scriptPath,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") {',
      '  console.log("99.0.0 (Claude Code)");',
      "  process.exit(0);",
      "}",
      `const promptLogPath = ${JSON.stringify(promptLogPath)};`,
      `const askMessage = ${JSON.stringify(spec.askMessage)};`,
      `const askReply = ${JSON.stringify(spec.askReply)};`,
      "const send = (result) => {",
      '  const session_id = "fake-claude-session";',
      '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id, tools: [] }));',
      "  console.log(",
      "    JSON.stringify({",
      '      type: "assistant",',
      '      message: { role: "assistant", content: [{ type: "text", text: result }] },',
      "      session_id,",
      "    }),",
      "  );",
      "  console.log(",
      "    JSON.stringify({",
      '      type: "result",',
      '      subtype: "success",',
      "      session_id,",
      "      result,",
      "      usage: { input_tokens: 1, output_tokens: 1 },",
      "    }),",
      "  );",
      "  process.exit(0);",
      "};",
      "const answer = (prompt) => {",
      '  fs.appendFileSync(promptLogPath, `${JSON.stringify(prompt)}\\n`, "utf8");',
      '  return prompt.includes(askMessage) ? askReply : "OK";',
      "};",
      "// One-shot probes send plain text and close stdin; agent sessions speak stream-json.",
      'let input = "";',
      'let pending = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      "  input += chunk;",
      "  pending += chunk;",
      "  for (const line of pending.split(/\\r?\\n/u)) {",
      "    let record;",
      "    try {",
      "      record = JSON.parse(line);",
      "    } catch {",
      "      continue;",
      "    }",
      '    if (record?.type === "control_request") {',
      "      console.log(",
      "        JSON.stringify({",
      '          type: "control_response",',
      "          response: {",
      '            subtype: "success",',
      "            request_id: record.request_id,",
      "            response: { commands: [], models: [] },",
      "          },",
      "        }),",
      "      );",
      '    } else if (record?.type === "user") {',
      "      send(answer(JSON.stringify(record)));",
      "    }",
      "  }",
      '  pending = pending.slice(pending.lastIndexOf("\\n") + 1);',
      "});",
      'process.stdin.on("end", () => send(answer(input)));',
    ].join("\n"),
    { mode: 0o755 },
  );
  await fs.chmod(scriptPath, 0o755);
}

async function runPackagedCli(args: string[]): Promise<PackagedCommandResult> {
  const child = spawn("openclaw", args, {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, PACKAGED_CLI_TIMEOUT_MS);
  let code: number | null;
  try {
    code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  if (timedOut) {
    throw new Error(
      `Packaged CLI timed out after ${PACKAGED_CLI_TIMEOUT_MS}ms: openclaw ${args.join(" ")}\n${stdout}\n${stderr}`,
    );
  }
  return { code, stdout, stderr };
}

async function runReleasedPendingRecovery(inferenceConfig: OpenClawConfig) {
  const state = await createE2eStateDir("openclaw-released-pending-", {});
  assert(state.created, "released fixture requires its own state directory");
  state.registerExitCleanup();
  const configPath = path.join(state.stateDir, "openclaw.json");
  const workspace = path.join(state.stateDir, "approved-workspace");
  setEnvValue("OPENCLAW_STATE_DIR", state.stateDir);
  setEnvValue("OPENCLAW_CONFIG_PATH", configPath);
  clearConfigCache();
  const releasedModel = "anthropic/claude-opus-5";
  const defaults = { ...inferenceConfig.agents?.defaults, model: { primary: releasedModel } };
  delete defaults.models;
  const mainEntry = {
    models: { [releasedModel]: { agentRuntime: { id: "claude-cli" } } },
  };
  const releasedConfig: OpenClawConfigWithLegacyRoster = {
    ...structuredClone(inferenceConfig),
    agents: { defaults, entries: { main: { default: true, ...mainEntry } } },
  };
  const securityAcknowledgedAt = releasedConfig.wizard?.securityAcknowledgedAt;
  assert(
    securityAcknowledgedAt &&
      releasedConfig.agents?.defaults?.workspace === undefined &&
      releasedConfig.gateway === undefined &&
      resolveDefaultModel(releasedConfig) === releasedModel,
    "released pending fixture does not match the interrupted inference state",
  );
  await fs.writeFile(configPath, `${JSON.stringify({ wizard: releasedConfig.wizard })}\n`);
  const claimed = beginLocalOnboarding({
    configPath,
    workspace,
    securityAcknowledgedAt,
    runId: "released-interrupted-setup",
  });
  await fs.writeFile(configPath, `${JSON.stringify(releasedConfig, null, 2)}\n`);
  const before = readLocalOnboardingStateForConfig(configPath, releasedConfig);
  assert(
    before?.status === "pending" &&
      before.runId === claimed.runId &&
      before.workspace === workspace &&
      before.teamCoordinatorId === undefined &&
      before.securityAcknowledgedAt === securityAcknowledgedAt,
    "released pending fixture did not retain its approved owner",
  );
  console.log("OpenClaw released pending recovery preconditions passed");

  const doctor = await runPackagedCli(["doctor", "--fix", "--non-interactive"]);
  assert(doctor.code === 0, "packaged Doctor failed to migrate the released roster");
  clearConfigCache();
  const migrated: OpenClawConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
  const pending = readLocalOnboardingStateForConfig(configPath, migrated);
  assert(
    pending?.status === "pending" &&
      pending.runId === claimed.runId &&
      pending.workspace === workspace &&
      pending.securityAcknowledgedAt === securityAcknowledgedAt &&
      isDeepStrictEqual(migrated.agents?.entries, { main: mainEntry }) &&
      resolveDefaultModel(migrated) === releasedModel &&
      migrated.agents?.defaults?.workspace === undefined,
    "Doctor did not preserve the released runtime and approved pending setup",
  );
  console.log("OpenClaw released pending recovery passed");
}

type GuidedFixtures = Pick<GuidedOrchestrationFixture, "createPrompter" | "applySetup">;
export let createClackPrompter: GuidedFixtures["createPrompter"];
export let applySystemAgentSetup: GuidedFixtures["applySetup"];

async function runGuidedFixture(
  opts: Parameters<typeof runGuidedOnboarding>[0],
  runtime: RuntimeEnv,
  { createPrompter, applySetup, ...deps }: Required<GuidedFixtures> & GuidedOnboardingDeps,
) {
  const owner = new URL("../../../../dist/commands/onboard-guided.js", import.meta.url);
  const source = await fs.readFile(owner, "utf8");
  const imports = new Set(source.match(/\.\.\/(?:clack-prompter|setup-apply)-[\w-]+\.mjs/gu));
  for (const name of ["clack-prompter", "setup-apply"]) {
    assert(
      [...imports].some((id) => id.startsWith(`../${name}-`)),
      `packaged onboarding is missing the ${name} fixture boundary`,
    );
  }
  createClackPrompter = createPrompter;
  applySystemAgentSetup = applySetup;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === owner.href && imports.has(specifier)) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  try {
    await runGuidedOnboarding(opts, runtime, deps);
  } finally {
    hooks.deregister();
    createClackPrompter = undefined;
    applySystemAgentSetup = undefined;
  }
}

async function main() {
  const spec = await readFirstRunSpec();
  const tempState = await createE2eStateDir("openclaw-system-agent-first-run-");
  tempState.registerExitCleanup();
  const stateDir = tempState.stateDir;
  const configPath = process.env.OPENCLAW_CONFIG_PATH ?? path.join(stateDir, "openclaw.json");
  const fakeBinDir = path.join(stateDir, "fake-claude-package", "bin");
  const promptLogPath = path.join(stateDir, "fake-claude-prompts.jsonl");
  setEnvValue("OPENCLAW_STATE_DIR", stateDir);
  setEnvValue("OPENCLAW_CONFIG_PATH", configPath);
  setEnvValue("PATH", `${fakeBinDir}:${process.env.PATH ?? ""}`);
  Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
  Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.mkdir(stateDir, { recursive: true });

  const firstRun = await runPackagedCli([]);
  assert(
    firstRun.code === 1 && firstRun.stderr.includes("Onboarding needs an interactive TTY."),
    `fresh bare OpenClaw invocation did not route to onboarding: ${firstRun.stdout}\n${firstRun.stderr}`,
  );

  const blocked = await runPackagedCli(["setup", "--message", "overview"]);
  assert(blocked.code === 1, "OpenClaw did not fail closed without inference");
  assert(
    `${blocked.stdout}\n${blocked.stderr}`.includes("openclaw onboard"),
    "blocked OpenClaw did not direct the user to inference onboarding",
  );

  await installFakeClaudeCli(fakeBinDir, promptLogPath, spec);
  const activationRuntime = createRuntime();
  const guided: {
    activation?: Awaited<ReturnType<typeof activateSetupInference>>;
    interruptions: number;
    handoffs: number;
    choices: string[];
    runId?: string;
  } = { interruptions: 0, handoffs: 0, choices: [] };
  await runGuidedFixture({ workspace: spec.dockerDefaultWorkspace }, activationRuntime.runtime, {
    createPrompter: () => ({
      intro: async () => {},
      outro: async () => {},
      note: async (message) => {
        activationRuntime.lines.push(message);
      },
      select: async ({ options }) => {
        const choice = options.find(({ value }) =>
          ["quick", "one", "detected-ai", "candidate:claude-cli"].includes(String(value)),
        );
        assert(choice, "guided onboarding offered an unexpected selection");
        const value = String(choice.value);
        assert(!guided.choices.includes(value), `guided onboarding repeated ${value}`);
        guided.choices.push(value);
        return choice.value;
      },
      multiselect: async () => {
        throw new Error("guided onboarding requested an unexpected multiselect");
      },
      text: async () => {
        throw new Error("guided onboarding requested unexpected text");
      },
      confirm: async () => {
        throw new Error("guided onboarding requested an unexpected confirmation");
      },
      progress: () => ({ update: () => {}, stop: () => {} }),
    }),
    activate: async (params) => {
      assert(!guided.activation, "guided onboarding repeated inference activation");
      assert(params.kind === "claude-cli", "guided onboarding selected a different runtime");
      guided.activation = await activateSetupInference(params);
      if (!guided.activation.ok) {
        throw new Error(`fake Claude inference activation failed: ${guided.activation.status}`);
      }
      return guided.activation;
    },
    applySetup: async (params, hooks) => {
      assert(guided.interruptions === 0, "guided onboarding repeated setup apply");
      assert(
        params.workspace === spec.dockerDefaultWorkspace &&
          params.allowWorkspaceChange === true &&
          typeof params.assertCommitPreconditions === "function",
        "guided onboarding did not authorize its pending workspace",
      );
      const config = JSON.parse(await fs.readFile(configPath, "utf8")) as OpenClawConfig;
      const owner = readLocalOnboardingStateForConfig(configPath, config);
      assert(
        owner?.status === "pending" &&
          owner.workspace === spec.dockerDefaultWorkspace &&
          owner.teamCoordinatorId === undefined &&
          owner.securityAcknowledgedAt === config.wizard?.securityAcknowledgedAt,
        "guided onboarding reached setup without its ordinary pending owner",
      );
      params.assertCommitPreconditions(config);
      hooks?.beforePersistentApply?.();
      guided.runId = owner.runId;
      guided.interruptions += 1;
      throw new Error(GUIDED_SETUP_INTERRUPTION);
    },
    runChat: async (workspace, runtime, acceptRisk, agentName) => {
      assert(
        guided.interruptions === 1 &&
          workspace === spec.dockerDefaultWorkspace &&
          runtime === activationRuntime.runtime &&
          acceptRisk &&
          agentName === undefined,
        "guided onboarding did not hand its interrupted setup to recovery chat",
      );
      guided.handoffs += 1;
    },
  });
  assert(
    guided.interruptions === 1 &&
      guided.handoffs === 1 &&
      guided.choices[0] === "quick" &&
      guided.choices[1] === "one" &&
      guided.choices[2] === "detected-ai" &&
      activationRuntime.lines.filter((line) => line.includes(GUIDED_SETUP_INTERRUPTION)).length ===
        1,
    "guided onboarding did not reach the identified pre-apply interruption",
  );
  const activation = guided.activation;
  assert(activation?.ok, "guided onboarding did not activate inference");
  assert(
    activation.modelRef === EXPECTED_PERSISTED_MODEL,
    `activation selected the wrong model: ${activation.modelRef}`,
  );
  const inferenceConfig = JSON.parse(await fs.readFile(configPath, "utf8")) as OpenClawConfig;
  const pendingOwner = readLocalOnboardingStateForConfig(configPath, inferenceConfig);
  assert(
    pendingOwner?.status === "pending" &&
      pendingOwner.runId === guided.runId &&
      pendingOwner.workspace === spec.dockerDefaultWorkspace &&
      pendingOwner.teamCoordinatorId === undefined &&
      pendingOwner.securityAcknowledgedAt === inferenceConfig.wizard?.securityAcknowledgedAt &&
      inferenceConfig.wizard?.accessMode === "full",
    "guided onboarding did not persist its ordinary pending owner and consent",
  );
  const persistedModel = resolveDefaultModel(inferenceConfig);
  assert(
    persistedModel === EXPECTED_PERSISTED_MODEL,
    `activation persisted model ${persistedModel}; expected ${EXPECTED_PERSISTED_MODEL}`,
  );
  const persistedRuntime =
    inferenceConfig.agents?.defaults?.models?.[EXPECTED_PERSISTED_MODEL]?.agentRuntime?.id;
  assert(
    persistedRuntime === "claude-cli",
    `activation pinned ${EXPECTED_PERSISTED_MODEL} to runtime ${persistedRuntime}; expected claude-cli`,
  );
  assert(
    inferenceConfig.agents?.defaults?.workspace === undefined &&
      inferenceConfig.gateway === undefined,
    "inference activation configured the rest before OpenClaw started",
  );
  const activationPrompts = await fs.readFile(promptLogPath, "utf8");
  assert(
    activationPrompts.includes(INFERENCE_PROBE_PROMPT),
    "inference activation did not send the live model probe",
  );

  const ask = await runPackagedCli(["setup", "--message", spec.askMessage]);
  const askOutput = `${ask.stdout}\n${ask.stderr}`;
  assert(
    ask.code === 0 && askOutput.includes(spec.askReply),
    `Ask OpenClaw did not answer through an ordinary session: ${askOutput}`,
  );
  const askPrompts = await fs.readFile(promptLogPath, "utf8");
  assert(
    askPrompts.includes(spec.askMessage),
    "Ask OpenClaw did not send the question to the activated model",
  );

  console.log("OpenClaw fresh guided first-run baseline passed");
  await runReleasedPendingRecovery(inferenceConfig);
  console.log("OpenClaw first-run Docker E2E passed");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
