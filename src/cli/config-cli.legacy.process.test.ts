import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import {
  createBuiltRuntime,
  runBuiltRuntime,
} from "../commands/doctor-config-preflight.process.test-support.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { parseConfigFailureFacts } from "../infra/update-failure-facts.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { updateRunStepsFromResultStep } from "../infra/update-run-step.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { getCliProcessTestTimeout } from "./cli-process-child.test-helpers.js";

const fixtures = createFixtureLifetime();
const childTimeoutMs = 60_000;
let runtimeRoot: string;
let compileCache: string;

beforeAll(() => {
  const entry = resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli);
  runtimeRoot = createBuiltRuntime(
    fixtures.createTempDir("config-legacy-runtime-"),
    path.dirname(fileURLToPath(entry)),
  );
  compileCache = fixtures.createTempDir("config-legacy-compile-cache-");
});
afterAll(() => fixtures.cleanup());

it.each([
  ["config", "validate", "--json"],
  ["config", "get", "gateway.mode", "--json"],
])(
  "reports removed settings through %j without changing config or creating state",
  async (...args) => {
    const home = fixtures.createTempDir("config-legacy-home-");
    const configPath = path.join(home, "openclaw.json");
    const stateDir = path.join(home, "state");
    const tmpDir = path.join(home, "tmp");
    fs.mkdirSync(tmpDir);
    const original = JSON.stringify({
      gateway: { mode: "local" },
      skills: { workshop: { approvalPolicy: "pending" } },
    });
    fs.writeFileSync(configPath, original);
    const result = await fixtures.track(
      runBuiltRuntime(
        runtimeRoot,
        {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          OPENCLAW_HOME: home,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_NO_RESPAWN: "1",
          OPENCLAW_HIDE_BANNER: "1",
          TMPDIR: tmpDir,
          NODE_COMPILE_CACHE: compileCache,
          NODE_DISABLE_COMPILE_CACHE: undefined,
          VITEST: undefined,
          VITEST_POOL_ID: undefined,
          VITEST_WORKER_ID: undefined,
        },
        args,
        childTimeoutMs,
      ),
    );
    expect(result.code, result.stderr).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.error.message).toMatch(/^OpenClaw config is invalid: [^\n]+$/);
    expect(output.repairHint).toContain("openclaw doctor --fix");
    expect(output.issues).toContainEqual(
      expect.objectContaining({
        path: "skills",
        message: expect.stringContaining("workshop"),
      }),
    );
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    expect(fs.existsSync(stateDir)).toBe(false);
  },
  getCliProcessTestTimeout(childTimeoutMs),
);

it(
  "omits recorder labels while preserving setting subjects from real config validation",
  async () => {
    const home = fixtures.createTempDir("config-validation-keys-");
    const configPath = path.join(home, "openclaw.json");
    const stateDir = path.join(home, "state");
    const original = JSON.stringify({
      gateway: {
        port: "synthetic-private-config-value",
        auth: { rateLimit: { maxAttempts: "synthetic-private-config-value" } },
      },
    });
    fs.writeFileSync(configPath, original);
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OPENCLAW_HOME: home,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_HIDE_BANNER: "1",
      NODE_COMPILE_CACHE: compileCache,
      NODE_DISABLE_COMPILE_CACHE: undefined,
      VITEST: undefined,
      VITEST_POOL_ID: undefined,
      VITEST_WORKER_ID: undefined,
    };
    const result = await fixtures.track(
      runBuiltRuntime(runtimeRoot, env, ["config", "validate", "--json"], childTimeoutMs),
    );
    expect(result.code, result.stderr).toBe(1);
    const facts = parseConfigFailureFacts(result.stdout, env);
    expect(facts.map((fact) => fact.affectedKey)).toEqual([
      "gateway.port",
      "gateway.auth.rateLimit.maxAttempts",
    ]);
    expect(new Set(facts.map((fact) => fact.message)).size).toBe(1);
    const steps = updateRunStepsFromResultStep({
      name: "post-update verification",
      exitCode: 1,
      failureFacts: facts,
    });
    const raw = JSON.stringify({ facts, steps });
    const summary = renderUpdateRunSummary({
      status: "failed",
      reason: "post-update-plugins",
      steps,
    });
    for (const fact of facts) {
      expect(fact.message).toMatch(/expected number/u);
      expect(summary.split(`${fact.affectedKey}: ${fact.message}`)).toHaveLength(2);
    }
    expect(summary).not.toMatch(
      /Failing check|Exit code:|candidate-config-failed|synthetic-private-config-value/u,
    );
    expect(summary).toContain("openclaw triage");
    expect(JSON.stringify({ facts, steps })).toBe(raw);
    expect(raw).not.toContain("synthetic-private-config-value");
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    expect(fs.existsSync(stateDir)).toBe(false);
  },
  getCliProcessTestTimeout(childTimeoutMs),
);
