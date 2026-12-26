import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as notes from "../../packages/terminal-core/src/note.js";
import * as workspaceAliases from "../agents/workspace-alias-rebind.js";
import {
  mergeWorkspaceSetupState,
  readWorkspaceStateSnapshot,
  replaceWorkspaceAttestation,
} from "../agents/workspace-state-store.js";
import * as commands from "../cli/command-format.js";
import { loadCliDotEnv } from "../cli/dotenv.js";
import { applyCliProfileEnv } from "../cli/profile.js";
import { applyConfigEnvVars } from "../config/config-env-vars.js";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { readConfigSnapshotBeforeEngineSelection } from "../config/io.factory.js";
import { resolveConfigPathCandidate, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createDoctorPrompter, type DoctorPrompter } from "./doctor-prompter.js";
import {
  collectRepointedWorkspaceAliasFindings,
  createWorkspaceAliasMigrationRepair,
} from "./doctor-workspace-alias.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

let testState: OpenClawTestState | undefined;

beforeEach(async () => {
  testState = await createOpenClawTestState({ prefix: "doctor-alias-" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeOpenClawStateDatabaseForTest();
  await testState?.cleanup();
  testState = undefined;
});

function buildPrompter(confirm = async () => false, shouldRepair = true): DoctorPrompter {
  return {
    ...createDoctorPrompter({
      runtime: createTestRuntime(),
      options: { repair: shouldRepair, nonInteractive: true },
    }),
    confirmAutoFix: vi.fn(async () => true),
    confirmRuntimeRepair: vi.fn(confirm),
  };
}

function buildAliasCfg(aliasPath: string, other?: string): OpenClawConfig {
  const entries = {
    main: { workspace: aliasPath },
    ...(other ? { legacy: { workspace: other } } : {}),
  };
  return { agents: { entries } };
}

function runWorkspaceRepair(cfg: OpenClawConfig, prompter: DoctorPrompter) {
  return createWorkspaceAliasMigrationRepair(prompter)!(cfg);
}

function link(target: string, alias: string) {
  fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
}
async function expectState(directory: string, exists: boolean) {
  expect((await readWorkspaceStateSnapshot(directory)).setupExists).toBe(exists);
}
async function repointAlias(params: { seedAttestedFile?: boolean; name?: string } = {}) {
  const original = params.name ? testState!.path(params.name, "original") : testState!.workspaceDir;
  const localPath = (name: string) => testState!.path(params.name ?? "", name);
  const alias = localPath("workspace-link");
  const replacement = localPath("replacement-workspace");
  fs.mkdirSync(original, { recursive: true });
  link(original, alias);
  await mergeWorkspaceSetupState(alias, { bootstrapSeededAt: "2026-07-16T01:00:00.000Z" }, 1_000);
  if (params.seedAttestedFile) {
    const content = "seeded bootstrap content";
    fs.writeFileSync(path.join(original, "BOOTSTRAP.md"), content);
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    await replaceWorkspaceAttestation({
      workspaceDir: alias,
      attestedAtMs: 1_000,
      generatedHashes: new Map([["BOOTSTRAP.md", hash]]),
      nowMs: 1_000,
    });
  }
  fs.renameSync(original, replacement);
  fs.unlinkSync(alias);
  link(replacement, alias);
  return { alias, original, replacement };
}

function selectProfile(profile?: string, port?: string, container?: string) {
  vi.stubEnv("OPENCLAW_PROFILE", profile);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", port);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", container);
  vi.stubEnv("OPENCLAW_CLI_CONTAINER_BYPASS", container ? "1" : undefined);
  vi.spyOn(process, "cwd").mockReturnValue(testState!.root);
}

async function expectRepairHint(cli?: string, config: OpenClawConfig = {}) {
  const note = vi.spyOn(notes, "note").mockImplementation(() => {});
  const cfg = { ...config, ...buildAliasCfg((await repointAlias()).alias) };
  const hint = (await collectRepointedWorkspaceAliasFindings(cfg))[0]!.fixHint;
  const expected = cli
    ? `\`${cli} doctor --fix\` and confirm the move, or use \`${cli} doctor --fix --force\``
    : "rerun with the same selection and environment using `doctor --fix` and confirm the move, or use `doctor --fix --force`";
  expect(hint).toContain(expected);
  await expect(runWorkspaceRepair(cfg, buildPrompter())).rejects.toThrow(hint);
  expect(note).toHaveBeenCalledWith(expect.stringContaining(hint), "Workspace");
}

it.each([
  { cli: "openclaw" },
  { cli: "openclaw --profile default", profile: "work", explicit: "default" },
  { cli: "openclaw --profile dev", explicit: "dev", dotenv: "OPENCLAW_GATEWAY_PORT=19442" },
  { cli: "openclaw --profile dev", explicit: "dev", port: "19442" },
  { cli: "openclaw --container demo", container: "demo" },
  { dotenv: "OPENCLAW_CONTAINER_HINT=demo\nOPENCLAW_CLI_CONTAINER_BYPASS=1" },
  { dotenv: "OPENCLAW_CONTAINER_HINT=demo" },
  { config: { env: { OPENCLAW_CONTAINER_HINT: "demo" } } },
  { profile: "work", dotenv: "OPENCLAW_STATE_DIR=~/custom-state" },
  { profile: "work", dotenv: "OPENCLAW_HOME=~/other" },
  {
    profile: "work",
    dotenv:
      "OPENCLAW_STATE_DIR=~/.openclaw-work\nOPENCLAW_CONFIG_PATH=~/.openclaw-work/openclaw.json",
  },
  { profile: "dev", dotenv: "OPENCLAW_GATEWAY_PORT=19442" },
  { explicit: "dev", port: "19442", dotenv: "OPENCLAW_GATEWAY_PORT=19442" },
  { profile: "dev", config: { gateway: { port: 19442 } } },
  { profile: "dev", config: { env: { vars: { OPENCLAW_GATEWAY_PORT: "19442" } } } },
])(
  "repair hint for %o",
  async ({ cli, profile, explicit, port, container, dotenv, config = {} }) => {
    selectProfile(profile, port, container);
    if (explicit) {
      applyCliProfileEnv({ profile: explicit });
    }
    if (dotenv) {
      fs.mkdirSync(resolveStateDir(), { recursive: true });
      fs.writeFileSync(path.join(resolveStateDir(), ".env"), dotenv);
      loadCliDotEnv();
    }
    applyConfigEnvVars(config);
    await expectRepairHint(cli, config);
  },
);

it("keeps the inherited profile when bootstrap config changes home", async () => {
  selectProfile("work");
  applyConfigEnvVars({ env: { vars: { OPENCLAW_HOME: testState!.path("other") } } });
  await expectRepairHint();
});

it.each(["work", "default", "include"])(
  "keeps selectors redirected by the %s bootstrap config",
  async (origin) => {
    selectProfile(origin === "default" ? undefined : "work");
    const home = testState!.path("other");
    const state = path.join(home, ".openclaw-work");
    const vars = {
      ...(origin === "default" ? { OPENCLAW_PROFILE: "work" } : {}),
      OPENCLAW_HOME: home,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
    };
    const bootstrap = path.relative(testState!.stateDir, resolveConfigPathCandidate());
    if (origin === "include") {
      await testState!.writeJson(path.join(path.dirname(bootstrap), "env.json"), { vars });
    }
    await testState!.writeJson(bootstrap, {
      env: origin === "include" ? { $include: "env.json" } : { vars },
    });
    await testState!.writeJson(
      path.relative(testState!.stateDir, vars.OPENCLAW_CONFIG_PATH),
      buildAliasCfg(testState!.path("workspace-link")),
    );
    const snapshot = await readConfigSnapshotBeforeEngineSelection(process.env, {
      isolateEnv: false,
    });
    expect(snapshot.path).toBe(vars.OPENCLAW_CONFIG_PATH);
    expect(snapshot.config.env).toBeUndefined();
    await expectRepairHint(undefined, snapshot.config);
  },
);

it.each(["dotenv", "config"])(
  "keeps local container markers when %s redirects state",
  async (source) => {
    selectProfile();
    const state = testState!.path("local");
    const vars = {
      OPENCLAW_CONTAINER_HINT: "demo",
      OPENCLAW_CLI_CONTAINER_BYPASS: "1",
      OPENCLAW_STATE_DIR: state,
    };
    if (source === "dotenv") {
      await testState!.writeText(
        ".env",
        Object.entries(vars)
          .map(([key, value]) => key + "='" + value + "'")
          .join("\n"),
      );
      loadCliDotEnv();
    } else {
      await testState!.writeConfig({ env: { vars } });
      await readConfigSnapshotBeforeEngineSelection(process.env, { isolateEnv: false });
    }
    expect(resolveStateDir()).toBe(state);
    await expectRepairHint();
  },
);

it("preserves the workspace fallback when the shell only supplies a profile", async () => {
  selectProfile("work");
  const template = path.join("${OPENCLAW_STATE_DIR:-" + testState!.root + "}", "workspace-link");
  expect(resolveConfigEnvVars(template)).toBe(testState!.path("workspace-link"));
  await expectRepairHint();
  applyCliProfileEnv({ profile: "work" });
  expect(resolveConfigEnvVars(template)).toBe(path.join(resolveStateDir(), "workspace-link"));
});

it("preserves an explicitly selected profile through a symlinked home", async () => {
  selectProfile();
  link(testState!.home, testState!.path("home-link"));
  vi.stubEnv("OPENCLAW_HOME", testState!.path("home-link"));
  applyCliProfileEnv({ profile: "work" });
  await expectRepairHint("openclaw --profile work");
});

it.each([false, true])("keeps the include base for reverse link %s", async (reverse) => {
  selectProfile("work");
  const standard = resolveStateDir();
  const other = testState!.statePath("work");
  const target = reverse ? standard : other;
  fs.mkdirSync(target, { recursive: true });
  link(target, reverse ? other : standard);
  vi.stubEnv("OPENCLAW_STATE_DIR", reverse ? other : standard);
  const config = path.join(target, "openclaw.json");
  fs.writeFileSync(path.join(target, ".env"), `OPENCLAW_CONFIG_PATH='${config}'`);
  loadCliDotEnv();
  expect(resolveConfigPathCandidate()).toBe(config);
  expect(path.dirname(resolveStateDir())).not.toBe(path.dirname(target));
  await expectRepairHint();
});

it("keeps findings available when recovery command formatting fails", async () => {
  vi.spyOn(commands, "formatRecoveryCommand").mockImplementation(() => {
    throw new Error("unavailable selection");
  });
  await expectRepairHint();
});

it.each(["configuration", "target"])("rechecks %s after confirmation", async (change) => {
  const { alias, original, replacement } = await repointAlias({ seedAttestedFile: true });
  const cfg = buildAliasCfg(alias);
  const target = change === "target" ? testState!.path("changed-target") : replacement;
  if (change === "configuration") {
    await testState!.writeConfig(cfg);
  } else {
    fs.mkdirSync(target);
  }
  const prompter = buildPrompter(async () => {
    if (change === "configuration") {
      await testState!.writeConfig(buildAliasCfg(alias, original));
    } else {
      fs.unlinkSync(alias);
      link(target, alias);
    }
    return true;
  });
  await expect(runWorkspaceRepair(cfg, prompter)).rejects.toThrow();
  await expectState(original, true);
  await expectState(target, false);
});

it("shares one private snapshot across alias findings and rereads committed repairs", async () => {
  const aliases = [];
  for (const name of ["first", "second", "third"]) {
    aliases.push(await repointAlias({ name }));
  }
  const entries = aliases.map(({ alias }, i) => ["agent-" + i, { workspace: alias }]);
  const cfg: OpenClawConfig = { agents: { entries: Object.fromEntries(entries) } };
  const prepare = vi.spyOn(snapshots, "startSqliteReadOnlyLocationAsync");
  const inspect = async () => {
    closeOpenClawStateDatabaseForTest();
    prepare.mockClear();
    const findings = await withArtifactPreservingStateReads(() =>
      collectRepointedWorkspaceAliasFindings(cfg),
    );
    expect(prepare).toHaveBeenCalledOnce();
    const location = (await prepare.mock.results[0]!.value.result).location;
    expect(fs.existsSync(location)).toBe(false);
    return { findings, location };
  };
  const first = await inspect();
  expect(first.findings).toMatchObject(
    aliases.map(({ alias }) => ({
      checkId: "core/doctor/workspace-alias",
      severity: "warning",
      fixHint: expect.stringContaining("doctor --fix"),
      message: expect.stringContaining(alias),
    })),
  );

  const firstAlias = aliases[0]!.alias;
  expect(
    await workspaceAliases.rebindRepointedWorkspaceAlias(
      firstAlias,
      workspaceAliases.detectRepointedWorkspaceAlias(firstAlias)!,
      {},
      aliases.map(({ alias }) => alias),
    ),
  ).toBe("rebound");
  const next = await inspect();
  expect(next.findings.map(({ message }) => message)).toEqual(
    aliases.slice(1).map(({ alias }) => expect.stringContaining(alias)),
  );
  expect(next.location).not.toBe(first.location);
});

it("requires explicit confirmation even when generated hashes match", async () => {
  const { alias, original } = await repointAlias({ seedAttestedFile: true });
  const prompter = buildPrompter();

  await expect(runWorkspaceRepair(buildAliasCfg(alias), prompter)).rejects.toThrow();

  expect(prompter.confirmAutoFix).not.toHaveBeenCalled();
  expect(prompter.confirmRuntimeRepair).toHaveBeenCalledOnce();
  await expectState(original, true);

  const approving = buildPrompter(async () => true);
  await runWorkspaceRepair(buildAliasCfg(alias), approving);
  const snapshot = await readWorkspaceStateSnapshot(alias);
  expect(snapshot).toMatchObject({
    setupExists: true,
    setup: { bootstrapSeededAt: "2026-07-16T01:00:00.000Z" },
  });

  const secondPrompter = buildPrompter();
  await runWorkspaceRepair(buildAliasCfg(alias), secondPrompter);
  expect(secondPrompter.confirmRuntimeRepair).not.toHaveBeenCalled();
});

it.each(["target", "agent", "diagnostic"])("leaves state untouched for %s", async (owner) => {
  const { alias, original, replacement } = await repointAlias({
    seedAttestedFile: owner === "diagnostic",
  });
  if (owner === "target") {
    await mergeWorkspaceSetupState(
      replacement,
      { bootstrapSeededAt: "2026-07-16T02:00:00.000Z" },
      2_000,
    );
  }
  const prompter = buildPrompter(async () => true, owner !== "diagnostic");
  const cfg = buildAliasCfg(alias, owner === "agent" ? original : undefined);
  if (owner === "diagnostic") {
    expect(createWorkspaceAliasMigrationRepair(prompter)).toBeUndefined();
  } else {
    await expect(runWorkspaceRepair(cfg, prompter)).rejects.toThrow();
  }
  expect(prompter.confirmAutoFix).not.toHaveBeenCalled();
  expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
  await expectState(original, true);
  if (owner === "target") {
    await expectState(replacement, true);
  }
});
