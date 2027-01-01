import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { loadPersistedAuthProfileStoreAtDatabasePath } from "../agents/auth-profiles/persisted.js";
import { updateAuthProfileStoreWithLock } from "../agents/auth-profiles/store-runtime.js";
import { assertAgentHarnessRunAdmission } from "../agents/embedded-agent-runner/run/session-bootstrap.js";
import { resolveRunWorkspaceDir } from "../agents/workspace-run.js";
import type { OnboardOptions } from "../commands/onboard-types.js";
import {
  createTestConfigFileStore,
  createThrowingTestRuntime,
} from "../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import {
  readClientCredentialReceipt,
  writeClientCredentialReceipt,
} from "../infra/client-credential-readiness.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "../infra/device-identity-material.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { summarizeMigrationItems } from "../plugin-sdk/migration.js";
import type {
  MigrationApplyResult,
  MigrationConfigRuntime,
  MigrationPlan,
  MigrationProviderContext,
  MigrationProviderPlugin,
} from "../plugins/types.js";
import {
  listOpenClawRegisteredAgentDatabases,
  registerOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { captureEnv } from "../test-utils/env.js";
import { WizardNavigationError, type WizardPrompter, type WizardSelectParams } from "./prompts.js";

const mocks = vi.hoisted(() => ({
  canonicalMutateConfigFile: vi.fn(),
  provider: undefined as MigrationProviderPlugin | undefined,
  origin: "global" as "global" | "bundled",
  verify: vi.fn(),
  runEmbedded: vi.fn<typeof import("../agents/embedded-agent.js").runEmbeddedAgent>(),
}));

vi.mock("../plugins/migration-provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/migration-provider-runtime.js")>()),
  withPluginMigrationProviders: async (
    _params: unknown,
    run: Parameters<
      typeof import("../plugins/migration-provider-runtime.js").withPluginMigrationProviders
    >[1],
  ) =>
    await run(
      mocks.provider ? [mocks.provider] : [],
      mocks.provider
        ? [{ pluginId: "migrate-claude", origin: mocks.origin, provider: mocks.provider }]
        : [],
    ),
}));

vi.mock("./setup.inference-verification.js", () => ({
  offerLiveModelVerification: mocks.verify,
}));

vi.mock("../agents/embedded-agent.js", () => ({ runEmbeddedAgent: mocks.runEmbedded }));

vi.mock("../config/mutate.js", () => ({
  mutateConfigFile: mocks.canonicalMutateConfigFile,
}));

import { runSetupMigrationImport } from "./setup.migration-import.js";
import "../system-agent/setup-inference.js";

const { offerLiveModelVerification } = await vi.importActual<
  typeof import("./setup.inference-verification.js")
>("./setup.inference-verification.js");

const tempRoots = createTempDirTracker();
let environment: ReturnType<typeof captureEnv>;
let fixture: Awaited<ReturnType<typeof createImportFixture>>;

function prompter(): WizardPrompter {
  return createWizardPrompter({ confirm: vi.fn(async () => true) }, { defaultSelect: "claude" });
}

function importedCredential(database: string) {
  return loadPersistedAuthProfileStoreAtDatabasePath(database, "agent")?.profiles[
    "openai:imported"
  ];
}

async function mutateConfig(
  ctx: MigrationProviderContext,
  mutate: (draft: OpenClawConfig) => void,
) {
  assert(ctx.configRuntime, "missing config runtime");
  await ctx.configRuntime.mutateConfigFile({
    base: "runtime",
    afterWrite: { mode: "none", reason: "migration test" },
    mutate,
  });
}

function provider(params: {
  id?: string;
  source: string;
  mutateDuringApply?: (ctx: MigrationProviderContext) => Promise<void>;
  deferred?: boolean;
  retrySafeDeferred?: boolean;
  deferredItemIds?: string[];
  onDeferredApply?: (
    itemId: string,
    ctx: MigrationProviderContext,
  ) => Promise<"error" | "migrated">;
}): MigrationProviderPlugin {
  const id = params.id ?? "claude";
  return {
    id,
    label: "Claude",
    ...(params.deferred && params.retrySafeDeferred !== false
      ? { deferredApply: { retrySafe: true as const } }
      : {}),
    async plan(ctx) {
      const source = ctx.source ?? params.source;
      const workspace = ctx.config.agents?.defaults?.workspace;
      assert(workspace, "missing workspace");
      const items: MigrationPlan["items"] = [
        {
          id: "workspace:memory",
          kind: "memory",
          action: "copy",
          status: "planned",
          source,
          target: path.join(workspace, "MEMORY.md"),
        },
      ];
      if (params.deferred) {
        for (const itemId of params.deferredItemIds ?? ["plugin:calendar"]) {
          items.push({
            id: itemId,
            kind: "plugin",
            action: "install",
            status: "planned",
            applyPhase: "after-promotion",
            target: `plugins.entries.codex.config.codexPlugins.plugins.${itemId}`,
          });
        }
      }
      return {
        providerId: id,
        source,
        target: workspace,
        items,
        summary: summarizeMigrationItems(items),
      };
    },
    async apply(ctx, plan): Promise<MigrationApplyResult> {
      assert(plan, "missing plan");
      const items = plan.items.map((item) => ({ ...item }));
      for (const item of items) {
        if (item.status === "planned" && item.id === "workspace:memory") {
          await fs.mkdir(path.dirname(item.target!), { recursive: true });
          await fs.copyFile(item.source!, item.target!);
          item.status = "migrated";
        } else if (item.status === "planned" && item.applyPhase === "after-promotion") {
          const status = (await params.onDeferredApply?.(item.id, ctx)) ?? "error";
          item.status = status;
          if (status === "error") {
            item.reason = "activation failed";
          }
        }
      }
      await params.mutateDuringApply?.(ctx);
      return {
        ...plan,
        items,
        summary: summarizeMigrationItems(items),
        reportDir: ctx.reportDir,
      };
    },
  };
}

async function createImportFixture() {
  const root = await fs.realpath(tempRoots.make("openclaw-migration-transaction-"));
  const stateDir = path.join(root, "openclaw-state");
  const workspace = path.join(stateDir, "workspace");
  const memoryFile = path.join(workspace, "MEMORY.md");
  const source = path.join(root, "source-memory.md");
  await fs.writeFile(source, "remember this\n", "utf8");
  const currentConfig: { value: OpenClawConfig } = { value: {} };
  process.env.OPENCLAW_STATE_DIR = stateDir;
  mocks.provider = provider({ source });
  return {
    root,
    source,
    workspace,
    currentConfig,
    install: (options: Omit<Parameters<typeof provider>[0], "source"> = {}) =>
      (mocks.provider = provider({ source, ...options })),
    run: (
      interactivePrompter?: WizardPrompter,
      options: Partial<OnboardOptions> = {},
      continueOnboarding = true,
    ) =>
      runSetupMigrationImport({
        opts: {
          importSource: source,
          workspace,
          ...(interactivePrompter ? {} : { importFrom: "claude", nonInteractive: true }),
          ...options,
        },
        baseConfig: {},
        detections: [],
        providerDescriptors: mocks.provider
          ? [{ providerId: mocks.provider.id, label: mocks.provider.label }]
          : [],
        prompter: interactivePrompter ?? prompter(),
        runtime: createThrowingTestRuntime(),
        allowProviderBack: interactivePrompter !== undefined,
        readConfigFile: async () => structuredClone(currentConfig.value),
        commitConfigFile: async (config) => (currentConfig.value = structuredClone(config)),
        continueOnboarding,
      }),
    unpromoted: async () => {
      await expect(fs.access(memoryFile)).rejects.toThrow();
      expect(currentConfig.value).toEqual({});
    },
    memory: () => fs.readFile(memoryFile, "utf8"),
    cleaned: async () => {
      const entries = (await Promise.all([root, stateDir].map((dir) => fs.readdir(dir)))).flat();
      expect(entries.filter((name) => name.startsWith(".openclaw-migration-"))).toEqual([]);
    },
  };
}

async function readImportReport(root: string): Promise<{
  report: MigrationApplyResult;
  journal: { status: string; continuation: { deferredResult: MigrationApplyResult } };
}> {
  const reportRoot = path.join(root, "openclaw-state", "migration", "claude");
  const [reportDir] = await fs.readdir(reportRoot);
  const read = async (file: string) =>
    JSON.parse(await fs.readFile(path.join(reportRoot, reportDir!, file), "utf8"));
  return { report: await read("report.json"), journal: await read("onboarding-promotion.json") };
}

beforeEach(async () => {
  environment = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_PROFILE", "OPENCLAW_CONTAINER_HINT"]);
  mocks.origin = "global";
  fixture = await createImportFixture();
  mocks.canonicalMutateConfigFile.mockReset();
  const configFiles = createTestConfigFileStore();
  mocks.canonicalMutateConfigFile.mockImplementation(
    async (mutation: Parameters<MigrationConfigRuntime["mutateConfigFile"]>[0]) => {
      const draft = structuredClone(fixture.currentConfig.value);
      const baseline = configFiles.write(draft);
      const result = await mutation.mutate(draft, baseline);
      fixture.currentConfig.value = structuredClone(draft);
      return {
        ...configFiles.write(draft),
        result,
        afterWrite: mutation.afterWrite,
        followUp: { mode: "none", reason: "fixture", requiresRestart: false },
      };
    },
  );
  mocks.runEmbedded.mockReset();
  mocks.verify.mockReset();
});

afterEach(async () => {
  const [{ closeOpenClawAgentDatabasesForTest }, { closeOpenClawStateDatabaseForTest }] =
    await Promise.all([
      import("../state/openclaw-agent-db.js"),
      import("../state/openclaw-state-db.js"),
    ]);
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  mocks.provider = undefined;
  environment.restore();
  tempRoots.cleanup();
});

it("returns before migration side effects when the source picker goes back", async () => {
  const select = vi.fn(async (params: WizardSelectParams<unknown>) => {
    expect(params.navigation).toMatchObject({ canGoBack: true });
    throw new WizardNavigationError("back");
  }) as WizardPrompter["select"];
  await expect(fixture.run({ ...prompter(), select })).resolves.toEqual({ kind: "back" });
  await fixture.unpromoted();
});

it("rejects deferred activation from providers without a retry-safe contract", async () => {
  fixture.install({ deferred: true, retrySafeDeferred: false });
  await expect(fixture.run()).rejects.toThrow("does not declare retry-safe deferred apply");
  await fixture.unpromoted();
});

it.each([
  { id: "custom-source", origin: "global" as const },
  { id: "claude", origin: "global" as const },
  { id: "claude", origin: "bundled" as const },
])("imports the detected source selected by $origin provider $id", async ({ id, origin }) => {
  mocks.origin = origin;
  const detectedSource = path.join(fixture.root, "claude-config");
  await fs.writeFile(detectedSource, "memory from the detected source\n", "utf8");
  const installed = fixture.install({ id });
  installed.detect = async () => ({ found: true, source: detectedSource });

  await fixture.run(undefined, { importFrom: id, importSource: undefined });

  expect(await fixture.memory()).toBe("memory from the detected source\n");
  expect(await fs.readFile(fixture.source, "utf8")).toBe("remember this\n");
  await fixture.cleaned();
});

it.each([true, false])(
  "verifies a pre-roster import without durable session admission (provider succeeds: %s)",
  async (providerSucceeds) => {
    const { root, source, currentConfig } = fixture;
    const credential = {
      type: "api_key",
      provider: "openai",
      key: "synthetic-import-key",
    } as const;
    fixture.install({
      mutateDuringApply: async (ctx) => {
        await mutateConfig(ctx, (draft) => {
          draft.agents ??= {};
          draft.agents.defaults ??= {};
          draft.agents.defaults.model = { primary: "openai/gpt-5.6-sol" };
        });
        expect(
          await updateAuthProfileStoreWithLock({
            agentDir: path.join(ctx.stateDir, "agents", "main", "agent"),
            stateDir: ctx.stateDir,
            saveOptions: { syncExternalCli: false },
            updater(store) {
              store.profiles["openai:imported"] = credential;
              return true;
            },
          }),
        ).not.toBeNull();
      },
    });
    const liveDatabase = path.join(root, "openclaw-state/agents/main/agent/openclaw-agent.sqlite");
    let admitted = false;
    mocks.runEmbedded.mockImplementation(async (params) => {
      await fixture.unpromoted();
      await expect(fs.access(liveDatabase)).rejects.toThrow();
      expect(params).toMatchObject({
        agentId: "main",
        provider: "openai",
        model: "gpt-5.6-sol",
        sessionKey: expect.stringMatching(/^agent:main:setup-inference:/),
        agentDir: expect.stringMatching(/\.openclaw-migration-state-[^/]+\/agents\/main\/agent$/),
        authProfileStateMode: "read-only",
        preparedModelRuntimeMode: "isolated-read-only",
      });
      expect(params.agentHarnessRuntimeOverride).toBeUndefined();
      expect(resolveRunWorkspaceDir(params).agentId).toBe("main");
      expect(importedCredential(path.join(params.agentDir!, "openclaw-agent.sqlite"))).toEqual(
        credential,
      );
      await assertAgentHarnessRunAdmission(params);
      admitted = true;
      if (!providerSucceeds) {
        throw new Error("provider unavailable");
      }
      return {
        payloads: [{ text: "OK" }],
        meta: {
          durationMs: 1,
          executionTrace: { winnerProvider: params.provider, winnerModel: params.model },
        },
      };
    });
    mocks.verify.mockImplementation(
      async (params: Parameters<typeof offerLiveModelVerification>[0]) => {
        const before = structuredClone(params.config);
        expect(before.agents?.entries).toBeUndefined();
        const result = await offerLiveModelVerification(params);
        expect(admitted, JSON.stringify(vi.mocked(params.prompter.note).mock.calls)).toBe(true);
        expect([params.config, result.config]).toEqual([before, before]);
        return result;
      },
    );
    const imported = fixture.run();
    if (providerSucceeds) {
      await expect(imported).resolves.toEqual({
        kind: "verified-inference",
        modelRef: "openai/gpt-5.6-sol",
      });
      expect(await fixture.memory()).toBe("remember this\n");
      expect(currentConfig.value.agents?.entries).toBeUndefined();
      expect(JSON.stringify(currentConfig.value)).not.toContain(".openclaw-migration-");
      expect(importedCredential(liveDatabase)).toEqual(credential);
    } else {
      await expect(imported).rejects.toThrow("Imported inference was not verified.");
      await fixture.unpromoted();
      await expect(fs.access(liveDatabase)).rejects.toThrow();
    }
    expect(mocks.runEmbedded).toHaveBeenCalledOnce();
    expect(await fs.readFile(source, "utf8")).toBe("remember this\n");
    await fixture.cleaned();
  },
);

it.each(["source", "target"] as const)(
  "aborts promotion when the %s changes during apply",
  async (changed) => {
    const externalFile = path.join(fixture.workspace, "external.txt");
    fixture.install({
      mutateDuringApply: async () => {
        if (changed === "source") {
          await fs.appendFile(fixture.source, "after\n", "utf8");
        } else {
          await fs.mkdir(path.dirname(externalFile), { recursive: true });
          await fs.writeFile(externalFile, "concurrent write\n", "utf8");
        }
      },
    });
    await expect(fixture.run()).rejects.toThrow(`Migration ${changed} changed before promotion`);
    await fixture.unpromoted();
    if (changed === "target") {
      expect(await fs.readFile(externalFile, "utf8")).toBe("concurrent write\n");
    }
  },
);

it("promotes while the live runtime state database changes during staged apply", async () => {
  const { root, currentConfig } = fixture;
  const stateDir = path.join(root, "openclaw-state");
  const liveEnv = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const runtimeDatabasePath = path.join(root, "runtime-agent.sqlite");
  let liveClientBytes: Buffer | undefined;
  fixture.install({
    mutateDuringApply: async (ctx) => {
      using stagedCredentials = openClientCredentialCustody(
        { OPENCLAW_STATE_DIR: ctx.stateDir },
        { migration: true, readOnly: true },
      );
      assert(stagedCredentials, "missing staged credential companion");
      expect(readClientCredentialReceipt(stagedCredentials.database)).toMatchObject({
        phase: "complete",
        receipt: { source: { kind: "canonical", engine: "sqlite" }, legacyImports: {} },
      });
      registerOpenClawAgentDatabase({
        agentId: "runtime",
        path: runtimeDatabasePath,
        env: liveEnv,
      });
      {
        using credentials = openClientCredentialCustody(liveEnv, { migration: true });
        expect(credentials).toBeDefined();
        credentials!.run({
          kind: "identity.create",
          identity: storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(42), 42),
        });
      }
      liveClientBytes = await fs.readFile(resolveClientCredentialStorePath(liveEnv));
    },
  });
  await expect(fixture.run()).resolves.toEqual({ kind: "no-imported-inference" });
  expect(await fixture.memory()).toBe("remember this\n");
  expect(JSON.stringify(currentConfig.value)).not.toContain(".openclaw-migration-");
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(liveClientBytes).toBeDefined();
  expect(await fs.readFile(resolveClientCredentialStorePath(liveEnv))).toEqual(liveClientBytes);
  await fixture.cleaned();
  expect(listOpenClawRegisteredAgentDatabases({ env: liveEnv })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agentId: "main" }),
      expect.objectContaining({ agentId: "runtime", path: runtimeDatabasePath }),
    ]),
  );
});

it.each([
  "identity",
  "token",
  "origin-token",
  "socket",
  "import-claim",
  "independent-source",
  "source-identity",
] as const)(
  "rejects unsupported staged client %s without publishing or retaining the stage",
  async (material) => {
    const { root } = fixture;
    fixture.install({
      mutateDuringApply: async (ctx) => {
        using credentials = openClientCredentialCustody(
          { OPENCLAW_STATE_DIR: ctx.stateDir },
          { migration: true },
        );
        expect(credentials).toBeDefined();
        const owner = credentials!;
        if (material === "identity") {
          owner.run({
            kind: "identity.create",
            identity: storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(42), 42),
          });
        } else if (material === "token" || material === "origin-token") {
          owner.run({
            kind: "token.replace",
            key: {
              device_id: "synthetic-device",
              role: "operator",
              ...(material === "origin-token" ? { gateway_scope: "https://example.invalid" } : {}),
            },
            token: {
              device_id: "synthetic-device",
              role: "operator",
              token: "synthetic-staged-token",
              scopes_json: '["operator.read"]',
              updated_at_ms: 42,
            },
          });
        } else if (material === "socket") {
          owner.run({
            kind: "socket.ensure",
            fallback: {
              socket_key: "current",
              socket_path: path.join(ctx.stateDir, "exec-approvals.sock"),
              socket_token: "synthetic-staged-socket",
              updated_at_ms: 42,
            },
          });
        } else {
          const stored = readClientCredentialReceipt(owner.database)!;
          const source = stored.receipt.source;
          assert(source, "missing staged bootstrap provenance");
          switch (material) {
            case "import-claim":
              stored.receipt.legacyImports["auth:primary"] = { sha256: null };
              break;
            case "independent-source":
              source.kind = "independent";
              source.engine = "native-v0";
              break;
            case "source-identity":
              source.identity += ":foreign";
              break;
          }
          runSqliteImmediateTransactionSync(owner.database, () =>
            writeClientCredentialReceipt(owner.database, stored.receipt, stored.phase),
          );
        }
      },
    });

    await expect(fixture.run()).rejects.toThrow("unsupported staged client credentials");
    await fixture.unpromoted();
    await expect(
      fs.access(path.join(root, "openclaw-state", "client", "credentials.sqlite")),
    ).rejects.toThrow();
    await fixture.cleaned();
  },
);

it.each([
  ["", "work"],
  ["work", "work"],
  ["default", "default"],
  ["default", ""],
  ["container", ""],
])(
  "keeps provider retry guidance when resuming from '%s' as '%s'",
  async (profile, resumeProfile) => {
    delete process.env.OPENCLAW_CONTAINER_HINT;
    delete process.env.OPENCLAW_PROFILE;
    if (profile === "container") {
      process.env.OPENCLAW_CONTAINER_HINT = "test.box";
    } else if (profile) {
      process.env.OPENCLAW_PROFILE = profile;
    }
    const prefix =
      "Some post-promotion migration activation steps are still pending. Retry only those steps with ";
    const warning = prefix + "the account reconnected.";
    const target = profile === "work" ? "claude" : "other";
    const step =
      prefix + `openclaw --profile default onboard --flow import --import-from ${target}.`;
    const host = (selector: string) =>
      prefix + `openclaw${selector} onboard --flow import --import-from claude.`;
    let attempts = 0;
    const plugin = fixture.install({
      deferred: true,
      onDeferredApply: async () => (++attempts < 3 ? "error" : "migrated"),
    });
    mocks.provider = {
      ...plugin,
      async apply(ctx, plan) {
        const result = await plugin.apply(ctx, plan);
        return attempts === 1 ? { ...result, warnings: [warning], nextSteps: [step] } : result;
      },
    };
    await fixture.run();
    const saved = (await readImportReport(fixture.root)).report;
    const original = host(
      profile === "container" ? " --container test.box" : profile ? ` --profile ${profile}` : "",
    );
    expect(saved.warnings).toEqual([warning, original]);
    expect(saved.nextSteps).toEqual([original, step]);

    delete process.env.OPENCLAW_CONTAINER_HINT;
    if (resumeProfile) {
      process.env.OPENCLAW_PROFILE = resumeProfile;
    } else {
      delete process.env.OPENCLAW_PROFILE;
    }
    await fixture.run();
    const pending = (await readImportReport(fixture.root)).report;
    const retry = host(resumeProfile ? ` --profile ${resumeProfile}` : "");
    expect.soft(pending.warnings).toEqual([warning, retry]);
    expect.soft(pending.nextSteps).toEqual([retry, step]);

    const ui = prompter();
    await fixture.run(ui, { importFrom: "claude", nonInteractive: true });
    const { report, journal } = await readImportReport(fixture.root);
    expect(journal.status).toBe("completed");
    expect.soft(report.warnings).toEqual([warning]);
    expect.soft(report.nextSteps).toEqual([step]);
    const output = vi
      .mocked(ui.note)
      .mock.calls.map(([text]) => text)
      .join("\n");
    expect.soft(output).toContain(warning);
    expect.soft(output).toContain(step);
    expect(output).not.toContain(retry);
  },
);

it.each([true, false])(
  "refreshes only the declared Doctor step on resume (continue: %s)",
  async (continueOnboarding) => {
    process.env.OPENCLAW_PROFILE = "work";
    delete process.env.OPENCLAW_CONTAINER_HINT;
    const old = "Run openclaw doctor after applying the migration.";
    const current = "Run openclaw --profile work doctor after applying the migration.";
    const other = "Run openclaw doctor after applying the migration. Then check the archive.";
    let attempts = 0;
    const plugin = fixture.install({
      deferred: true,
      onDeferredApply: async () => (++attempts < 3 ? "error" : "migrated"),
    });
    mocks.provider = {
      ...plugin,
      async apply(ctx, plan) {
        const result = await plugin.apply(ctx, plan);
        return attempts === 0 ? { ...result, nextSteps: [old, other] } : result;
      },
    };
    await fixture.run(undefined, {}, continueOnboarding);
    expect((await readImportReport(fixture.root)).report.nextSteps).toContain(old);
    mocks.provider = {
      ...plugin,
      formatDoctorNextStep: (command: string) => `Run ${command} after applying the migration.`,
    };
    for (const pending of [true, false]) {
      const ui = prompter();
      await fixture.run(ui, { importFrom: "claude", nonInteractive: true }, continueOnboarding);
      const { report, journal } = await readImportReport(fixture.root);
      expect(journal.status).toBe(pending ? "committed" : "completed");
      expect
        .soft(report.nextSteps)
        .toEqual([
          current,
          other,
          ...(pending ? [expect.stringContaining("Retry only those steps")] : []),
        ]);
      const output = [...vi.mocked(ui.note).mock.calls, ...vi.mocked(ui.outro).mock.calls]
        .map(([text]) => text)
        .join("\n");
      expect.soft(output).toContain(other);
      expect.soft(output.replace(other, "")).not.toContain(old);
      expect.soft(output.match(/openclaw --profile work doctor/g)).toHaveLength(1);
    }
  },
);

it.each(["legacy", "current"])(
  "refreshes temporary provider guidance from a %s journal",
  async (source) => {
    process.env.OPENCLAW_PROFILE = "work";
    delete process.env.OPENCLAW_CONTAINER_HINT;
    const old = "Retry the import.";
    const current = "Retry the work import.";
    const permanent = "Check the imported files.";
    const contract = { retrySafe: true as const, retryGuidance: () => [old, current] };
    let attempts = 0;
    const plugin = fixture.install({
      deferred: true,
      onDeferredApply: async () => (++attempts < 3 ? "error" : "migrated"),
    });
    const retryProvider = {
      ...plugin,
      deferredApply: contract,
      async apply(...args: Parameters<typeof plugin.apply>) {
        const result = await plugin.apply(...args);
        if (!attempts || attempts === 3) {
          return result;
        }
        const retry = source === "legacy" && attempts === 1 ? old : current;
        return {
          ...result,
          warnings: [retry],
          nextSteps: attempts === 1 ? [retry, permanent] : [retry],
        };
      },
    };
    mocks.provider =
      source === "legacy"
        ? { ...retryProvider, deferredApply: plugin.deferredApply }
        : retryProvider;
    await fixture.run();
    const { journal } = await readImportReport(fixture.root);
    const saved = journal.continuation.deferredResult;
    expect.soft(saved.warnings).toEqual(source === "legacy" ? [old] : []);
    expect.soft(saved.nextSteps).toEqual(source === "legacy" ? [old, permanent] : [permanent]);
    mocks.provider = retryProvider;
    await fixture.run();
    const { report } = await readImportReport(fixture.root);
    expect
      .soft(report.warnings)
      .toEqual([current, expect.stringContaining("Retry only those steps")]);
    expect
      .soft(report.nextSteps)
      .toEqual([expect.stringContaining("Retry only those steps"), permanent, current]);
    await fixture.run();
    const completed = (await readImportReport(fixture.root)).report;
    expect.soft(completed.warnings).toEqual([]);
    expect(completed.nextSteps).toEqual([permanent]);
  },
);

it("routes deferred writes through the canonical runtime and retries only failed activations", async () => {
  const { root } = fixture;
  process.env.OPENCLAW_PROFILE = "work";
  delete process.env.OPENCLAW_CONTAINER_HINT;
  const activationCalls: string[] = [];
  const installDeferred = (retry: boolean) =>
    fixture.install({
      deferred: true,
      deferredItemIds: ["plugin:calendar", "plugin:drive"],
      onDeferredApply: async (itemId, ctx) => {
        activationCalls.push(itemId);
        expect(await fixture.memory()).toBe("remember this\n");
        if (itemId === "plugin:calendar") {
          await mutateConfig(ctx, (draft) => {
            draft.gateway = { ...draft.gateway, port: 23456 };
          });
        }
        return retry || itemId === "plugin:calendar" ? "migrated" : "error";
      },
    });
  const initialProvider = installDeferred(false);
  const plan = vi.fn(initialProvider.plan);
  const sharedWarning = "Review the imported plugins.";
  const pluginDoctor = "Run openclaw doctor after applying the migration.";
  mocks.provider = {
    ...initialProvider,
    plan,
    async apply(ctx, input) {
      const result = await initialProvider.apply(ctx, input);
      if (result.items.some((item) => item.id === "plugin:drive" && item.status === "error")) {
        for (const item of result.items) {
          item.details = { ...item.details, warningReason: sharedWarning };
        }
        result.warnings = [sharedWarning];
        result.nextSteps = [sharedWarning, pluginDoctor];
      }
      return result;
    },
  };
  await expect(fixture.run()).resolves.toEqual({ kind: "no-imported-inference" });
  expect(activationCalls).toEqual(["plugin:calendar", "plugin:drive"]);
  expect(fixture.currentConfig.value).toMatchObject({ gateway: { port: 23456 } });
  const initialReport = (await readImportReport(root)).report;
  expect(initialReport.items.filter((item) => item.id === "plugin:drive")).toMatchObject([
    { status: "warning" },
  ]);
  expect(initialReport.warnings?.join("\n")).toContain(
    "Retry only those steps with openclaw --profile work onboard --flow import --import-from claude",
  );
  expect(JSON.stringify(initialReport)).not.toContain(".openclaw-migration-");
  installDeferred(true).plan = plan;
  await expect(fixture.run()).resolves.toEqual({ kind: "no-imported-inference" });
  expect(plan).toHaveBeenCalledOnce();
  expect(activationCalls).toEqual(["plugin:calendar", "plugin:drive", "plugin:drive"]);
  expect(await fixture.memory()).toBe("remember this\n");
  const { report, journal } = await readImportReport(root);
  expect(
    ["plugin:calendar", "plugin:drive"].map(
      (id) => report.items.find((item) => item.id === id)?.status,
    ),
  ).toEqual(["migrated", "migrated"]);
  expect(report.warnings?.join("\n")).not.toContain("Retry only those steps");
  expect.soft(report.warnings).toEqual([sharedWarning]);
  expect(report.nextSteps).toEqual([sharedWarning, pluginDoctor]);
  expect(journal.status).toBe("completed");
});
